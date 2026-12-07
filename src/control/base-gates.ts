// Итог gates на базе цикла (alpha.87): последний записанный полный прогон
// `harness gates` этого репозитория на этом SHA — из файлов итога
// `gates-at/<id>/result.json` каталога состояния. Новый прогон не
// начинается: нет записанного — нет итога. Gate базы засчитывается красным,
// только если его определение (digest) то же, что у gate политики сейчас, —
// как у `silentGateOnSha`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gateDigest, type GatePolicy } from '../contracts/policy.ts';
import { junitSummary } from '../verification/gates.ts';
import { GATES_RESULT_FILE } from './gates-check.ts';

/** Gate записанного прогона: ID, исход, журнал и определение (если они есть). */
export interface BaseGate {
  id: string;
  status: string;
  logPath?: string;
  /** Digest определения gate в том прогоне (`gateDigest`). */
  definition?: string;
  /** Имена упавших тестов из выжимки провала (список не обрезан). */
  failedTests?: string[];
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

/** Прогон из файла итога; файл не читается, вне формы или чужой — undefined. */
function readRun(
  stateDir: string,
  id: string,
  sha: string,
  repositoryId: string | undefined,
): RecordedRun | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(stateDir, 'gates-at', id, GATES_RESULT_FILE), 'utf8'),
    ) as {
      at?: unknown;
      data?: {
        id?: unknown;
        repositoryId?: unknown;
        sha?: unknown;
        failFast?: unknown;
        interrupted?: unknown;
        logs?: unknown;
        gates?: unknown;
      };
    };
    const d = raw.data;
    if (
      !d ||
      d.sha !== sha ||
      (repositoryId !== undefined && d.repositoryId !== repositoryId) ||
      typeof raw.at !== 'string' ||
      !Array.isArray(d.gates)
    )
      return undefined;
    const gates: BaseGate[] = [];
    for (const g of d.gates as {
      gate?: unknown;
      status?: unknown;
      log?: unknown;
      definition?: unknown;
      failureSummary?: { tests?: unknown; testsTruncated?: unknown };
    }[]) {
      if (typeof g?.gate !== 'string' || typeof g.status !== 'string') return undefined;
      const tests = g.failureSummary?.tests;
      gates.push({
        id: g.gate,
        status: g.status,
        ...(typeof g.log === 'string' && g.log ? { logPath: g.log } : {}),
        ...(typeof g.definition === 'string' ? { definition: g.definition } : {}),
        ...(Array.isArray(tests) &&
        tests.length &&
        tests.every((t) => typeof t === 'string') &&
        g.failureSummary?.testsTruncated !== true
          ? { failedTests: tests }
          : {}),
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
 * gates — не полный, если есть более широкий). Проход в чистом окружении
 * пишет другой файл итога и сюда не входит. С `repositoryId` — только
 * прогоны этого репозитория (у репозиториев одной истории SHA общий).
 */
export function baseGatesResult(
  stateDir: string,
  sha: string,
  options: { repositoryId?: string } = {},
): BaseGatesResult | null {
  let ids: string[];
  try {
    ids = readdirSync(join(stateDir, 'gates-at'));
  } catch {
    return null;
  }
  const runs = ids
    .map((id) => readRun(stateDir, id, sha, options.repositoryId))
    .filter((r): r is RecordedRun => !!r && !r.interrupted && !r.failFast);
  const names = new Set(runs.flatMap((r) => r.gates.map((g) => g.id)));
  const full = runs
    .filter((r) => [...names].every((n) => r.gates.some((g) => g.id === n)))
    .sort((a, b) => a.at.localeCompare(b.at) || a.runId.localeCompare(b.runId))
    .at(-1);
  return full ? { runId: full.runId, logPath: full.logPath, gates: full.gates } : null;
}

/**
 * Gates, красные на базе: исполнены и упали (`failed`), и определение gate в
 * том прогоне то же, что у gate политики сейчас (`gates`). Gate, которого нет
 * в политике, с другим определением или без записанного определения, — не
 * красный на базе: итог там — о другом gate.
 */
export const redGates = (
  result: BaseGatesResult | null,
  gates: readonly GatePolicy[],
): BaseGate[] =>
  result?.gates.filter((g) => {
    const now = gates.find((x) => x.id === g.id);
    return g.status === 'failed' && !!now && g.definition === gateDigest(now);
  }) ?? [];

/** Провал gate, по которому ищутся упавшие тесты. */
export interface GateFailureCases {
  id: string;
  logPath?: string | undefined;
  failedTests?: readonly string[] | undefined;
}

/**
 * Упавшие тесты провала gate по источникам: отчёт JUnit (`<gate>.xml` рядом с
 * журналом; не обрезан, каждый упавший testcase назван) и выжимка провала
 * (`failureSummary.tests`, не обрезанная). Источник без имён не назван.
 */
export function failingCases(g: GateFailureCases): { junit?: Set<string>; summary?: Set<string> } {
  let junit: Set<string> | undefined;
  if (g.logPath) {
    const report = join(dirname(g.logPath), `${g.id}.xml`);
    try {
      if (existsSync(report)) {
        const s = junitSummary(readFileSync(report, 'utf8'));
        const failed = s.cases.filter((c) => c.status === 'failed').map((c) => c.id);
        if (!s.truncated && failed.length && failed.length === s.failures) junit = new Set(failed);
      }
    } catch {
      // Битый отчёт — не источник.
    }
  }
  return {
    ...(junit ? { junit } : {}),
    ...(g.failedTests?.length ? { summary: new Set(g.failedTests) } : {}),
  };
}

/**
 * Упавшие на голове тесты gate — все среди упавших на базе. Сравнение — по
 * одному источнику: оба отчёта JUnit, иначе обе выжимки провала. Общего
 * источника нет — сравнить нельзя: `false`.
 */
export function sameFailuresAsBase(head: GateFailureCases, base: GateFailureCases): boolean {
  const h = failingCases(head);
  const b = failingCases(base);
  const pair =
    h.junit && b.junit
      ? ([h.junit, b.junit] as const)
      : h.summary && b.summary
        ? ([h.summary, b.summary] as const)
        : undefined;
  return !!pair && [...pair[0]].every((t) => pair[1].has(t));
}
