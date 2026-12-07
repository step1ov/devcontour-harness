// Полный прогон gates на цели выпуска (alpha.71, ревью B): применимость по
// умолчанию и перенос на интеграцию — ускорение попыток, а приёмка выпуска
// опирается на полный `harness gates` на принятой цели: все gates
// репозитория, без неприменимости и без переноса. `review-release`
// исполняет его сам, когда его нет; `release done` без него отказывает.
//
// Ревью B2 M4: годен только прогон, записанный в состоянии движка
// (`gates-runs`) тем путём, который его исполнил: digest файла итога и
// основание (`gateBasis`) каждого gate. Файл итога, написанный руками,
// без записи в состоянии не засчитывается; смена toolchain, окружения,
// подготовки или версии harness делает прогон устаревшим.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import {
  sha256,
  WORKSPACE_OWNER,
  type ExecutionPolicy,
  type ExecutionView,
} from '../contracts/index.ts';
import type { Engine } from '../engine/engine.ts';
import { gateBasis } from '../verification/applicability.ts';
import { explicitPrerequisites } from '../verification/gate-scope.ts';
import { isDependencyInstall } from '../environment/dependency-network.ts';
import { GATES_RESULT_FILE, type checkGates } from './gates-check.ts';
import { ATTEMPT_ENV_FILE } from '../environment/attempt-ports.ts';

type Repo = ExecutionPolicy['repositories'][number];
type GatesData = Awaited<ReturnType<typeof checkGates>>;

/** Основание каждого gate репозитория под нынешней политикой и версией harness. */
export const gatesBasis = (policy: ExecutionPolicy, repo: Repo, harnessVersion: string) =>
  new Map(repo.gates.map((g) => [g.id, gateBasis(policy, repo, g, harnessVersion)]));

/** Провал среды, а не кода: причина gate или отсутствующий инструмент. */
export const environmentOf = (g: GatesData['gates'][number]): string | undefined =>
  g.status === 'failed' ? g.environment : undefined;

/**
 * Отказ по провалу полного прогона — по виду провала (ревью final M3):
 * код — работой (и `when.always` для gate, читающего файлы вне пакета не
 * через зависимость workspace, ревью final M1); среда или инструмент —
 * исправить среду или gate и повторить `harness gates`.
 */
export function failedRunLine(
  repoId: string,
  runId: string,
  short: string,
  failed: { gate: string; environment?: string }[],
): string {
  const env = failed.filter((g) => g.environment);
  const code = failed.filter((g) => !g.environment);
  const list = (gs: typeof failed) =>
    gs.map((g) => (g.environment ? `${g.gate} [среда: ${g.environment}]` : g.gate)).join(', ');
  const head = `полный прогон gates ${repoId} ${runId} на ${short} не прошёл: ${list(failed) || 'итог не PASS'}`;
  const parts = [
    code.length
      ? `провал кода (${list(code)}) исправьте обычной работой; gate, который читает файлы вне своего пакета не через зависимость workspace, отметьте "when": {"always": true} — иначе работа, задевшая только чужие файлы, его снова не исполнит`
      : '',
    env.length
      ? `провал среды или инструмента (${list(env)}) правкой кода не снять: исправьте окружение или определение gate и повторите harness gates`
      : '',
  ].filter(Boolean);
  return parts.length ? `${head}. ${parts.join('; ')}` : head;
}

/** Предел списка имён переменных окружения прогона gates. */
const GATE_ENV_NAMES_LIMIT = 80;

/**
 * Где смотреть провал gate (alpha.87): журнал gate и его отчёт JUnit
 * (`<gate>.xml` рядом с журналом, если прогон его сохранил) — абсолютные
 * пути каталога прогона.
 */
export function gateLogPaths(g: { gate: string; log?: string | undefined }): {
  log?: string;
  report?: string;
} {
  if (!g.log) return {};
  const report = join(dirname(g.log), `${g.gate}.xml`);
  return { log: g.log, ...(existsSync(report) ? { report } : {}) };
}

/**
 * Переменные, которые прогон gates задаёт сам каждой команде gate: ID
 * репозитория и прогона, фаза, ресурсы, зависимости, компоненты и путь
 * отчёта JUnit (`DEVCONTOUR_*`, `HARNESS_REPORT_PATH`).
 */
