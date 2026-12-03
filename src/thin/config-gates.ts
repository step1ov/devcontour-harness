// Gates с изменённой конфигурацией на сдаче потока solo (alpha.80). В пилоте
// все браузерные сценарии проходили в прогонах исполнителя, но полный прогон
// выпуска уронил `site-browser` и `admin-browser`: работа создала и поменяла
// конфигурацию Playwright, JUnit-отчёт оказался не по объявленному
// `report.path`, а на сдаче эти gates не исполнялись (в поручении — только
// быстрые проверки). Целый лишний раунд выпуска. Теперь сдача solo
// дополнительно исполняет каждый gate репозитория вне поручения, чьи файлы
// определения (конфигурация и раннер — как у совета `THIN_GATE_CONFIG`, и
// script `package.json`, через который gate зовёт раннер) правка работы
// (база..кандидат) задевает.
//
// Сдача исправления выпуска (alpha.82, P16a-2): работа, созданная после
// раунда ревью выпуска, добавила настройку окружения, а дешёвый `env-check`
// (`when.always`) не был в её поручении — он упал только в полном прогоне
// выпуска, и понадобилась ещё одна работа-исправление. Теперь сдача такой
// работы исполняет ещё и все дешёвые gates репозитория (`check` без `ui`),
// которые она не исполнила, — с учётом применимости.

import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WORKSPACE_OWNER, type ExecutionView, type GatePolicy } from '../contracts/index.ts';
import { git } from '../environment/process.ts';
import { gateConfigPaths } from '../planning/check.ts';
import { changedPaths, explicitCondition, gateDecisions } from '../verification/applicability.ts';
import {
  explicitPrerequisites,
  gatePrerequisites,
  orderedScope,
} from '../verification/gate-scope.ts';
import { workspaceGraphAt } from '../verification/workspace-graph.ts';

/** Gate вне поручения, исполненный на сдаче, и почему. */
export interface ConfigGate {
  gate: string;
  /** Изменённые файлы определения; у предпосылки — пусто. */
  paths: string[];
  /** Предпосылка (явная `dependsOn` или по порядку профиля) gate с изменённой конфигурацией. */
  prerequisiteOf?: string;
}

/** Стадия замеров такого gate: её видно в `view --work` и в `status`. */
export const configGateStage = (gate: string) => `integration-gate-config-changed:${gate}`;

const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** Путь от корня репозитория: `cwd` gate и относительный путь, без выхода за корень. */
function under(base: string | undefined, p: string): string | undefined {
  const parts: string[] = [];
  for (const seg of [...(base ?? '').split('/'), ...p.split('/')]) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : undefined;
}

/** Флаги менеджера со значением: значение — не имя script (ревью alpha.80 M1). */
const VALUE_FLAGS: Record<string, readonly string[]> = {
  npm: ['--workspace', '-w', '--loglevel', '--prefix', '-C', '--dir', '--cwd'],
  pnpm: ['--filter', '-F', '--loglevel', '--dir', '-C', '--prefix', '--cwd'],
  yarn: ['--cwd', '--loglevel'],
  bun: ['--filter', '-F', '--cwd', '--loglevel'],
};
const DIR_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd']);
const SELECTOR_FLAGS = new Set(['--filter', '-F', '--workspace', '-w']);

/** Script gate: каталог `package.json` от корня и/или выбор пакета workspace. */
export interface PackageScript {
  dir: string | undefined;
  script: string;
  /** `--filter`/`--workspace`/`yarn workspace <имя>`: имя или путь пакета. */
  selector?: string;
}

/**
 * Script менеджера пакетов, которым gate зовёт раннер (`npm run test:e2e`,
 * `pnpm e2e`, `yarn run e2e`, `npm test`, `pnpm --filter @app/web run build`,
 * `yarn workspace web e2e`), каталог его `package.json`
 * (`--prefix`/`-C`/`--dir`/`--cwd`) и выбор пакета. Иначе undefined;
 * `bun test` — свой раннер bun, не script.
 */
