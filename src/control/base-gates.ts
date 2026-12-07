// Итог gates на базе выпуска (alpha.87): самый поздний записанный полный
// прогон `harness gates` на заданном SHA, прочитанный из файлов итога
// `gates-at/<id>/result.json` каталога состояния. Общий читатель: `agent
// drive` называет красные на базе gates при создании цикла и в первом ходе,
// ревью выпуска помечает их «красный на базе» с журналом базы.
//
// Полный прогон — не прерванный, без `--fail-fast` и с наибольшим набором
// gates среди прогонов этого SHA (прогон одного gate `--gate x` полным не
// считается). Проход в чистом окружении пишет `clean-env.json` и сюда не
// попадает. Нет прогона или файлы не читаются — `null`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Исход одного gate прогона на базе. */
export interface BaseGate {
  id: string;
  status: string;
  /** Журнал gate, если он исполнялся. */
  logPath?: string;
}

/** Самый поздний полный прогон gates на SHA. */
export interface BaseGatesResult {
  runId: string;
  /** Каталог журналов прогона (`gates-at/<id>`). */
  logPath: string;
  gates: BaseGate[];
}

interface StoredRun {
  at: string;
  data: {
    id: string;
    sha: string;
    failFast?: boolean;
    interrupted?: string;
    logs: string;
    gates: { gate: string; status: string; log?: string }[];
  };
}

function readRun(file: string): StoredRun | undefined {
  try {
    const run = JSON.parse(readFileSync(file, 'utf8')) as StoredRun;
    const d = run?.data;
    if (
      typeof run.at !== 'string' ||
      typeof d?.id !== 'string' ||
      typeof d.sha !== 'string' ||
      typeof d.logs !== 'string' ||
      !Array.isArray(d.gates)
    )
      return undefined;
    return run;
  } catch {
    return undefined;
  }
}

/** Самый поздний записанный полный прогон gates, чей head — `sha`; нет — `null`. */
export function baseGatesResult(stateDir: string, sha: string): BaseGatesResult | null {
  const root = join(stateDir, 'gates-at');
  if (!sha || !existsSync(root)) return null;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return null;
  }
  const runs = names
    .filter((n) => n.startsWith('GA-'))
    .flatMap((n) => {
      const run = readRun(join(root, n, 'result.json'));
      return run && run.data.sha === sha && !run.data.interrupted && !run.data.failFast
        ? [run]
        : [];
    });
  if (!runs.length) return null;
  const widest = Math.max(...runs.map((r) => r.data.gates.length));
  const run = runs
    .filter((r) => r.data.gates.length === widest)
    .sort((a, b) => a.at.localeCompare(b.at))
    .at(-1)!;
  return {
    runId: run.data.id,
    logPath: run.data.logs,
    gates: run.data.gates.map((g) => ({
      id: g.gate,
      status: g.status,
      ...(typeof g.log === 'string' ? { logPath: g.log } : {}),
    })),
  };
}