const GATES_RUN_OWN_NAMES = [
  'DEVCONTOUR_REPOSITORY_ID',
  'DEVCONTOUR_RUN_ID',
  'DEVCONTOUR_PHASE',
  'DEVCONTOUR_RESOURCES_JSON',
  'DEVCONTOUR_DEPENDENCIES_JSON',
  'DEVCONTOUR_COMPONENTS_JSON',
  'DEVCONTOUR_REPORT_PATH',
  'HARNESS_REPORT_PATH',
] as const;

/**
 * Имена (не значения) переменных окружения, которые прогон gates дал своим
 * командам (alpha.87): свои переменные прогона (`DEVCONTOUR_*`, путь
 * отчёта), окружение политики и репозитория (`inherit`, `values`,
 * `secrets`) и переменные прогона облегчённого режима из его файла
 * окружения (`artifacts/attempt-env.json`: проект compose, порты, секреты,
 * адреса). Проход в чистом окружении (`clean`) вне облегчённого режима
 * задаёт ещё `COMPOSE_PROJECT_NAME`. Процессы, которые запускают тесты, их
 * наследуют.
 */
export function gatesRunEnvNames(
  policy: Pick<ExecutionPolicy, 'environment'>,
  repo: Pick<Repo, 'environment'>,
  logs: string,
  options: { clean?: boolean } = {},
): string[] {
  const names = new Set<string>(GATES_RUN_OWN_NAMES);
  for (const e of [policy.environment, repo.environment]) {
    if (!e) continue;
    for (const k of e.inherit) names.add(k);
    for (const k of Object.keys(e.values)) names.add(k);
    for (const k of Object.keys(e.secrets)) names.add(k);
  }
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(logs, 'artifacts', ATTEMPT_ENV_FILE), 'utf8'),
    );
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      for (const k of Object.keys(raw)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) names.add(k);
  } catch {
    // Нет файла окружения прогона (не облегчённый режим) — только окружение политики.
  }
  if (options.clean) names.add('COMPOSE_PROJECT_NAME');
  return [...names].slice(0, GATE_ENV_NAMES_LIMIT);
}

/**
 * Начало фразы с именами переменных окружения прогона gates (alpha.87): она
 * стоит один раз в сообщении исправлений; поиск одной причины
 * (`findingIdentifiers`) её не читает — имена окружения не причина провала.
 */
export const GATE_ENV_NAMES_TEXT =
  'The gates run gave its commands these environment variables (names only, values withheld):';

/** Фраза с именами переменных окружения прогона gates. */
export const gateEnvNamesLine = (names: readonly string[]) =>
  `${GATE_ENV_NAMES_TEXT} ${names.join(', ')}.`;

/** Записать прогон `harness gates` в состояние движка: digest файла итога и основание gates. */
export function recordGatesRun(engine: Engine, policy: ExecutionPolicy, data: GatesData) {
  // Прерванный прогон (отмена, предел времени) — не итог (ревью final M3), как у CLI gates.
  if (data.interrupted) return;
  const repo = policy.repositories.find((r) => r.id === data.repositoryId);
  if (!repo) return;
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(data.logs, GATES_RESULT_FILE));
  } catch {
    return;
  }
  const basis = gatesBasis(policy, repo, engine.version);
  engine.recordGatesRun(repo.id, data.sha, {
    id: data.id,
    at: new Date().toISOString(),
    digest: sha256(bytes),
    passed: data.passed,
    gates: data.gates.flatMap((g) =>
      basis.has(g.gate)
        ? [
            {
              gate: g.gate,
              status: g.status,
              basis: basis.get(g.gate)!,
              ...(g.coveredBy ? { coveredBy: g.coveredBy } : {}),
              ...(environmentOf(g) ? { environment: environmentOf(g)! } : {}),
            },
          ]
        : [],
    ),
  });
}

/**
 * Почему на `sha` нет годного полного прогона gates репозитория, или
 * undefined: самый поздний прогон из состояния (`gates-runs`), где названы
 * все gates репозитория, прошёл целиком, его файл итога цел (тот же digest),
 * а основание каждого gate — нынешнее.
 */
