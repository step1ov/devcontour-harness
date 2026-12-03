import { posix } from 'node:path';
import type { GatePolicy } from '../contracts/index.ts';
import { git } from '../environment/process.ts';
import { workspaceGraphAt } from './workspace-graph.ts';

/**
 * Покрытие gate другим gate того же профиля (alpha.83): только статический
 * разбор команд и `scripts` package.json на коммите, без исполнения. Gate B
 * покрыт gate A, когда разбор показывает, что A исполняет то же, что B:
 *
 * - команда B — `npm|pnpm|yarn run <script>` пакета P (или `pnpm --filter`,
 *   `npm -w`, `yarn workspace`), а A запускает этот script в P — прямо,
 *   рекурсивно по workspace (`pnpm -r run X`, `npm run X --workspaces`,
 *   `yarn workspaces run X`) или через script, который его вызывает;
 * - или script, который исполняет A, буквально содержит команду B в том же
 *   каталоге.
 *
 * `turbo run` покрывающим не считается (ревью alpha.83 S4): кэш turbo
 * воспроизводит прежний вывод без исполнения, а строгий режим env меняет
 * окружение задачи — это не то же исполнение.
 *
 * Скрипты разбираются только цепочкой `&&` (провал любого звена роняет A);
 * `;`, `||`, `|`, `#`, подстановки, кавычки и перенаправления разбор
 * останавливают, как и звено со встроенной командой оболочки, которая может
 * завершить или пропустить остаток цепочки (`exit`, `exec`, `false`, `set`,
 * `eval`, ...), и присваивание переменной. Всё, в чём нет уверенности, — «не
 * покрыт».
 */

/** Покрытие: gate `gate` исполняется внутри `by`. */
export interface GateCoverage {
  gate: string;
  by: string;
  /** Что именно `by` исполняет из `gate`, для человека. */
  reason: string;
}

/** Пакет дерева: каталог от корня (`.` — корень) и его scripts. */
export interface ScriptPackage {
  dir: string;
  name?: string;
  scripts: Record<string, string>;
}

/** Scripts дерева: корень, пакеты workspace (`workspace` — их каталоги, без корня). */
export interface ScriptTree {
  packages: ScriptPackage[];
  workspace: string[];
}

type Gate = Pick<GatePolicy, 'id' | 'command' | 'cwd' | 'kind'> &
  Partial<Pick<GatePolicy, 'ui' | 'property' | 'artifacts' | 'dependsOn' | 'report'>>;

/** Единица исполнения: script пакета или буквальная команда в каталоге. */
type Unit =
  { kind: 'script'; dir: string; script: string } | { kind: 'cmd'; dir: string; text: string };

const unitKey = (u: Unit) =>
  u.kind === 'script' ? `script\0${u.dir}\0${u.script}` : `cmd\0${u.dir}\0${u.text}`;
const unitText = (u: Unit) =>
  u.kind === 'script'
    ? `script "${u.script}" ${u.dir === '.' ? 'of the root package' : `in ${u.dir}`}`
    : `command "${u.text}" ${u.dir === '.' ? 'at the root' : `in ${u.dir}`}`;

const base = (raw: string) => posix.basename(raw).replace(/\.(c?js|cmd|exe)$/i, '');

/** Каталог от корня: `at` + относительный путь; выход за корень — undefined. */
function joinDir(at: string, rel: string) {
  if (posix.isAbsolute(rel)) return undefined;
  const path = posix.normalize(posix.join(at, rel)).replace(/\/$/, '');
  return path === '..' || path.startsWith('../') ? undefined : path === '' ? '.' : path;
}

