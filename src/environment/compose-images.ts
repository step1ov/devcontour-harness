// Образы стека lifecycle, которые есть только на этой машине (alpha.87, B2).
//
// Стек lifecycle политики поднимается из готовых образов (`image:` с тегом).
// Тег, который не закреплён по digest, не собирается ни одним файлом compose
// lifecycle политики (`build:` с тем же `image:`) и ни одним шагом политики
// `docker build -t`, у сервиса нет рецепта `x-harness-recipe`, а локально у
// образа нет RepoDigests своего репозитория (его никогда не скачивали из
// реестра), — остаток прежней локальной сборки: на другой машине или после
// очистки образов стек не поднимется, а `pull_policy: never` скрывает это до
// первого подъёма. `doctor` предупреждает `acceptance-image-local-only` и
// называет рецепт пересборки — сервис файла compose, который собирает тот же
// тег (`build:` и `image:`), если такой найден.
//
// Только чтение: `docker image inspect` и `docker image ls` через `DockerRun`.
// Docker недоступен или не ответил — проверка пропущена с заметкой; отказ по
// одному образу — заметка об этом образе; образа нет ни в inspect, ни в
// `image ls` — заметка «не найден локально».

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ExecutionPolicy } from '../contracts/index.ts';
import { composeFilesOfCommand, composeServiceImages } from './compose-check.ts';
import type { DockerRun } from './compose-env.ts';

/** Код предупреждения `doctor`. */
export const ACCEPTANCE_IMAGE_LOCAL_ONLY = 'acceptance-image-local-only';

/** Предел ожидания одного вызова docker. */
const INSPECT_TIMEOUT_MS = 15_000;
/** Глубина и объём поиска файлов compose проекта для рецепта. */
const RECIPE_DEPTH = 4;
const RECIPE_MAX_ENTRIES = 5_000;
/** Каталоги, где файлов compose проекта не ищем. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'vendor', 'target']);
/** Имя файла compose: `compose.yml`, `docker-compose.dev.yaml`, `app.compose.yml`… */
const COMPOSE_NAME = /compose[\w.-]*\.ya?ml$/i;
/** Образа нет (docker и podman). */
const NO_SUCH_IMAGE = /no such (?:image|object)|image not known/i;
/** Отказ, после которого docker больше не спрашиваем: демона или команды нет. */
const DOCKER_DOWN =
  /cannot connect to the docker daemon|is the docker daemon running|error during connect|ENOENT|command not found/i;

/** Источники значений переменных в порядке приоритета (первый, где имя задано, решает). */
export type VariableSources = ReadonlyArray<Readonly<Record<string, string | undefined>>>;

/**
 * Образ как его увидит compose: `${VAR}`/`$VAR` — значение из первого
 * источника, где имя задано; `${VAR:-d}` — `d`, когда переменная не задана
 * или пуста; `${VAR-d}` — `d`, когда не задана; `${VAR:?e}`/`${VAR?e}` —
 * значение или не разрешается. Не разрешённый образ — `undefined` (сервис
 * пропускается).
 */
export function resolveImageRef(image: string, sources: VariableSources = []): string | undefined {
  const lookup = (name: string) => {
    for (const s of sources) if (Object.hasOwn(s, name) && s[name] !== undefined) return s[name];
    return undefined;
  };
  let failed = false;
  const out = image.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-?])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (
      _m,
      braced: string | undefined,
      colon: string | undefined,
      op: string | undefined,
      arg: string | undefined,
      bare: string | undefined,
    ) => {
      const value = lookup(braced ?? bare ?? '');
      const unset = value === undefined || (colon === ':' && value === '');
      if (op === '-') return unset ? (arg ?? '') : value;
      if (unset) failed = true;
      return value ?? '';
    },
  );
  if (failed || /\$/.test(out) || !out.trim()) return undefined;
  return out.trim();
}

/** Образ закреплён по digest (`name@sha256:…`). */
const pinned = (image: string) => /@sha256:[0-9a-f]{64}$/i.test(image);

/** Репозиторий ссылки на образ без тега и digest; `docker.io/library/` и `docker.io/` сняты. */
export function imageRepository(ref: string): string {
  let name = ref.trim().replace(/@.*$/, '');
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  if (colon > slash) name = name.slice(0, colon);
  return name.replace(/^(?:index\.)?docker\.io\/(?:library\/)?/, '');
}

