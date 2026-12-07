// Исполнитель остановился из-за окружения, а не из-за работы.
//
// Исполнитель, которому правила проекта велят пройти шаг, закрытый его
// песочницей (генератор из реестра без сети, локальный сервер без права
// listen, браузерный инструмент, источник задачи вне контекста), отвечает
// `completed=false` и называет причину в итоге. Повтор той же попытки в той же
// песочнице упрётся в тот же шаг: это ход ведущего (поправить политику,
// контекст или вынести шаг в проверки harness), а не автоматический повтор.
//
// Признак — итог исполнителя: структурированного поля для такой остановки в
// ответе нет (правильный путь — вопрос с impact technical, его называет
// запрос). Итог часто говорит о продукте теми же словами («экран „нет сети“»,
// «обработка EACCES», «работа без интернета»), поэтому одного слова мало.
// Фраза засчитывается, только когда в одной фразе итога (между . ; ! ? и
// переводом строки) есть все три части:
// - техническое: код ОС или сети (EPERM, ENOTFOUND…), сеть, реестр, порт,
//   сервер, браузер, генератор, трекер, домашний каталог;
// - отказ: «не удалось», «cannot», «blocked», «запрещает», «недоступен»…;
// - среда: песочница, окружение, изоляция или сам код ОС.
// Текст в кавычках ('…', "…", «…») не учитывается: так пишут тексты и
// сообщения продукта. Несколько явных формулировок засчитываются сами
// («нет доступа к сети», «network is blocked», коды отказа песочницы).
// Обычная незавершённость («не успел», «тесты ещё не написаны») сюда не
// попадает и продолжается черновиком, как раньше.

import { rmdirSync } from 'node:fs';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SRT_SHORT_BASE, srtSocketsFit } from '../environment/isolation.ts';

/** Коды и сообщения ОС и сети: и техническое, и среда. */
const osCode =
  /\b(?:EPERM|EACCES|EROFS|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)\b|operation not permitted|permission denied|read-only file system|getaddrinfo|could not resolve host/gi;
/** Признаки, достаточные сами по себе: их печатает только отказ песочницы или реестра. */
const decisive =
  /\bbootstrap_check_in\b|\bsandbox_apply\b|\bERR_PNPM_META_FETCH_FAIL\b|\bno (?:network|internet) access\b|\bnetwork (?:access )?is (?:disabled|blocked|unavailable|off)\b|нет доступа к (?:сети|интернет)|сеть недоступна/i;
const technical =
  /\b(?:network|internet|registry|dns|listen|bind|port|localhost|127\.0\.0\.1|browser|chrom(?:e|ium)|server|generator|tracker|home director(?:y|ies))\b|~\/|сет[ьиеюя]|сетев|интернет|реестр|порт|сервер|браузер|генератор|трекер|домашн/i;
const refusal =
  /\b(?:cannot|can't|could not|couldn't|unable|fails?|failed|blocked|blocks|denied|denies|not allowed|refused|forbid(?:s|den)?|prevents?|prevented)\b|\berror:|не смог|не удалось|не могу|невозможно|нельзя|отказ|заблокир|запрещ|не да[её]т|не позволя|недоступ|закрыт/i;
const environment =
  /\bsandbox(?:ed|ing)?\b|\benvironment\b|\bisolation\b|песочниц|окружени|изоляци|(?:^|[^а-яё])сред[аеуы](?![а-яё])/i;
/** Текст в кавычках — слова продукта, не отчёт о среде. */
const quoted = /'[^'\n]*'|"[^"\n]*"|«[^»\n]*»/g;

/**
 * Итог исполнителя называет причиной остановки окружение. Возвращает
 * совпавшую фразу (для диагностики) или `undefined`.
 */
export function environmentBlockOf(summary: string): string | undefined {
  const clauses = summary
    .slice(0, 4000)
    .replace(quoted, ' ')
    .split(/[.;!?](?:\s|$)|\n/);
  for (const raw of clauses) {
    const clause = raw.trim();
    if (!clause) continue;
    if (decisive.test(clause)) return clause.slice(0, 300);
    // Код ОС — и техническое, и среда, но не отказ: «permission denied» в
    // описании обработки ошибки ещё не говорит, что шаг не выполнен.
    const code = new RegExp(osCode.source, 'i').test(clause);
    if (
      (code || technical.test(clause)) &&
      refusal.test(clause.replace(osCode, ' ')) &&
      (code || environment.test(clause))
    )
      return clause.slice(0, 300);
  }
  return undefined;
}

/** Общий родитель временных каталогов исполнителей этого процесса. */
let scratchParent: Promise<string> | undefined;
/** Вызовы, чей каталог ещё не убран (`releaseWriterScratch`): пока они есть, родитель остаётся. */
let scratchActive = 0;
/** Уже убранные вызовы: повтор `releaseWriterScratch` ничего не делает. */
const released = new WeakSet<WriterScratch>();

/** Временный каталог вызова исполнителя (`writerScratch`). */
export interface WriterScratch {
  dir: string;
  parent: string;
}