export function packageScript(
  gate: Pick<GatePolicy, 'command' | 'cwd'>,
): PackageScript | undefined {
  const argv = gate.command;
  const i = argv.findIndex((a) => MANAGERS.has(a.split('/').at(-1)!));
  if (i < 0) return undefined;
  const manager = argv[i]!.split('/').at(-1)!;
  const valued = VALUE_FLAGS[manager] ?? [];
  let dir = gate.cwd;
  let selector: string | undefined;
  const rest: string[] = [];
  for (let k = i + 1; k < argv.length; k++) {
    const a = argv[k]!;
    if (a === '--') break;
    if (a.startsWith('-')) {
      const [flag, inline] = a.includes('=')
        ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
        : [a, undefined];
      if (!valued.includes(flag)) continue;
      const value = inline ?? argv[++k];
      if (!value) return undefined;
      if (DIR_FLAGS.has(flag)) {
        if (value.startsWith('/')) return undefined;
        dir = under(dir, value);
      } else if (SELECTOR_FLAGS.has(flag)) selector = value;
      continue;
    }
    // `yarn workspace <имя> <script>`.
    if (manager === 'yarn' && !rest.length && a === 'workspace' && !selector) {
      selector = argv[++k];
      if (!selector) return undefined;
      continue;
    }
    rest.push(a);
    if (rest.length === 2) break;
  }
  const [first, second] = rest;
  if (!first) return undefined;
  const at = (script: string): PackageScript => ({
    dir,
    script,
    ...(selector ? { selector } : {}),
  });
  if (first === 'run' || first === 'run-script') return second ? at(second) : undefined;
  if (manager === 'bun' && first === 'test') return undefined;
  if (first === 'test' || first === 't') return at('test');
  // `pnpm e2e`, `yarn e2e`, `bun e2e` — script без `run`; у npm так нельзя.
  if (manager !== 'npm' && !['install', 'add', 'exec', 'dlx', 'x', 'workspaces'].includes(first))
    return at(first);
  return undefined;
}