/** Ссылка на образ для сравнения: репозиторий без `docker.io/library/` и тег (`:latest` по умолчанию). */
export function normalizeImageRef(ref: string): string {
  const trimmed = ref.trim();
  const at = trimmed.indexOf('@');
  const name = at >= 0 ? trimmed.slice(0, at) : trimmed;
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  const tag = colon > slash ? name.slice(colon + 1) : at >= 0 ? '' : 'latest';
  return `${imageRepository(name)}${tag ? `:${tag}` : ''}${at >= 0 ? trimmed.slice(at) : ''}`;
}

/** RepoDigests, которые относятся к репозиторию образа (а не к образу, от которого он перетегирован). */
export function ownDigests(image: string, digests: unknown): string[] {
  if (!Array.isArray(digests)) return [];
  const repo = imageRepository(image);
  return digests.filter(
    (d): d is string => typeof d === 'string' && d.includes('@') && imageRepository(d) === repo,
  );
}

/** Строка для shell в одинарных кавычках. */
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Переменные файла `.env`: `KEY=VALUE`, `export KEY=VALUE`, кавычки, комментарии. */
function dotEnv(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try {
    text = readFileSync(join(dir, '.env'), 'utf8');
  } catch {
    return out;
  }
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    const value = m[2]!.trim();
    // Значение в кавычках (комментарий после него отброшен) или без них до ` #`.
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(value);
    const v = quoted ? quoted[2]! : value.replace(/\s+#.*$/, '');
    out[m[1]!] = v;
  }
  return out;
}

/** Файл compose lifecycle политики: где его шаги идут и откуда берутся переменные. */
interface PolicyComposeFile {
  file: string;
  /** Корень репозитория (или каталог политики) шага. */
  root: string;
  /** Значения `environment.values` политики и репозитория (репозиторий сильнее). */
  values: Record<string, string>;
}

type Step = { command: readonly string[] };
const lifecycleSteps = (l: ExecutionPolicy['lifecycle']): Step[] =>
  l ? [...(l.setup ?? []), ...(l.ready ?? []), ...l.teardown] : [];

/** Шаги политики с их каталогом и значениями окружения (как `composeFilesOf`, плюс `prepare`). */
function policySteps(
  policy: ExecutionPolicy,
  baseDir: string,
): { cwd: string; steps: Step[]; values: Record<string, string> }[] {
  const shared = policy.environment?.values ?? {};
  return [
    {
      cwd: baseDir,
      steps: [...lifecycleSteps(policy.lifecycle), ...lifecycleSteps(policy.workspaceLifecycle)],
      values: shared,
    },
    ...policy.repositories.map((r) => ({
      cwd: isAbsolute(r.path) ? r.path : resolve(baseDir, r.path),
      steps: [...lifecycleSteps(r.lifecycle ?? policy.lifecycle), ...(r.prepare ?? [])],
      values: { ...shared, ...(r.environment?.values ?? {}) },
    })),
  ];
}

