// Сессия writer тонкого режима (alpha.73): одна на работу. Первая сдача —
// новая сессия в постоянном домашнем каталоге CLI работы; следующие —
// продолжение последней записанной сессии того же runtime, и после разбора
// ведущего — с его текстом (alpha.75, R4). Переполнение
// контекста или потерянная сессия — один новый вызов в той же попытке со
// сводкой сдачи (`fallback`), не больше раза на попытку.
//
// С alpha.79 новая постановка той же работы — продолжение той же сессии с
// разницей постановок (`orderChange`), а не новая сессия. В потоке solo
// сессия — одна на нить репозитория (`thread.ts`): следующая работа нити
// продолжает сессию принятой с полным текстом своей постановки.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  TaskFailure,
  type AttemptState,
  type LeadDiagnosis,
  type WorkOrder,
  type WorkState,
} from '../contracts/index.ts';
import { providerIncomplete } from '../engine/classify.ts';
import type { ThinKit } from './kit.ts';
import { earlierHandovers, type ThinTree } from './thread.ts';

/** Продолжение сессии не началось: у CLI её нет (`diagnostics.sessionLost`). */
export class SessionLost extends TaskFailure {
  constructor(message: string) {
    super('unknown', message);
    this.name = 'SessionLost';
  }
}

/** Постоянный домашний каталог CLI: `<sessions>/<runtime>` дерева сдачи (работы или нити solo), 0700. */
export async function sessionHome(tree: ThinTree, runtime: AttemptState['runtime']) {
  const dir = join(tree.sessions, runtime);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Как начать вызов writer этой сдачи. */
export type SessionPlan = { kind: 'resume'; id: string } | { kind: 'fresh'; reason?: string };

/** Прежние сдачи (работы или нити) и последняя из них с записанной сессией writer. */
function lastSession(kit: ThinKit, attempt: AttemptState, tree?: ThinTree) {
  const earlier = earlierHandovers(kit, attempt, tree);
  const last = earlier.filter((a) => a.writerSession).at(-1);
  return last ? { earlier, since: last.startedAt, last } : undefined;
}

/**
 * Вмешательство ведущего после последней сессии, после которого нужна новая
 * сессия (со сводкой): сброс попыток; сброс с `--start-over` (`reset`) —
 * ещё и работа заново от цели. Разбор ведущего сюда не входит (R4): его
 * продолжает та же сессия (`diagnosisSince`); новая постановка — тоже
 * (alpha.79, `orderChange`).
 */
export function intervention(
  kit: ThinKit,
  attempt: AttemptState,
  work: WorkState,
  tree?: ThinTree,
): { reason: string; reset: boolean } | undefined {
  const s = lastSession(kit, attempt, tree);
  if (!s) return undefined;
  const lead = work.leadRecovery;
  // `retry --start-over` — один раз: сдача, начатая после него, его уже
  // исполнила (даже если умерла до записи сессии). В нити — сдачи этой работы.
  const own = s.earlier.filter((a) => a.workId === work.id);
  const latest = own.at(-1)?.startedAt ?? s.since;
  if (lead?.resets.some((r) => r.startOver && r.at > latest))
    return { reason: 'работа заново от цели (retry --start-over)', reset: true };
  // Обычный сброс сохраняет дерево и ветку: новая сессия со сводкой.
  if (lead?.resets.some((r) => r.at > s.since))
    return { reason: 'сброс попыток: новая сессия над деревом работы', reset: false };
  return undefined;
}

/** Постановка, с которой шёл вызов writer попытки: файл в её артефактах. */
const ORDER_FILE = 'writer-order.json';

/** Записать постановку вызова writer (для разницы постановок следующей сдачи). */
export async function recordOrder(artifacts: string, order: WorkOrder) {
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, ORDER_FILE), JSON.stringify(order));
}

/**
 * Что продолжение сессии должно сказать о постановке (alpha.79):
 * `next` — прошлая сессия делала другую работу нити или принятую редакцию
 * этой (её сдача принята и слита в цель): полный текст новой постановки;
 * `changed` — постановка этой работы изменилась (новая согласованная
 * редакция, например с ответом владельца): разница. `previous` — постановка
 * прошлой сессии, если она записана.
 */
