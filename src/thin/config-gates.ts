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

import type { GatePolicy } from '../contracts/index.ts';
import { git } from '../environment/process.ts';
import { gateConfigPaths } from '../planning/check.ts';
import { explicitPrerequisites, orderedScope } from '../verification/gate-scope.ts';

/** Gate вне поручения, исполненный на сдаче, и почему. */
export interface ConfigGate {
  gate: string;
  /** Изменённые файлы определения; у предпосылки — пусто. */
  paths: string[];
  /** Предпосылка (`dependsOn`) gate с изменённой конфигурацией. */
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

/**
 * Script менеджера пакетов, которым gate зовёт раннер (`npm run test:e2e`,
 * `pnpm e2e`, `yarn run e2e`, `npm test`), и каталог его `package.json`
 * (`--prefix`/`-C`/`--dir`/`--cwd`). Иначе undefined.
 */
export function packageScript(
  gate: Pick<GatePolicy, 'command' | 'cwd'>,
): { dir: string | undefined; script: string } | undefined {
  const argv = gate.command;
  const i = argv.findIndex((a) => MANAGERS.has(a.split('/').at(-1)!));
  if (i < 0) return undefined;
  const manager = argv[i]!.split('/').at(-1)!;
  let dir = gate.cwd;
  const rest: string[] = [];
  for (let k = i + 1; k < argv.length; k++) {
    const a = argv[k]!;
    if (a === '--') break;
    const flag = /^(--prefix|-C|--dir|--cwd)(?:=(.*))?$/.exec(a);
    if (flag) {
      const value = flag[2] ?? argv[++k];
      if (!value || value.startsWith('/')) return undefined;
      dir = under(dir, value);
      continue;
    }
    if (a.startsWith('-')) continue;
    rest.push(a);
    if (rest.length === 2) break;
  }
  const [first, second] = rest;
  if (!first) return undefined;
  if (first === 'run' || first === 'run-script')
    return second ? { dir, script: second } : undefined;
  if (first === 'test' || first === 't') return { dir, script: 'test' };
  // `pnpm e2e`, `yarn e2e`, `bun e2e` — script без `run`; у npm так нельзя.
  if (manager !== 'npm' && !['install', 'add', 'exec', 'dlx', 'x'].includes(first))
    return { dir, script: first };
  return undefined;
}

/** Команда script как argv (грубо: пробелы, кавычки и разделители оболочки). */
const scriptArgv = (text: string) =>
  text
    .split(/\s+|&&|\|\||;/)
    .map((t) => t.replace(/^['"]|['"]$/g, ''))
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

/**
 * Gates репозитория вне `scope` (gates поручения), чьё определение задевает
 * правка `changed` (пути от корня, база..кандидат), с их предпосылками вне
 * `scope` — в порядке профиля. `cwd` — дерево с объектами `from` и `to`
 * (чтение `package.json` для script).
 */
export async function configChangedGates(
  gates: readonly GatePolicy[],
  scope: readonly string[],
  changed: readonly string[],
  git_: { cwd: string; from: string; to: string },
): Promise<ConfigGate[]> {
  const touched = new Set(changed);
  const hit = new Map<string, string[]>();
  for (const gate of gates) {
    if (scope.includes(gate.id)) continue;
    const paths = new Set(gateConfigPaths(gate).filter((p) => touched.has(p)));
    const script = packageScript(gate);
    if (script) {
      const manifest = under(script.dir, 'package.json') ?? 'package.json';
      const now = await scriptAt(git_.cwd, git_.to, manifest, script.script);
      if (
        touched.has(manifest) &&
        now !== (await scriptAt(git_.cwd, git_.from, manifest, script.script))
      )
        paths.add(manifest);
      // Раннер из текста script: его конфигурация — в каталоге `package.json`.
      if (now)
        for (const p of gateConfigPaths({
          command: scriptArgv(now),
          ...(script.dir ? { cwd: script.dir } : {}),
        }))
          if (touched.has(p)) paths.add(p);
    }
    if (paths.size) hit.set(gate.id, [...paths].sort());
  }
  if (!hit.size) return [];
  const out = new Map<string, ConfigGate>();
  for (const [id, paths] of hit) {
    for (const dep of explicitPrerequisites([...gates], id))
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