/**
 * Временный каталог исполнителя: свой на каждый вызов, вне каталога
 * состояния (иначе граница codex перестала бы закрывать каталог артефактов
 * целиком) и короткий — песочница Claude Code кладёт сокеты sandbox-runtime в
 * TMPDIR процесса, а длинный путь не помещается в предел unix-сокета.
 *
 * Каталоги вызовов лежат в общем родителе процесса (`dc-srt-<pid>-…` в TMPDIR
 * процесса, если путь укладывается, иначе в `/tmp`; так же его убирает уборка
 * брошенных каталогов srt). Родитель (`parent`) вызывающий закрывает
 * исполнителю на чтение, собственный каталог открыт более конкретным
 * разрешением: соседние исполнители временных файлов друг друга не видят
 * (у codex — те, что есть при построении профиля, как у каталога состояния).
 *
 * Окружение вызова получает `TMPDIR`, `TMP`, `TEMP` и `TMPPREFIX` (zsh кладёт
 * here-document не в TMPDIR, а по TMPPREFIX, по умолчанию `/tmp/zsh`,
 * закрытому исполнителю). TMPDIR, заданный политикой, заменяется. Каталог
 * вызова вызывающий убирает после вызова (`releaseWriterScratch`).
 */
export async function writerScratch(env: NodeJS.ProcessEnv): Promise<WriterScratch> {
  // Счёт — до первого await: уборка родителя (синхронная, при нуле) не
  // убирает его из-под вызова, который ещё создаёт свой каталог.
  scratchActive++;
  let parent: string | undefined;
  try {
    scratchParent ??= newScratchParent();
    let current = scratchParent;
    try {
      parent = await current;
      // Родителя убрали снаружи (или на его месте не наш каталог): тот же
      // предсказуемый путь не создаётся заново — новый mkdtemp.
      if (!(await ownDirectory(parent))) {
        if (scratchParent === current) scratchParent = newScratchParent();
        current = scratchParent!;
        parent = await current;
      }
    } catch (error) {
      // Сбросить только тот родитель, что подвёл: другой вызов мог уже
      // заменить его исправным.
      if (scratchParent === current) scratchParent = undefined;
      parent = undefined;
      throw error;
    }
    const dir = await mkdtemp(join(parent, 'w-'));
    env.TMPDIR = dir;
    env.TMP = dir;
    env.TEMP = dir;
    env.TMPPREFIX = join(dir, 'zsh');
    return { dir, parent };
  } catch (error) {
    scratchActive = Math.max(0, scratchActive - 1);
    // Каталог вызова не создан: пустой родитель без других вызовов убирается сразу.
    if (parent) dropIdleParent(parent);
    throw error;
  }
}

/** Новый общий родитель процесса: `dc-srt-<pid>-…` в TMPDIR, если путь укладывается, иначе в `/tmp`. */
function newScratchParent(): Promise<string> {
  return (async () => {
    const name = `dc-srt-${process.pid}-`;
    const base =
      [tmpdir(), SRT_SHORT_BASE].find((b) => srtSocketsFit(join(b, name + 'XXXXXX/w-XXXXXX'))) ??
      SRT_SHORT_BASE;
    return realpath(await mkdtemp(join(base, name)));
  })();
}

/** Каталог есть, это каталог (не ссылка) и он принадлежит этому пользователю. */
async function ownDirectory(path: string): Promise<boolean> {
  const st = await lstat(path).catch(() => undefined);
  if (!st?.isDirectory()) return false;
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

/**
 * Убрать пустой родитель `parent` этого процесса, если других вызовов нет.
 * Синхронно от проверки до `rmdir`.
 */
function dropIdleParent(parent: string): void {
  if (scratchActive) return;
  try {
    // Промис родителя остаётся: следующий вызов не найдёт каталог и создаст новый.
    rmdirSync(parent);
  } catch {
    // Не пуст (чужой файл, каталог соседнего вызова) или уже убран — остаётся как есть.
  }
}

/**
 * Убрать каталог вызова (alpha.87, B3): сам каталог вызова — целиком, а
 * общий родитель `dc-srt-<pid>-…` этого процесса — когда других вызовов нет
 * и только если он пуст (`rmdir`: непустой каталог остаётся). Убирается
 * лишь тот путь, который создал этот процесс; следующий вызов создаёт
 * родителя заново. Повторная уборка того же вызова ничего не делает. Ошибки
 * уборки не мешают вызывающему.
 */
export async function releaseWriterScratch(temp: WriterScratch): Promise<void> {
  // Повторная уборка того же вызова не уменьшает счёт ещё раз.
  if (released.has(temp)) return;
  released.add(temp);
  await rm(temp.dir, { recursive: true, force: true }).catch(() => undefined);
  scratchActive = Math.max(0, scratchActive - 1);
  if (scratchActive || !scratchParent) return;
  const current = scratchParent;
  // Родитель этого процесса — тот, что вернул его промис; чужой путь не трогается.
  const own = await current.catch(() => undefined);
  if (scratchActive || scratchParent !== current || own !== temp.parent) return;
  try {
    rmdirSync(own);
    scratchParent = undefined;
  } catch {
    // Не пуст (чужой файл, каталог соседнего вызова) или уже убран — остаётся как есть.
  }
}