export function fullGatesProblem(
  view: ExecutionView,
  stateDir: string,
  policy: ExecutionPolicy,
  repo: Repo,
  sha: string,
  harnessVersion: string,
): string | undefined {
  const short = sha.slice(0, 12);
  const next = `harness gates --state <каталог состояния> --repository ${repo.id} --sha ${sha}`;
  const runs = view.local('gates-runs', WORKSPACE_OWNER, `${repo.id}@${sha}`)?.runs ?? [];
  const run = runs
    .filter((r) => repo.gates.every((g) => r.gates.some((x) => x.gate === g.id)))
    .sort((a, b) => a.at.localeCompare(b.at))
    .at(-1);
  if (!run) return `нет полного прогона gates ${repo.id} на цели выпуска ${short}: ${next}`;
  // Покрытый gate (alpha.83, `skipped-covered`) — исход покрывающего gate
  // этого же прогона: прошёл он — засчитан, не прошёл — назван он сам.
  const failed = run.gates.filter(
    (g) =>
      g.status !== 'passed' &&
      !(
        g.status === 'skipped-covered' &&
        g.coveredBy &&
        run.gates.some((x) => x.gate === g.coveredBy)
      ),
  );
  if (failed.length || !run.passed)
    return failedRunLine(
      repo.id,
      run.id,
      short,
      failed.map((g) => ({
        gate: g.gate,
        ...(g.environment ? { environment: g.environment } : {}),
      })),
    );
  let digest: string | undefined;
  try {
    digest = sha256(readFileSync(join(stateDir, 'gates-at', run.id, GATES_RESULT_FILE)));
  } catch {
    digest = undefined;
  }
  if (digest !== run.digest)
    return `итог полного прогона gates ${repo.id} ${run.id} на ${short} не совпадает с записью состояния — ${next}`;
  const basis = gatesBasis(policy, repo, harnessVersion);
  const stale = repo.gates.find(
    (g) => run.gates.find((r) => r.gate === g.id)?.basis !== basis.get(g.id),
  );
  if (stale)
    return `полный прогон gates ${repo.id} ${run.id} на ${short} устарел: основание gate ${stale.id} изменилось (определение, toolchain, окружение, подготовка или версия harness) — ${next}`;
  return undefined;
}

/**
 * Причины по репозиториям с принятыми работами (ревью B2 M2): цель не
 * читается — отказ с ходом; иначе `fullGatesProblem`.
 */
export function releaseGatesProblems(
  view: ExecutionView,
  stateDir: string,
  policy: ExecutionPolicy,
  heads: Readonly<Record<string, string | undefined>>,
  repositories: ReadonlySet<string>,
  harnessVersion: string,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const repo of policy.repositories) {
    if (!repositories.has(repo.id)) continue;
    const head = heads[repo.id];
    out[repo.id] = head
      ? fullGatesProblem(view, stateDir, policy, repo, head, harnessVersion)
      : `цель ${repo.targetRef} репозитория ${repo.id} не читается — полный прогон gates на ней не проверить: исправьте targetRef или путь checkout, затем harness review-release`;
  }
  return out;
}

/**
 * Каскад `not-run` (alpha.85): gate, не исполненный потому, что не прошла его
 * явная предпосылка (`dependsOn`), — не своя находка: его держит провал
 * предпосылки. Корни — непрошедшие gates, которых каскад не держит; у
 * каждого — gates, которые он удержал (транзитивно, в порядке репозитория).
 * Не исполненный по другой причине (потомки прежнего gate не остановлены) —
 * корень, как прежде. Покрытые (`skipped-covered`) сюда не передаются.
 */
export function foldHeldBack(
  repo: Pick<Repo, 'gates'>,
  failed: readonly { gate: string; status: string }[],
): { roots: string[]; held: Map<string, string[]> } {
  const failedIds = new Set(failed.map((g) => g.gate));
  const prerequisites = (id: string) => {
    if (!repo.gates.some((g) => g.id === id)) return [];
    try {
      return explicitPrerequisites(repo.gates, id);
    } catch {
      return [];
    }
  };
  const cascade = new Set(
    failed
      .filter((g) => g.status === 'not-run' && prerequisites(g.gate).some((p) => failedIds.has(p)))
      .map((g) => g.gate),
  );
  const roots = failed.map((g) => g.gate).filter((id) => !cascade.has(id));
  const held = new Map<string, string[]>(roots.map((r) => [r, []]));
  for (const g of failed)
    if (cascade.has(g.gate))
      for (const p of prerequisites(g.gate))
        if (held.has(p) && !held.get(p)!.includes(g.gate)) held.get(p)!.push(g.gate);
  return { roots, held };
}

/** Команда gate — сценарий `check`/`test` менеджера пакетов (`pnpm test`, `npm run check`). */
const packageCheckScript = (command: readonly string[]) => {
  const [tool, ...rest] = command;
  if (!tool || !/^(?:pnpm|npm|yarn|bun)$/.test(tool.split('/').at(-1) ?? '')) return false;
  const args = rest[0] === 'run' ? rest.slice(1) : rest;
  return args.length === 1 && (args[0] === 'check' || args[0] === 'test');
};