/** Теги, которые собирает шаг `docker|podman [buildx|image] build -t <тег>` (и внутри `sh -c`). */
export function dockerBuildTags(command: readonly string[]): string[] {
  const text = command.join(' ');
  const out: string[] = [];
  const unquote = (a: string) => a.replace(/^["']|["']$/g, '');
  for (const m of text.matchAll(
    /(?:^|[\s;&|(])(?:\S*\/)?(?:docker|podman)\s+(?:(?:buildx|image)\s+)?build\b([^;&|)]*)/g,
  )) {
    const args = m[1]!.trim().split(/\s+/).map(unquote);
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if ((a === '-t' || a === '--tag') && args[i + 1]) out.push(args[++i]!);
      else if (a.startsWith('--tag=')) out.push(a.slice('--tag='.length));
      else if (/^-t\S/.test(a)) out.push(a.slice(2));
    }
  }
  return out.filter((t) => t && !t.includes('$'));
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

interface Use {
  file: string;
  service: string;
}

type DockerResult = { code: number; stdout: string; stderr: string; timedOut?: boolean };

/** Результат проверки одного образа в docker. */
type Probe =
  | { kind: 'pulled' }
  | { kind: 'local'; id?: string }
  | { kind: 'absent' }
  | { kind: 'failed'; why: string }
  | { kind: 'down'; why: string };

/**
 * Проверка `acceptance-image-local-only` для `doctor`: предупреждения по
 * образам и заметки (проверка пропущена, образ не найден или не проверен).
 * Docker вызывается только когда в файлах compose lifecycle политики есть
 * образ-кандидат.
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
  // Файлы compose lifecycle политики (все `-f` каждого шага) и теги шагов `docker build`.
  const files = new Map<string, PolicyComposeFile>();
  const built = new Set<string>();
  for (const ctx of policySteps(policy, baseDir))
    for (const step of ctx.steps) {
      for (const tag of dockerBuildTags(step.command)) built.add(normalizeImageRef(tag));
      for (const file of composeFilesOfCommand(step.command, ctx.cwd))
        if (!/\$\{|\$[A-Za-z_]/.test(file) && existsSync(file) && !files.has(file))
          files.set(file, { file, root: ctx.cwd, values: ctx.values });
    }
  // Переменные compose: процесс → `.env` (каталог файла, корень репозитория) → `environment.values` политики.
  const sourcesOf = (f: PolicyComposeFile): VariableSources => [
    env,
    dotEnv(dirname(f.file)),
    ...(dirname(f.file) === f.root ? [] : [dotEnv(f.root)]),
    f.values,
  ];
  const parsed = [...files.values()].map((f) => ({
    f,
    services: composeServiceImages(f.file),
    sources: sourcesOf(f),
  }));
  // Тег, который собирает любой файл compose lifecycle (`build:` с `image:`), — не местный остаток.
  for (const { services, sources } of parsed)
    for (const s of services)
      if (s.built && s.image) {
        const image = resolveImageRef(s.image, sources);
        if (image) built.add(normalizeImageRef(image));
      }
  const uses = new Map<string, { image: string; at: Use[] }>();
  for (const { f, services, sources } of parsed)
    for (const s of services) {
      // `x-harness-recipe` — рецепт записан у сервиса: предупреждать не о чем.
      if (s.built || !s.image || s.recipe) continue;
      const image = resolveImageRef(s.image, sources);
      if (!image || pinned(image)) continue;
      const key = normalizeImageRef(image);
      if (built.has(key)) continue;
      const entry = uses.get(key) ?? { image, at: [] };
      entry.at.push({ file: shown(f.file), service: s.service });
      uses.set(key, entry);
    }
  const warnings: string[] = [];
  const notes: string[] = [];
  if (!uses.size) return { warnings, notes };

  // Рецепт: файлы compose политики и проекта под корнями репозиториев; обход один на проверку.
  const roots = [
    ...new Set(
      policy.repositories.map((r) => (isAbsolute(r.path) ? r.path : resolve(baseDir, r.path))),
    ),
  ];
  let recipes: Map<string, string> | undefined;
  const recipeFor = (key: string) => {
    if (!recipes) {
      const found = new Map<string, string>();
      const under = (file: string) =>
        roots.find((root) => {
          const rel = relative(root, file);
          return rel && !rel.startsWith('..') && !isAbsolute(rel);
        });
      const candidates = [
        ...parsed.map(({ f, sources }) => ({ file: f.file, sources })),
        ...roots.flatMap((root) =>
          projectComposeFiles(root).map((file) => ({
            file,
            sources: [env, dotEnv(dirname(file)), dotEnv(root)] as VariableSources,
          })),
        ),
      ];
      for (const c of candidates)
        for (const s of composeServiceImages(c.file)) {
          if (!s.built || !s.image) continue;
          const image = resolveImageRef(s.image, c.sources);
          if (!image) continue;
          const tag = normalizeImageRef(image);
          if (found.has(tag)) continue;
          const root = under(c.file);
          found.set(
            tag,
            root
              ? `(cd ${quote(root)} && docker compose -f ${quote(relative(root, c.file))} build ${quote(s.service)})`
              : `docker compose -f ${quote(c.file)} build ${quote(s.service)}`,
          );
        }
      recipes = found;
    }
    return recipes.get(key);
  };

  const run = (args: string[]): Promise<DockerResult> =>
    docker(args, { env, cwd: baseDir, timeoutMs: INSPECT_TIMEOUT_MS }).catch((error: unknown) => ({
      code: 1,
      stdout: '',
      stderr: (error as Error).message,
    }));
  const reason = (r: DockerResult) =>
    r.timedOut
      ? `таймаут ${INSPECT_TIMEOUT_MS / 1000} с`
      : (r.stderr || r.stdout).trim().split('\n')[0]?.slice(0, 200) || `код ${r.code}`;
  // Демона нет или он не ответил в срок — дальше не спрашиваем; иначе отказ только этого образа.
  const failure = (r: DockerResult): Probe =>
    r.timedOut || DOCKER_DOWN.test(`${r.stderr}\n${r.stdout}`)
      ? { kind: 'down', why: reason(r) }
      : { kind: 'failed', why: reason(r) };
  const probe = async (image: string): Promise<Probe> => {
    const r = await run(['image', 'inspect', '--format', '{{json .RepoDigests}}', image]);
    if (r.code === 0) {
      let digests: unknown;
      try {
        digests = JSON.parse(r.stdout.trim() || 'null');
      } catch {
        return { kind: 'failed', why: 'ответ docker image inspect не разобран' };
      }
      return ownDigests(image, digests).length ? { kind: 'pulled' } : { kind: 'local' };
    }
    if (!NO_SUCH_IMAGE.test(`${r.stderr}\n${r.stdout}`)) return failure(r);
    // Docker Desktop под нагрузкой отвечает «No such image» по тегу, который
    // `docker images` показывает: переспросить списком по repo:tag.
    const ls = await run(['image', 'ls', '--digests', '--format', '{{json .}}', image]);
    if (ls.code !== 0) return failure(ls);
    const repo = imageRepository(image);
    const tag = normalizeImageRef(image).slice(repo.length + 1);
    for (const line of ls.stdout.split('\n')) {
      if (!line.trim()) continue;
      let row: { Repository?: unknown; Tag?: unknown; Digest?: unknown; ID?: unknown };
      try {
        row = JSON.parse(line) as typeof row;
      } catch {
        continue;
      }
      if (typeof row.Repository !== 'string' || imageRepository(row.Repository) !== repo) continue;
      if (typeof row.Tag === 'string' && row.Tag !== tag) continue;
      if (typeof row.Digest === 'string' && /^sha256:[0-9a-f]{64}$/i.test(row.Digest))
        return { kind: 'pulled' };
      return { kind: 'local', ...(typeof row.ID === 'string' && row.ID ? { id: row.ID } : {}) };
    }
    return { kind: 'absent' };
  };

  for (const [key, { image, at }] of uses) {
    const result = await probe(image);
    if (result.kind === 'pulled') continue;
    if (result.kind === 'down') {
      notes.push(
        `${ACCEPTANCE_IMAGE_LOCAL_ONLY}: docker недоступен (${result.why}) — проверка образов стека lifecycle пропущена`,
      );
      return { warnings, notes };
    }
    if (result.kind === 'failed') {
      notes.push(`${ACCEPTANCE_IMAGE_LOCAL_ONLY}: образ ${image} не проверен (${result.why})`);
      continue;
    }
    if (result.kind === 'absent') {
      notes.push(
        `${ACCEPTANCE_IMAGE_LOCAL_ONLY}: образ ${image} не найден локально (docker image inspect и docker image ls) — compose скачает его при подъёме стека или откажет`,
      );
      continue;
    }
    const recipe = recipeFor(key);
    const where = at.map((u) => `${u.file} (${u.service})`).join(', ');
    const named = result.id ? `${image} (${result.id})` : image;
    warnings.push(
      `${ACCEPTANCE_IMAGE_LOCAL_ONLY} ${where}: образ ${named} есть только на этой машине — он не закреплён по digest, его не собирают файлы compose lifecycle и шаги политики (docker build -t), у сервиса нет x-harness-recipe, а локальная копия не скачана из реестра (нет RepoDigests своего репозитория); на другой машине или после очистки образов стек не поднимется. ` +
        (recipe
          ? `Пересборка: ${recipe}; запишите её полем x-harness-recipe сервиса (x-harness-recipe: "${recipe}") или закрепите образ по digest (image: <имя>@sha256:…)`
          : `Рецепт сборки в файлах compose проекта не найден: запишите его полем x-harness-recipe сервиса (x-harness-recipe: "docker build -t ${image} …") или шагом setup политики (docker build -t ${image} …), либо закрепите образ по digest (image: <имя>@sha256:…)`),
    );
  }
  return { warnings, notes };
}
