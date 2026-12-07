// Строка «gates red at base» (alpha.87): `agent drive` при создании цикла
// пишет её в журнал, первый ход агента получает её в запросе. Запуск не
// отклоняется: красный на базе gate остаётся условием выпуска, агент лишь
// заранее знает, что он был красным до его изменений, и где журнал базы.

import { baseGatesResult } from './base-gates.ts';

/** Красный исход gate: исполнен и не прошёл. */
const RED = new Set(['failed']);

/** `gates red at base: X, Y (<журнал>)` по последнему полному прогону на `sha`; все зелёные или прогона нет — undefined. */
export function redAtBaseLine(stateDir: string, sha: string): string | undefined {
  const result = baseGatesResult(stateDir, sha);
  const red = result?.gates.filter((g) => RED.has(g.status)) ?? [];
  if (!result || !red.length) return undefined;
  return `gates red at base: ${red.map((g) => g.id).join(', ')} (${result.logPath})`;
}

/** Заметка первого хода агента о красных на базе gates. */
export const redAtBasePrompt = (line: string) =>
  `Note: ${line}. These gates already failed on the base commit, before this release started; their logs are in that directory. The release still needs every gate green: fix them as part of the release if they block it.`;
