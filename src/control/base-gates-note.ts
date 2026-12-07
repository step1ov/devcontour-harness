// Красные gates на базе цикла (alpha.87): `agent drive` при создании цикла
// пишет строку в журнал (по-русски, как прочие строки драйвера), первый ход
// агента получает заметку в запросе (по-английски, как весь запрос агента).
// Запуск не отклоняется: красный на базе gate остаётся условием выпуска,
// агент лишь заранее знает, что он был красным до его изменений, и где
// журнал базы.

import { baseGatesResult } from './base-gates.ts';

/** Красные gates последнего полного прогона на базе и его каталог журналов. */
export interface RedAtBase {
  gates: string[];
  log: string;
}

/** Красный исход gate: исполнен и не прошёл. */
const RED = new Set(['failed']);

/** Красные gates последнего полного прогона на `sha`; все зелёные или прогона нет — undefined. */
export function redAtBase(stateDir: string, sha: string): RedAtBase | undefined {
  const result = baseGatesResult(stateDir, sha);
  const red = result?.gates.filter((g) => RED.has(g.status)) ?? [];
  if (!result || !red.length) return undefined;
  return { gates: red.map((g) => g.id), log: result.logPath };
}

/** Строка журнала `agent drive`: `gates красные на базе: X, Y (<журнал>)`. */
export const redAtBaseLine = (red: RedAtBase) =>
  `gates красные на базе: ${red.gates.join(', ')} (${red.log})`;

/** Заметка первого хода агента о красных на базе gates (запрос агента — по-английски). */
export const redAtBasePrompt = (red: RedAtBase) =>
  `Note: gates red at base: ${red.gates.join(', ')} (${red.log}). These gates already failed on the base commit, before this release started; their logs are in that directory. The release still needs every gate green: fix them as part of the release if they block it.`;