/** Встроенные команды pnpm/yarn: `pnpm <имя>` с ними — не script. */
const builtins = new Set(
  'add audit bin cache config create deploy dlx exec fetch help i import info init install install-test it licenses link list ls outdated pack patch patch-commit prune publish rb rebuild remove rm root run run-script server setup store unlink up update upgrade why workspace workspaces x node env'.split(
    ' ',
  ),
);
/** Флаги без значения, которые не меняют, что исполняется. */
const quietFlags = new Set([
  '--if-present',
  '--silent',
  '-s',
  '--stream',
  '--parallel',
  '--aggregate-output',
  '--color',
  '--no-color',
]);
/** Вызов script: в одном пакете или рекурсивно по workspace. */
type Call =
  | { kind: 'package'; dir: string; script: string }
  | { kind: 'recursive'; script: string; root: boolean };

/**
 * Вызовы scripts командой `argv` в каталоге `at`, или undefined — команда не
 * разобрана наверняка (не менеджер пакетов, неизвестный флаг, аргументы
 * script, фильтр по шаблону).
 */
export function scriptCalls(
  argv: readonly string[],
  at: string,
  tree: ScriptTree,
): Call[] | undefined {
  const tool = base(argv[0] ?? '');
  let args = argv.slice(1);
  const byName = (name: string) => tree.packages.find((p) => p.name === name)?.dir;
  const pkgDir = (spec: string, from: string) => {
    if (spec === '.' || spec.startsWith('./') || spec.startsWith('../')) {
      const dir = joinDir(from, spec.replace(/^\{(.*)\}$/, '$1'));
      return dir && tree.packages.some((p) => p.dir === dir) ? dir : undefined;
    }
    return /^(@[^/\s]+\/)?[^/\s@*?{}[\]!^]+$/.test(spec) ? byName(spec) : undefined;
  };
  // turbo (прямо, `pnpm turbo`, `yarn turbo`) покрывающим не считается: кэш
  // и строгий env делают его исполнение не равносильным (ревью alpha.83 S4).
  if (tool === 'turbo' || ((tool === 'pnpm' || tool === 'yarn') && args[0] === 'turbo'))
    return undefined;
  if (tool !== 'pnpm' && tool !== 'npm' && tool !== 'yarn') return undefined;
  let dir = at;
  let recursive = false;
  let root = false;
  const packages: string[] = [];
  let script: string | undefined;
  if (tool === 'yarn') {
    if (args[0] === 'workspace') {
      const d = args[1] ? pkgDir(args[1], at) : undefined;
      if (!d) return undefined;
      dir = d;
      args = args.slice(2);
    } else if (args[0] === 'workspaces') {
      // yarn 1: `yarn workspaces run X` — все пакеты workspace.
      if (args[1] !== 'run') return undefined;
      recursive = true;
      args = args.slice(1);
    }
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // Аргументы после имени script уходят в script (pnpm, yarn) и меняют
    // исполнение; у npm это флаги npm (аргументы script — только после `--`).
    if (script !== undefined && (tool !== 'npm' || !a.startsWith('-') || a === '--'))
      return undefined;
    if (quietFlags.has(a)) continue;
    if (tool === 'pnpm' && (a === '-r' || a === '--recursive')) recursive = true;
    else if (tool === 'pnpm' && (a === '-w' || a === '--workspace-root')) dir = '.';
    else if (tool === 'pnpm' && a === '--include-workspace-root') root = true;
    else if (tool === 'npm' && (a === '--workspaces' || a === '-ws')) recursive = true;
    else if (tool === 'npm' && a === '--include-workspace-root') root = true;
    else if (
      (tool === 'pnpm' && (a === '--filter' || a === '-F')) ||
      (tool === 'npm' && (a === '--workspace' || a === '-w'))
    ) {
      const d = args[i + 1] !== undefined ? pkgDir(args[++i]!, at) : undefined;
      if (!d) return undefined;
      packages.push(d);
    } else if (tool === 'pnpm' && (a.startsWith('--filter=') || a.startsWith('-F='))) {
      const d = pkgDir(a.slice(a.indexOf('=') + 1), at);
      if (!d) return undefined;
      packages.push(d);
    } else if (tool === 'npm' && a.startsWith('--workspace=')) {
      const d = pkgDir(a.slice('--workspace='.length), at);
      if (!d) return undefined;
      packages.push(d);
    } else if (
      (tool === 'pnpm' && (a === '-C' || a === '--dir')) ||
      (tool === 'npm' && a === '--prefix')
    ) {
      const d = args[i + 1] !== undefined ? joinDir(at, args[++i]!) : undefined;
      if (!d) return undefined;
      dir = d;
    } else if (a.startsWith('-')) return undefined;
    else if (a === 'run' || a === 'run-script') {
      if (args[i + 1] === undefined || args[i + 1]!.startsWith('-')) {
        // `pnpm run --if-present X`: флаги перед именем.
        let j = i + 1;
        while (args[j] !== undefined && quietFlags.has(args[j]!)) j++;
        if (args[j] === undefined || args[j]!.startsWith('-')) return undefined;
        script = args[j]!;
        i = j;
      } else script = args[++i]!;
    } else if (a === 'test' || a === 't') script = 'test';
    else if (tool !== 'npm' && !builtins.has(a)) script = a;
    else return undefined;
  }
  if (script === undefined || !/^[\w:.@/-]+$/.test(script)) return undefined;
  if (recursive && packages.length) return undefined;
  // Рекурсия по workspace — только из его корня: из подкаталога набор
  // пакетов зависит от менеджера и версии.
  if (recursive) return at === '.' ? [{ kind: 'recursive', script, root }] : undefined;
  if (root) return undefined;
  const dirs = packages.length ? packages : [dir];
  // Короткая форма (`pnpm lint`) — script, только если он объявлен.
  if (!dirs.every((d) => tree.packages.some((p) => p.dir === d))) return undefined;
  return dirs.map((d) => ({ kind: 'package', dir: d, script: script }));
}

