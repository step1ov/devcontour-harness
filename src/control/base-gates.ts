// Итог gates на базе цикла (alpha.87): последний записанный полный прогон
// `harness gates` на этом SHA — из файлов итога `gates-at/<id>/result.json`
// каталога состояния. Новый прогон не начинается: нет записанного — нет итога.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GATES_RESULT_FILE } from './gates-check.ts';

/** Gate записанного прогона: ID, исход и журнал (если он есть). */
export interface BaseGate {
  id: string;
  status: string;
  logPath?: string;
}

/** Итог прогона gates на базе: ID прогона, его каталог журналов и gates. */
export interface BaseGatesResult {
  runId: string;
  logPath: string;
  gates: BaseGate[];
}

interface RecordedRun extends BaseGatesResult {
  at: string;
  failFast: boolean;
  interrupted: boolean;
}

/** Прогон из файла итога; файл не читается или вне формы — undefined. */
function readRun(stateDir: string, id: string, sha: string): RecordedRun | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(stateDir, 'gates-at', id, GATES_RESULT_FILE), 'utf8'),
    ) as {
      at?: unknown;
      data?: {
        id?: unknown;
        sha?: unknown;
        failFast?: unknown;
        interrupted?: unknown;
        logs?: unknown;
        gates?: unknown;
      };
    };
    const d = raw.data;
    if (!d || d.sha !== sha || typeof raw.at !== 'string' || !Array.isArray(d.gates))
      return undefined;
    const gates: BaseGate[] = [];
    for (const g of d.gates as { gate?: unknown; status?: unknown; log?: unknown }[]) {
      if (typeof g?.gate !== 'string' || typeof g.status !== 'string') return undefined;
      gates.push({
        id: g.gate,
        status: g.status,
        ...(typeof g.log === 'string' && g.log ? { logPath: g.log } : {}),
      });
    }
    return {
      runId: typeof d.id === 'string' ? d.id : id,
      logPath: typeof d.logs === 'string' ? d.logs : join(stateDir, 'gates-at', id),
      gates,
      at: raw.at,
      failFast: d.failFast === true,
      interrupted: d.interrupted !== undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Последний записанный полный прогон gates на `sha` в каталоге состояния, или
 * `null`. Полный — не прерван, без `--fail-fast` и называет каждый gate,
 * который называл любой годный прогон на этом SHA (прогон по выбранным
 * gates — не полный). Проход в чистом окружении пишет другой файл итога и
 * сюда не входит. С `gates` (ID gates репозитория) полный — тот, что
 * называет каждый из них.
 */
export function baseGatesResult(
  stateDir: string,
  sha: string,
  options: { gates?: readonly string[] } = {},
): BaseGatesResult | null {
  let ids: string[];
  try {
    ids = readdirSync(join(stateDir, 'gates-at'));
  } catch {
    return null;
  }
  const runs = ids
    .map((id) => readRun(stateDir, id, sha))
    .filter((r): r is RecordedRun => !!r && !r.interrupted && !r.failFast);
  const names = new Set(options.gates ?? runs.flatMap((r) => r.gates.map((g) => g.id)));
  const full = runs
    .filter((r) => [...names].every((n) => r.gates.some((g) => g.id === n)))
    .sort((a, b) => a.at.localeCompare(b.at) || a.runId.localeCompare(b.runId))
    .at(-1);
  return full ? { runId: full.runId, logPath: full.logPath, gates: full.gates } : null;
}

/** Gates, красные на базе: исполнены и упали (`failed`). */
export const redGates = (result: BaseGatesResult | null): BaseGate[] =>
  result?.gates.filter((g) => g.status === 'failed') ?? [];