/** Команда script как argv (грубо: пробелы, кавычки и разделители оболочки). */
const scriptArgv = (text: string) =>
  text
    .split(/\s+|&&|\|\||;/)
    .map((t) => t.replace(/['"]/g, ''))
    .filter(Boolean);

async function scriptAt(cwd: string, sha: string, path: string, script: string) {
  try {
    const manifest = JSON.parse(await git(cwd, 'show', `${sha}:${path}`)) as {
      scripts?: Record<string, unknown>;
    };
    const value = manifest.scripts?.[script];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

type Git = { cwd: string; from: string; to: string };

/**
 * Каталоги `package.json` script gate. Без выбора пакета — каталог gate
 * (`--prefix`…). Выбор (`--filter`, `--workspace`) — пакет графа workspace
 * на кандидате по имени или пути; не нашёлся — undefined (тогда — любой
 * изменённый `package.json` с изменённым script того же имени).
 */
async function scriptDirs(
  script: PackageScript,
  graph: () => Promise<Awaited<ReturnType<typeof workspaceGraphAt>>>,
): Promise<(string | undefined)[] | undefined> {
  if (!script.selector) return [script.dir];
  const graphOf = await graph();
  if (typeof graphOf === 'string') return undefined;
  const wanted = script.selector.replace(/^\.\.\.|\.\.\.$/g, '').replace(/^\{|\}$/g, '');
  const asPath = under(script.dir, wanted);
  const found = graphOf.filter(
    (p) => p.name === wanted || (asPath !== undefined && p.dir === asPath),
  );
  if (found.length !== 1) return undefined;
  const d = found[0]!.dir;
  return [d === '' || d === '.' ? undefined : d];
}

/** Изменённые файлы определения gate через его script `package.json`. */
async function scriptPaths(
  script: PackageScript,
  touched: ReadonlySet<string>,
  git_: Git,
  graph: () => Promise<Awaited<ReturnType<typeof workspaceGraphAt>>>,
): Promise<string[]> {
  const out = new Set<string>();
  const dirs = await scriptDirs(script, graph);
  const manifests =
    dirs?.map((d) => under(d, 'package.json') ?? 'package.json') ??
    [...touched].filter((p) => p === 'package.json' || p.endsWith('/package.json'));
  for (const manifest of manifests) {
    const now = await scriptAt(git_.cwd, git_.to, manifest, script.script);
    if (
      touched.has(manifest) &&
      now !== (await scriptAt(git_.cwd, git_.from, manifest, script.script))
    )
      out.add(manifest);
    // Раннер из текста script: его конфигурация — в каталоге `package.json`.
    if (now && dirs) {
      const dir =
        manifest === 'package.json' ? undefined : manifest.slice(0, -'/package.json'.length);
      for (const p of gateConfigPaths({ command: scriptArgv(now), ...(dir ? { cwd: dir } : {}) }))
        if (touched.has(p)) out.add(p);
    }
  }
  return [...out];
}

/**
 * Gates репозитория вне `scope` (gates, уже исполненные сдачей), чьё
 * определение задевает правка `changed` (пути от корня, база..кандидат), с
 * их предпосылками (`gatePrerequisites`: явные и по порядку профиля) вне
 * `scope` — в порядке профиля. `cwd` — дерево с объектами `from` и `to`
 * (чтение `package.json` и графа workspace).
 */
export async function configChangedGates(
  gates: readonly GatePolicy[],
  scope: readonly string[],
  changed: readonly string[],
  git_: Git,
): Promise<ConfigGate[]> {
  const touched = new Set(changed);
  let graph: Promise<Awaited<ReturnType<typeof workspaceGraphAt>>> | undefined;
  const graphOf = () =>
    (graph ??= workspaceGraphAt(git_.cwd, git_.to).catch((e: unknown) => String(e)));
  const hit = new Map<string, string[]>();
  for (const gate of gates) {
    if (scope.includes(gate.id)) continue;
    const paths = new Set(gateConfigPaths(gate).filter((p) => touched.has(p)));
    const script = packageScript(gate);
    if (script) for (const p of await scriptPaths(script, touched, git_, graphOf)) paths.add(p);
    if (paths.size) hit.set(gate.id, [...paths].sort());
  }
  if (!hit.size) return [];
  const out = new Map<string, ConfigGate>();
  for (const [id, paths] of hit) {
    for (const dep of gatePrerequisites([...gates], id))
      if (!scope.includes(dep) && !hit.has(dep) && !out.has(dep))
        out.set(dep, { gate: dep, paths: [], prerequisiteOf: id });
    out.set(id, { gate: id, paths });
  }
  const ids = gates.filter((g) => out.has(g.id)).map((g) => g.id);
  return orderedScope([...gates], ids).map((g) => out.get(g.id)!);
}

/** Строка исполнителю и в артефакт: почему gate вне поручения исполнен. */
export const configGateReason = (g: ConfigGate) =>
  g.prerequisiteOf
    ? `${g.gate}: prerequisite of ${g.prerequisiteOf}`
    : `${g.gate}: gate config changed (${g.paths.join(', ')})`;

/** Стадия замеров gate, исполненного сдачей исправления выпуска (alpha.82). */
export const releaseFixStage = (gate: string) => `integration-gate-release-fix:${gate}`;

/** Дешёвый gate (alpha.82): проверка (`check`) без UI. */
export const cheapGate = (gate: Pick<GatePolicy, 'kind' | 'ui'>) =>
  gate.kind === 'check' && !gate.ui;

/**
 * Сдача — исправление выпуска (alpha.82): у нынешнего выпуска (после итога
 * прежнего `release done`, если он был) уже есть раунд ревью выпуска.
 */
export function releaseFixHandover(view: Pick<ExecutionView, 'local' | 'locals'>): boolean {
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  return view
    .locals('code-reviews', WORKSPACE_OWNER)
    .some((r) => r.value.kind === 'release' && !(done && r.value.at <= done));
}

/**
 * Тот же запуск: та же команда в том же каталоге (alpha.83), того же вида и с
 * тем же JUnit `report` (или оба без него; ревью alpha.83 N4) — gate с
 * отчётом проверяет больше, чем исход команды.
 */
export const sameGateRun = (
  a: Pick<GatePolicy, 'command' | 'cwd' | 'kind'> & Partial<Pick<GatePolicy, 'report'>>,
  b: Pick<GatePolicy, 'command' | 'cwd' | 'kind'> & Partial<Pick<GatePolicy, 'report'>>,
) =>
  a.kind === b.kind &&
  isDeepStrictEqual(a.report, b.report) &&
  a.command.length === b.command.length &&
  a.command.every((x, i) => x === b.command[i]) &&
  posix.normalize(a.cwd ?? '.') === posix.normalize(b.cwd ?? '.');

/**
 * Дешёвые gates репозитория вне поручения для сдачи исправления выпуска
 * (alpha.83): без gates поручения и `exclude` (выбранных по изменённой
 * конфигурации) — по ID; повтор того же запуска (`sameGateRun`) под другим
 * ID — в `duplicates` (артефакт сдачи). Запуск сравнивается с `ran` — gates,
 * которые сдача действительно исполнила (по умолчанию — все `order`), и с
 * `exclude`: двойник gate поручения, пропущенного как неприменимый, сам
 * исполняется (ревью alpha.83 B3).
 */
export function releaseFixCandidates(
  repoGates: readonly GatePolicy[],
  order: readonly Pick<GatePolicy, 'id' | 'command' | 'cwd' | 'kind' | 'report'>[],
  exclude: ReadonlySet<string> = new Set(),
  ran: readonly Pick<GatePolicy, 'id' | 'command' | 'cwd' | 'kind' | 'report'>[] = order,
): { candidates: GatePolicy[]; duplicates: { gate: string; of: string }[] } {
  const excluded = repoGates.filter((g) => exclude.has(g.id));
  const known = [...order, ...excluded];
  const executed = [...ran, ...excluded];
  const candidates: GatePolicy[] = [];
  const duplicates: { gate: string; of: string }[] = [];
  for (const g of repoGates) {
    if (!cheapGate(g) || known.some((x) => x.id === g.id)) continue;
    const same = executed.find((x) => sameGateRun(x, g));
    if (same) duplicates.push({ gate: g.id, of: same.id });
    else candidates.push(g);
  }
  return { candidates, duplicates };
}

/** Gate сдачи исправления выпуска и почему. */
export interface ReleaseFixGate {
  gate: string;
  /** Предпосылка (явная `dependsOn` или по порядку профиля) дешёвого gate. */
  prerequisiteOf?: string;
}

/**
 * Применимость дешёвых gates вне поручения (alpha.82) по правке работы
 * (`ranges`: база..кандидат и база..слияние): gate без `when.paths`
 * (`when.always`, без `when`, пакет workspace) исполняется; с `when.paths`
 * — если правка задевает его путь или неявный вход (`gateDecisions`).
 * Записи `not-applicable` нет: её принимают только у gate области попытки;
 * пропущенные — в `skipped` (артефакт сдачи).
 */
export async function applicableCheap(
  repo: { gates: GatePolicy[]; protectedPaths: readonly string[] },
  candidates: GatePolicy[],
  cwd: string,
  ranges: { from: string; to: string }[],
): Promise<{ run: string[]; skipped: string[] }> {
  if (!candidates.length) return { run: [], skipped: [] };
  const changed = candidates.some((g) => explicitCondition(g))
    ? await changedPaths(cwd, ranges)
    : undefined;
  const decisions = gateDecisions({
    repo,
    scope: candidates,
    proof: new Set(),
    changedFor: () => changed,
    conditionFor: explicitCondition,
  });
  return {
    run: decisions.filter((d) => d.run).map((d) => d.gate.id),
    skipped: decisions.filter((d) => !d.run).map((d) => d.gate.id),
  };
}

/**
 * Gates сдачи исправления выпуска: `cheap` (дешёвые gates, уже прошедшие
 * применимость) вне `scope` (исполненные сдачей и выбранные по изменённой
 * конфигурации) с их предпосылками вне `scope` — в порядке профиля.
 */
export function releaseFixGates(
  gates: readonly GatePolicy[],
  scope: readonly string[],
  cheap: readonly string[],
  skipped: readonly string[] = [],
): ReleaseFixGate[] {
  const hit = cheap.filter((id) => !scope.includes(id));
  if (!hit.length) return [];
  const out = new Map<string, ReleaseFixGate>();
  for (const id of hit) {
    // Явные предпосылки (`dependsOn`) — всегда; неявные (более ранние check
    // профиля) — только дешёвые и не признанные неприменимыми (ревью a82 M1):
    // ранний UI-gate или gate вне правки сдачу исправления не удлиняет.
    const explicit = new Set(explicitPrerequisites([...gates], id));
    for (const dep of gatePrerequisites([...gates], id)) {
      const gate = gates.find((g) => g.id === dep)!;
      if (!explicit.has(dep) && (!cheapGate(gate) || skipped.includes(dep))) continue;
      if (!scope.includes(dep) && !hit.includes(dep) && !out.has(dep))
        out.set(dep, { gate: dep, prerequisiteOf: id });
    }
    out.set(id, { gate: id });
  }
  const ids = gates.filter((g) => out.has(g.id)).map((g) => g.id);
  return orderedScope([...gates], ids).map((g) => out.get(g.id)!);
}