export type OrderChange =
  | { kind: 'next'; previous?: WorkOrder; workId: string; sameWork: boolean }
  | { kind: 'changed'; previous?: WorkOrder };

export async function orderChange(
  kit: ThinKit,
  attempt: AttemptState,
  work: WorkState,
  /** Артефакты этой попытки: артефакты прежних — рядом. */
  artifacts: string,
  tree?: ThinTree,
): Promise<OrderChange | undefined> {
  const s = lastSession(kit, attempt, tree);
  if (!s) return undefined;
  const previous = await readFile(join(dirname(artifacts), s.last.id, ORDER_FILE), 'utf8')
    .then((t) => JSON.parse(t) as WorkOrder)
    .catch(() => undefined);
  const known = previous ? { previous } : {};
  if (s.last.workId !== work.id || s.last.status === 'succeeded')
    return { kind: 'next', ...known, workId: s.last.workId, sameWork: s.last.workId === work.id };
  const spec = s.last.writerSession?.spec;
  if (spec && spec !== work.approvedDigest) return { kind: 'changed', ...known };
  return undefined;
}

/** Разбор ведущего (или дополнение к нему) после последней сессии: его текст — в продолжение (R4). */
export function diagnosisSince(
  kit: ThinKit,
  attempt: AttemptState,
  work: WorkState,
  tree?: ThinTree,
): LeadDiagnosis | undefined {
  const s = lastSession(kit, attempt, tree);
  if (!s) return undefined;
  return work.leadRecovery?.diagnoses
    .filter((d) => d.at > s.since || d.addenda?.some((x) => x.at > s.since))
    .at(-1);
}

/** Последняя записанная сессия работы того же runtime и умеет ли CLI её продолжить. */
export async function planSession(
  kit: ThinKit,
  attempt: AttemptState,
  work: WorkState,
  tree?: ThinTree,
): Promise<SessionPlan> {
  const sessions = earlierHandovers(kit, attempt, tree).filter((a) => a.writerSession);
  const previous = sessions.at(-1)?.writerSession;
  if (!previous) return { kind: 'fresh' };
  // Оборванный провайдером ответ (`max_output_tokens`) второй раз подряд в
  // одной сессии (ревью alpha.78 L7): вырожденный вывод мог остаться в её
  // истории — новая сессия со сводкой, а не третье продолжение.
  const cut = (a: AttemptState | undefined) =>
    a?.status === 'failed' &&
    a.failureKind === 'environment' &&
    a.writerSession?.id === previous.id &&
    providerIncomplete(a.error ?? '');
  if (cut(sessions.at(-1)) && cut(sessions.at(-2)))
    return {
      kind: 'fresh',
      reason: 'ответ провайдера дважды подряд оборван (max_output_tokens) в этой сессии',
    };
  // Принятая сдача вне нити solo убрала дерево и сессии работы (доработка
  // после приёмки): продолжать нечего.
  if (!tree?.thread && sessions.at(-1)?.status === 'succeeded')
    return { kind: 'fresh', reason: 'прошлая сдача принята: дерево и сессии работы убраны' };
  const lead = intervention(kit, attempt, work, tree);
  if (lead) return { kind: 'fresh', reason: lead.reason };
  if (previous.runtime !== attempt.runtime)
    return { kind: 'fresh', reason: `runtime сменился: ${previous.runtime} → ${attempt.runtime}` };
  const caps = await kit
    .adapter(attempt.runtime)
    .capabilities()
    .catch(() => undefined);
  if (!caps?.sessionContinue)
    return { kind: 'fresh', reason: `${attempt.runtime} не умеет продолжить сессию` };
  return { kind: 'resume', id: previous.id };
}

/** Отказ, после которого сдачу продолжает новая сессия: переполнение контекста или потерянная сессия. */
export const lostSession = (error: unknown) =>
  error instanceof SessionLost ||
  (error instanceof TaskFailure && error.kind === 'context-exhausted');