/**
 * Встроенные команды и слова оболочки, которые могут завершить, заменить или
 * пропустить остаток цепочки либо поменять окружение следующих звеньев
 * (ревью alpha.83 B2). Звено с таким argv[0] покрытия не даёт: неизвестное
 * имя допустимо только как обычная программа.
 */
const shellWords = new Set(
  'exit exec return kill set unset export false trap eval source . : break continue shift wait builtin command enable alias unalias readonly declare typeset local let shopt ulimit umask pushd popd logout suspend fg bg jobs disown times hash getopts read type ! if then else elif fi do done while until for case esac select function time coproc'.split(
    ' ',
  ),
);

/** Звенья цепочки `&&`, или undefined — script не разобрать наверняка. */
function chain(text: string): string[][] | undefined {
  const segments = text.split('&&').map((s) => s.trim());
  if (segments.some((s) => !s || /[;|&<>`$()'"\\\n*?{}[\]#]/.test(s))) return undefined;
  const links = segments.map((s) => s.split(/\s+/));
  // Звено, которое может остановить или пропустить следующие, или
  // присваивание (`CI=1 cmd`) — разбор останавливается целиком.
  if (links.some((argv) => shellWords.has(posix.basename(argv[0]!)) || argv[0]!.includes('=')))
    return undefined;
  return links;
}

const LIMIT = 2000;

/**
 * Что исполняет gate: его вызовы scripts (рекурсивно по scripts пакетов) и
 * буквальные команды — ключи единиц.
 */
function executed(gate: Gate, tree: ScriptTree): Map<string, Unit> {
  const out = new Map<string, Unit>();
  const at = joinDir('.', gate.cwd ?? '.') ?? '.';
  const add = (u: Unit) => {
    if (out.has(unitKey(u)) || out.size >= LIMIT) return false;
    out.set(unitKey(u), u);
    return true;
  };
  const visitScript = (dir: string, script: string) => {
    const pkg = tree.packages.find((p) => p.dir === dir);
    const text = pkg?.scripts[script];
    if (text === undefined) return;
    if (!add({ kind: 'script', dir, script })) return;
    const links = chain(text);
    if (!links) return;
    let cwd = dir;
    for (const argv of links) {
      if (argv[0] === 'cd') {
        const next = argv.length === 2 ? joinDir(cwd, argv[1]!) : undefined;
        if (!next) return;
        cwd = next;
        continue;
      }
      add({ kind: 'cmd', dir: cwd, text: argv.join(' ') });
      for (const call of scriptCalls(argv, cwd, tree) ?? []) visitCall(call);
    }
  };
  const visitCall = (call: Call) => {
    if (call.kind === 'package') visitScript(call.dir, call.script);
    else
      for (const dir of [...(call.root ? ['.'] : []), ...tree.workspace])
        visitScript(dir, call.script);
  };
  add({ kind: 'cmd', dir: at, text: gate.command.join(' ') });
  for (const call of scriptCalls(gate.command, at, tree) ?? []) visitCall(call);
  return out;
}

/**
 * Единицы, исполнение которых равносильно gate: буквальная команда; и, если
 * команда разобрана, — её scripts (у пакета без `pre`/`post`-script: их
 * исполнение зависит от менеджера и его настроек).
 */
function required(gate: Gate, tree: ScriptTree): { literal: Unit; scripts?: Unit[] } {
  const at = joinDir('.', gate.cwd ?? '.') ?? '.';
  const literal: Unit = { kind: 'cmd', dir: at, text: gate.command.join(' ') };
  const calls = scriptCalls(gate.command, at, tree);
  if (!calls?.length) return { literal };
  const units: Unit[] = [];
  for (const call of calls) {
    const dirs =
      call.kind === 'package'
        ? [call.dir]
        : [...(call.root ? ['.'] : []), ...tree.workspace].filter(
            (d) => tree.packages.find((p) => p.dir === d)?.scripts[call.script] !== undefined,
          );
    for (const dir of dirs) {
      const scripts = tree.packages.find((p) => p.dir === dir)?.scripts ?? {};
      if (scripts[call.script] === undefined) return { literal };
      if (scripts['pre' + call.script] !== undefined || scripts['post' + call.script] !== undefined)
        return { literal };
      units.push({ kind: 'script', dir, script: call.script });
    }
  }
  return units.length ? { literal, scripts: units } : { literal };
}

/**
 * Пары покрытия gates одного профиля (`gates` — в порядке профиля): все
 * gate B, которые исполняет gate A. Gate с UI, генеративный, с артефактами,
 * с JUnit `report` или предпосылка другого gate (`dependsOn`) покрытым не
 * считается: его исполнение даёт больше, чем исход команды.
 */
export function gateCoverage(gates: readonly Gate[], tree: ScriptTree): GateCoverage[] {
  const runs = new Map(gates.map((g) => [g.id, executed(g, tree)]));
  const depended = new Set(gates.flatMap((g) => g.dependsOn ?? []));
  const out: GateCoverage[] = [];
  for (const b of gates) {
    // Gate с JUnit `report` покрытым не бывает (ревью alpha.83 B1): его
    // прогон читает отчёт и падает на провалах и пропущенных случаях даже при
    // коде 0 — исход команды внутри другого gate этого не проверяет.
    if (b.ui || b.property || b.artifacts?.length || b.report || depended.has(b.id)) continue;
    const need = required(b, tree);
    for (const a of gates) {
      if (a.id === b.id) continue;
      const run = runs.get(a.id)!;
      if (run.has(unitKey(need.literal)))
        out.push({
          gate: b.id,
          by: a.id,
          reason: `${a.id} runs ${unitText(need.literal)}`,
        });
      else if (need.scripts?.every((u) => run.has(unitKey(u))))
        out.push({
          gate: b.id,
          by: a.id,
          reason: `${a.id} runs ${need.scripts.map(unitText).join(', ')}`,
        });
    }
  }
  return out;
}

/**
 * Gates набора, которые можно не исполнять: покрыты gate, который в наборе
 * исполняется. Из взаимно покрывающих (одна и та же команда) остаётся
 * более ранний. Покрывающий gate позже покрытого — только если между ними
 * нет других gates или покрытый — `test` (его исход другим gates не нужен):
 * иначе gate между ними мог бы опираться на то, что покрытый оставляет.
 */
export function coveredSkips(
  gates: readonly Pick<GatePolicy, 'id' | 'kind'>[],
  coverage: readonly GateCoverage[],
): GateCoverage[] {
  const index = new Map(gates.map((g, i) => [g.id, i]));
  const covers = (a: string, b: string) => coverage.some((c) => c.by === a && c.gate === b);
  // Кандидат на пропуск: покрыт хотя бы одним gate, который не уступает ему.
  const yields = (b: string) =>
    coverage.some((c) => c.gate === b && !(covers(b, c.by) && index.get(b)! < index.get(c.by)!));
  const kept = new Set(gates.filter((g) => !yields(g.id)).map((g) => g.id));
  const out: GateCoverage[] = [];
  for (const b of gates) {
    if (kept.has(b.id)) continue;
    const at = index.get(b.id)!;
    const by = coverage.find((c) => {
      if (c.gate !== b.id || !kept.has(c.by)) return false;
      const ai = index.get(c.by)!;
      return ai < at || ai === at + 1 || b.kind === 'test';
    });
    if (by) out.push(by);
    else kept.add(b.id);
  }
  // Gate, оставленный из-за порядка, сам может покрывать другие: их выбор уже
  // сделан по исполняемым gates (`kept` на момент выбора), это безопасно.
  return out;
}

/** package.json каталога на коммите: scripts и имя, или undefined. */
async function manifestAt(cwd: string, sha: string, dir: string) {
  const path = dir === '.' ? 'package.json' : `${dir}/package.json`;
  let text: string;
  try {
    text = await git(cwd, 'show', `${sha}:${path}`);
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const v = value as { name?: unknown; scripts?: unknown };
    const scripts =
      v.scripts && typeof v.scripts === 'object'
        ? Object.fromEntries(
            Object.entries(v.scripts as Record<string, unknown>).filter(
              (e): e is [string, string] => typeof e[1] === 'string',
            ),
          )
        : {};
    return { dir, ...(typeof v.name === 'string' ? { name: v.name } : {}), scripts };
  } catch {
    return undefined;
  }
}

/**
 * Scripts дерева на коммите: корень, пакеты workspace и каталоги `cwd`
 * gates — из объектов Git, не из рабочего дерева.
 */
export async function scriptTreeAt(
  cwd: string,
  sha: string,
  gates: readonly Pick<GatePolicy, 'cwd'>[],
): Promise<ScriptTree> {
  const graph = await workspaceGraphAt(cwd, sha);
  const workspace = typeof graph === 'string' ? [] : graph.map((p) => p.dir);
  const packages: ScriptPackage[] =
    typeof graph === 'string'
      ? []
      : graph.map((p) => ({ dir: p.dir, ...(p.name ? { name: p.name } : {}), scripts: p.scripts }));
  const extra = new Set(['.', ...gates.map((g) => joinDir('.', g.cwd ?? '.') ?? '.')]);
  for (const dir of extra) {
    if (packages.some((p) => p.dir === dir)) continue;
    const pkg = await manifestAt(cwd, sha, dir);
    if (pkg) packages.push(pkg);
  }
  return { packages, workspace };
}

/** Покрытие gates репозитория на коммите (`scriptTreeAt` + `gateCoverage`). */
export async function gateCoverageAt(
  cwd: string,
  sha: string,
  gates: readonly Gate[],
): Promise<GateCoverage[]> {
  return gateCoverage(gates, await scriptTreeAt(cwd, sha, gates));
}
