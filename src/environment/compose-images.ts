// Образы стека приёмки, которые есть только на этой машине (alpha.87, B2).
//
// Стек приёмки поднимается из готовых образов (`image:` с тегом). Тег,
// который не закреплён по digest, не собирается этим же файлом compose и
// локально не имеет RepoDigests (его никогда не скачивали из реестра), —
// остаток прежней локальной сборки: на другой машине или после очистки
// образов стек не поднимется, а `pull_policy: never` скрывает это до
// первого подъёма. `doctor` предупреждает `acceptance-image-local-only` и
// называет рецепт пересборки — сервис файла compose проекта, который
// собирает тот же тег (`build:` и `image:`), если такой найден.
//
// Только чтение: `docker image inspect` через `DockerRun`. Docker недоступен —
// проверка пропущена с заметкой; образа нет локально — не этот случай
// (compose скачает его или откажет сам).

import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ExecutionPolicy } from '../contracts/index.ts';
import { composeFilesOf, composeServiceImages } from './compose-check.ts';
import type { DockerRun } from './compose-env.ts';

/** Код предупреждения `doctor`. */
export const ACCEPTANCE_IMAGE_LOCAL_ONLY = 'acceptance-image-local-only';

/** Предел ожидания одного `docker image inspect`. */
const INSPECT_TIMEOUT_MS = 15_000;
/** Глубина и объём поиска файлов compose проекта для рецепта. */
const RECIPE_DEPTH = 4;
const RECIPE_MAX_ENTRIES = 5_000;
/** Каталоги, где файлов compose проекта не ищем. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'target']);
/** Имя файла compose: `compose.yml`, `docker-compose.dev.yaml`, `app.compose.yml`… */
const COMPOSE_NAME = /compose[\w.-]*\.ya?ml$/i;

/**
 * Образ как его увидит compose без переменных окружения проекта:
 * `${VAR:-default}` и `${VAR-default}` — значение по умолчанию; другая
 * переменная — не разрешается (`undefined`, сервис пропускается).
 */
export function resolveImageRef(image: string): string | undefined {
  const out = image.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/g, '$1');
  return /\$/.test(out) || !out.trim() ? undefined : out.trim();
}

/** Образ закреплён по digest (`name@sha256:…`). */
const pinned = (image: string) => /@sha256:[0-9a-f]{64}$/i.test(image);

interface Use {
  file: string;
  service: string;
}

/** Файлы compose проекта под корнем репозитория (без скрытых каталогов и зависимостей). */
function projectComposeFiles(root: string): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > RECIPE_MAX_ENTRIES) return;
      if (e.isDirectory()) {
        if (depth < RECIPE_DEPTH && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
          walk(join(dir, e.name), depth + 1);
      } else if (e.isFile() && COMPOSE_NAME.test(e.name)) out.push(join(dir, e.name));
    }
  };
  walk(root, 0);
  return out.sort();
}

/** Рецепт пересборки тега: сервис файла compose проекта с `build:` и тем же `image:`. */
function recipeFor(tag: string, roots: string[], skip: ReadonlySet<string>): string | undefined {
  for (const root of roots)
    for (const file of projectComposeFiles(root)) {
      if (skip.has(file)) continue;
      const svc = composeServiceImages(file).find(
        (s) => s.built && s.image !== undefined && resolveImageRef(s.image) === tag,
      );
      if (svc)
        return `(cd ${root} && docker compose -f ${relative(root, file)} build ${svc.service})`;
    }
  return undefined;
}

/**
 * Проверка `acceptance-image-local-only` для `doctor`: предупреждения по
 * образам и заметка, если проверка пропущена. Docker вызывается только
 * когда в файлах compose политики есть образ-кандидат.
 */
export async function localOnlyImageCheck(
  policy: ExecutionPolicy,
  baseDir: string,
  docker: DockerRun,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ warnings: string[]; notes: string[] }> {
  const shown = (path: string) => {
    const rel = relative(baseDir, path);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
  };
  const files = composeFilesOf(policy, baseDir);
  const uses = new Map<string, Use[]>();
  for (const file of files) {
    const services = composeServiceImages(file);
    // Тег, который собирает сам этот файл (`build:` с `image:`), — не местный остаток.
    const built = new Set(
      services.flatMap((s) => (s.built && s.image ? [resolveImageRef(s.image) ?? ''] : [])),
    );
    for (const s of services) {
      if (s.built || !s.image) continue;
      const image = resolveImageRef(s.image);
      if (!image || pinned(image) || built.has(image)) continue;
      uses.set(image, [...(uses.get(image) ?? []), { file: shown(file), service: s.service }]);
    }
  }
  const warnings: string[] = [];
  if (!uses.size) return { warnings, notes: [] };
  const roots = [
    ...new Set(
      policy.repositories.map((r) => (isAbsolute(r.path) ? r.path : resolve(baseDir, r.path))),
    ),
  ];
  const skip = new Set(files);
  for (const [image, at] of uses) {
    const r = await docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', image], {
      env,
      cwd: baseDir,
      timeoutMs: INSPECT_TIMEOUT_MS,
    }).catch((error: unknown) => ({ code: 1, stdout: '', stderr: (error as Error).message }));
    if (r.code !== 0) {
      // Образа нет локально — compose скачает его или откажет сам.
      if (/no such (?:image|object)/i.test(`${r.stderr}\n${r.stdout}`)) continue;
      const why = (r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 200) || `код ${r.code}`;
      return {
        warnings,
        notes: [
          `${ACCEPTANCE_IMAGE_LOCAL_ONLY}: docker недоступен (${why}) — проверка образов стека приёмки пропущена`,
        ],
      };
    }
    let digests: unknown;
    try {
      digests = JSON.parse(r.stdout.trim() || 'null');
    } catch {
      continue;
    }
    if (Array.isArray(digests) && digests.length) continue;
    const recipe = recipeFor(image, roots, skip);
    const where = at.map((u) => `${u.file} (${u.service})`).join(', ');
    warnings.push(
      `${ACCEPTANCE_IMAGE_LOCAL_ONLY} ${where}: образ ${image} есть только на этой машине — он не закреплён по digest, файл compose его не собирает, а локальная копия не скачана из реестра (нет RepoDigests); на другой машине или после очистки образов стек не поднимется. ` +
        (recipe
          ? `Пересборка: ${recipe}; запишите её в отчёт настройки как однократный прогрев или закрепите образ по digest (image: <имя>@sha256:…)`
          : `Рецепт сборки в файлах compose проекта не найден: запишите в отчёт настройки, как собрать ${image} (docker build -t ${image} …), или закрепите образ по digest (image: <имя>@sha256:…)`),
    );
  }
  return { warnings, notes: [] };
}
