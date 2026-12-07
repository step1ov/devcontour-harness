// Одна причина — одна находка (0.1.0-alpha.86, только поток agent — договор
// выпуска из файлов; pair и ведущий считают как в alpha.85): одно решение
// исправления (новая настройка) расходилось по независимым проверкам —
// рамки, класс дефекта, новая настройка, сверка настроек, два gates — и
// раунд считал семь новых находок против одной закрытой. Перед подсчётом
// и отправкой новые блокирующие находки раунда, которые называют одну и ту
// же настройку, введённую выпуском, сводятся в одну (поле `rootCause`
// записи: ID находок не меняются).
//
// Консервативно (ложное слияние хуже пропуска, оно прячет новые дефекты от
// остановки «новых больше, чем закрытых»):
// - имя — настройка, как её видит сверка настроек: переменная, которую
//   выпуск добавил в пример окружения или compose (`releaseSettingKeys`),
//   не переменная оболочки или хоста; прочие `UPPER_SNAKE` (константы,
//   значения перечислений, коды ошибок) не группируются;
// - введена выпуском: есть в добавленных строках diff выпуска и нет целым
//   словом нигде в дереве merge-base; отказ git — слияния нет;
// - сводятся только находки, новые в этом раунде: новая находка не
//   прячется в прежней группе и считается новой; оставшаяся открытой
//   находка прежней группы хранит свой `rootCause`;
// - находка называет имя в тексте, правиле или пути (провал gate — когда
//   вывод gate его называет);
// - группа — от двух находок; находка, назвавшая несколько таких имён, —
//   в группе с наибольшим числом находок (при равенстве — по алфавиту).

import { hostKey } from './setting-check.ts';
import { rawGit } from './review-code.ts';
import { GATE_ENV_NAMES_TEXT } from './release-gates.ts';

/** Имя настройки в стиле `UPPER_SNAKE` целым словом. */
const IDENTIFIER = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![A-Za-z0-9_])/g;

export interface RootCauseFinding {
  id: string;
  message: string;
  rule?: string | null | undefined;
  path?: string | null | undefined;
}

/**
 * Фраза с именами переменных окружения прогона gates (alpha.87): где
 * смотреть, не причина провала. Её имена есть в каждой находке gate того
 * прогона, и две несвязанные находки сводились бы в одну.
 */
const GATE_ENV_NAMES = new RegExp(
  GATE_ENV_NAMES_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^.]*\\.?',
  'g',
);

/** Имена настроек, которые называет находка (текст без фразы окружения, правило, путь). */
export const findingIdentifiers = (f: RootCauseFinding): Set<string> =>
  new Set(
    [f.message.replace(GATE_ENV_NAMES, ' '), f.rule ?? '', f.path ?? '']
      .flatMap((t) => t.match(IDENTIFIER) ?? [])
      .filter((k) => !hostKey(k)),
  );

/**
 * Группы одной причины: ID находки → общий идентификатор. `introduced` —
 * идентификаторы, введённые выпуском. Находки вне групп в ответе нет.
 */
export function rootCauseGroups(
  findings: readonly RootCauseFinding[],
  introduced: ReadonlySet<string>,
): Map<string, string> {
  const named = new Map(
    findings.map((f) => [f.id, [...findingIdentifiers(f)].filter((k) => introduced.has(k))]),
  );
  const count = new Map<string, number>();
  for (const keys of named.values()) for (const k of keys) count.set(k, (count.get(k) ?? 0) + 1);
  const chosen = new Map<string, string>();
  for (const [id, keys] of named) {
    const best = keys
      .filter((k) => (count.get(k) ?? 0) >= 2)
      .sort((a, b) => count.get(b)! - count.get(a)! || a.localeCompare(b))[0];
    if (best) chosen.set(id, best);
  }
  // Выбор по наибольшей группе мог оставить в другой группе одну находку.
  const size = new Map<string, number>();
  for (const k of chosen.values()) size.set(k, (size.get(k) ?? 0) + 1);
  for (const [id, k] of chosen) if (size.get(k)! < 2) chosen.delete(id);
  return chosen;
}

/**
 * Идентификаторы-кандидаты (`candidates`), введённые выпуском: в добавленных
 * строках (`added`) и без вхождения целым словом в дереве `mergeBase`.
 * Отказ git — пустой набор: слияния нет.
 */
export async function introducedIdentifiers(
  repo: string,
  mergeBase: string,
  candidates: Iterable<string>,
  added: ReadonlySet<string>,
): Promise<Set<string>> {
  const keys = [...new Set(candidates)].filter((k) => added.has(k)).sort();
  if (!keys.length) return new Set();
  let text: string;
  try {
    text = (
      await rawGit(repo, [
        '-c',
        'grep.lineNumber=false',
        '-c',
        'grep.column=false',
        '-c',
        'color.grep=never',
        'grep',
        '--no-line-number',
        '--no-column',
        '--no-color',
        '-h',
        '-I',
        '-o',
        '-w',
        '-F',
        ...keys.flatMap((k) => ['-e', k]),
        mergeBase,
        '--',
        '.',
      ])
    ).toString('utf8');
  } catch (error) {
    // Код 1 — совпадений нет: все кандидаты введены выпуском.
    if ((error as { code?: unknown }).code === 1) return new Set(keys);
    return new Set();
  }
  const before = new Set(
    text
      .split('\n')
      .map((l) => l.slice(l.lastIndexOf(':') + 1).trim())
      .filter(Boolean),
  );
  return new Set(keys.filter((k) => !before.has(k)));
}

/** Блокирующие находки, сведённые по причине: одна запись на группу, порядок первых. */
export function groupedBlocking<T extends { id: string; rootCause?: string | undefined }>(
  findings: readonly T[],
): { rootCause?: string; members: T[] }[] {
  const out: { rootCause?: string; members: T[] }[] = [];
  const byCause = new Map<string, { rootCause?: string; members: T[] }>();
  for (const f of findings) {
    const group = f.rootCause ? byCause.get(f.rootCause) : undefined;
    if (group) {
      group.members.push(f);
      continue;
    }
    const fresh = { ...(f.rootCause ? { rootCause: f.rootCause } : {}), members: [f] };
    if (f.rootCause) byCause.set(f.rootCause, fresh);
    out.push(fresh);
  }
  return out;
}