/**
 * Gates прохода в чистом окружении ревью выпуска (alpha.85): явный
 * `release.cleanEnvGates` (только объявленные gates репозитория) или по
 * умолчанию — gates с ID `check`/`test` и gates, чья команда — сценарий
 * `check`/`test` менеджера пакетов: собственные проверки проекта.
 */
export function cleanEnvGatesOf(policy: Pick<ExecutionPolicy, 'release'>, repo: Repo): string[] {
  const explicit = policy.release?.cleanEnvGates;
  if (explicit) return explicit.filter((id) => repo.gates.some((g) => g.id === id));
  return repo.gates
    .filter((g) => g.id === 'check' || g.id === 'test' || packageCheckScript(g.command))
    .map((g) => g.id);
}

/**
 * ID в `release.cleanEnvGates`, которых нет среди gates репозитория: проход
 * их не исполняет — предупреждение в записи раунда и в stderr (опечатка
 * иначе тихо выключала бы проход).
 */
export function unknownCleanEnvGates(
  policy: Pick<ExecutionPolicy, 'release'>,
  repo: Pick<Repo, 'gates'>,
): string[] {
  return (policy.release?.cleanEnvGates ?? []).filter((id) => !repo.gates.some((g) => g.id === id));
}

/** ID синтетических gates прохода в чистом окружении (alpha.85, I3): сценарий → gate. */
export const CLEAN_ENV_FALLBACK_IDS = { check: 'root-check', test: 'root-test' } as const;

/**
 * Менеджер пакетов корня репозитория: поле `packageManager` package.json
 * (`pnpm@9…`, `yarn@4…`, `npm@10…`, `bun@1…`), иначе lockfile корня
 * (`pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`/`bun.lock`), иначе npm.
 */
export function packageManagerOf(
  pkg: { packageManager?: unknown },
  rootFiles: readonly string[],
): 'pnpm' | 'npm' | 'yarn' | 'bun' {
  const declared =
    typeof pkg.packageManager === 'string'
      ? /^(pnpm|npm|yarn|bun)@/.exec(pkg.packageManager.trim())?.[1]
      : undefined;
  if (declared === 'pnpm' || declared === 'npm' || declared === 'yarn' || declared === 'bun')
    return declared;
  const has = (f: string) => rootFiles.includes(f);
  if (has('pnpm-lock.yaml')) return 'pnpm';
  if (has('yarn.lock')) return 'yarn';
  if (has('bun.lockb') || has('bun.lock')) return 'bun';
  return 'npm';
}

/**
 * Запасные gates прохода в чистом окружении (alpha.85, I3): когда
 * `release.cleanEnvGates` нет, а умолчание не нашло ни одного gate (gates —
 * сценарии пакетов), — сценарии `check` и `test` корневого package.json на
 * голове выпуска, если они есть: gates `root-check`, `root-test` (вид
 * `check`, команда `<менеджер> run <сценарий>` в корне дерева, предел —
 * самый долгий предел gates репозитория; предпосылки — gates установки
 * зависимостей репозитория (`isDependencyInstall`: однозначный argv
 * менеджера пакетов, ревью R2-N3), иначе без предпосылок; gate
 * репозитория с таким ID — запасного нет). `packageJson` — текст файла на
 * голове (нет файла — undefined), `rootFiles` — имена файлов корня там же.
 */
export function cleanEnvFallbackGates(
  policy: Pick<ExecutionPolicy, 'release'>,
  repo: Repo,
  packageJson: string | undefined,
  rootFiles: readonly string[],
): Repo['gates'] {
  if (policy.release?.cleanEnvGates !== undefined || cleanEnvGatesOf(policy, repo).length)
    return [];
  if (packageJson === undefined) return [];
  let pkg: { scripts?: unknown; packageManager?: unknown };
  try {
    const parsed: unknown = JSON.parse(packageJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    pkg = parsed;
  } catch {
    return [];
  }
  const scripts =
    pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)
      ? (pkg.scripts as Record<string, unknown>)
      : {};
  const manager = packageManagerOf(pkg, rootFiles);
  const installs = repo.gates.filter((g) => isDependencyInstall(g.command)).map((g) => g.id);
  const timeoutMs = Math.max(120_000, ...repo.gates.map((g) => g.timeoutMs));
  return (['check', 'test'] as const)
    .filter(
      (s) =>
        typeof scripts[s] === 'string' &&
        scripts[s].trim() &&
        !repo.gates.some((g) => g.id === CLEAN_ENV_FALLBACK_IDS[s]),
    )
    .map((s) => ({
      id: CLEAN_ENV_FALLBACK_IDS[s],
      kind: 'check' as const,
      command: [manager, 'run', s],
      timeoutMs,
      // Без неявных предпосылок порядка репозитория — только установка
      // зависимостей, если она gate (иначе сценарий шёл бы без node_modules).
      dependsOn: installs,
    }));
}

/** Итог одного gate прохода в чистом окружении с ID прогона, который его дал. */
export type CleanGateResult = GatesData['gates'][number] & { run: string };

/**
 * Gate превысил свой предел времени (`GateTimeout`: «Проверка прервана или
 * превысила timeout»): исход не о коде — ни «провал там тоже», ни кэш.
 */
export const gateTimedOut = (g: { message?: string; summary?: string }) =>
  /превысила timeout|превышен timeout/.test(`${g.message ?? ''} ${g.summary ?? ''}`);

/**
 * Настоящий провал gate (ревью R2-S3): gate исполнен и упал сам — не
 * окружение или инструмент, не предел времени, не `not-run`, не отмена.
 */
export const conclusiveFailure = (g: {
  status: string;
  environment?: string;
  message?: string;
  summary?: string;
}) => g.status === 'failed' && !g.environment && !gateTimedOut(g);
/** Каталог кэша прохода в чистом окружении — рядом с прогонами (`gates-at/`). */
export const CLEAN_ENV_CACHE_DIR = 'clean-env-cache';

const cleanEnvCacheFile = (stateDir: string, repositoryId: string, sha: string) =>
  join(stateDir, 'gates-at', CLEAN_ENV_CACHE_DIR, `${repositoryId}@${sha}.json`);

/**
 * Кэш итогов прохода в чистом окружении (ревью R2-S5): по репозиторию, SHA и
 * основанию gate (`gateBasis`: определение, предпосылки, окружение политики,
 * lifecycle, подготовка, toolchain, версия harness). Хранятся только
 * определённые исходы — прошёл или настоящий провал (`conclusiveFailure`);
 * окружение, предел времени, `not-run` и отмена исполняются снова. Файл не
 * читается или вне формы — кэша нет.
 */
export function readCleanEnvCache(
  stateDir: string,
  repositoryId: string,
  sha: string,
): Map<string, { basis: string; result: CleanGateResult }> {
  const out = new Map<string, { basis: string; result: CleanGateResult }>();
  try {
    const raw = JSON.parse(
      readFileSync(cleanEnvCacheFile(stateDir, repositoryId, sha), 'utf8'),
    ) as { gates?: Record<string, { basis?: unknown; result?: Partial<CleanGateResult> }> };
    for (const [id, e] of Object.entries(raw.gates ?? {}))
      if (
        typeof e?.basis === 'string' &&
        e.result?.gate === id &&
        typeof e.result.run === 'string' &&
        (e.result.status === 'passed' || e.result.status === 'failed')
      )
        out.set(id, { basis: e.basis, result: e.result as CleanGateResult });
  } catch {
    // Нет файла или он испорчен — кэша нет.
  }
  return out;
}

/** Дописать определённые исходы прогона в кэш (запись через временный файл). */
export function writeCleanEnvCache(
  stateDir: string,
  repositoryId: string,
  sha: string,
  entries: readonly { basis: string; result: CleanGateResult }[],
): void {
  const keep = entries.filter((e) => e.result.status === 'passed' || conclusiveFailure(e.result));
  if (!keep.length) return;
  const file = cleanEnvCacheFile(stateDir, repositoryId, sha);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const cache = readCleanEnvCache(stateDir, repositoryId, sha);
    for (const e of keep) cache.set(e.result.gate, e);
    mkdirSync(join(stateDir, 'gates-at', CLEAN_ENV_CACHE_DIR), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ gates: Object.fromEntries(cache) }, null, 2) + '\n');
    renameSync(tmp, file);
  } catch {
    // Кэш — ускорение: отказ записи прогон не отменяет; свой временный
    // файл (имя с UUID этого вызова) убирается.
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Не убрался — останется файлом .tmp в каталоге кэша.
    }
  }
}
