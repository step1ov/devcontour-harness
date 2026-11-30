// Нить solo тонкого режима (alpha.79, `thinFlow: solo`): одно дерево и одна
// сессия исполнителя на репозиторий за выпуск. Работы репозитория идут в
// нити по очереди: принятая работа дерево и сессии не убирает, следующая
// (обычно работа исправлений по ревью выпуска или доработка) переключает
// дерево на свою ветку от текущей цели и продолжает ту же сессию CLI.
//
// Кто взял нить и с какого момента идёт её отрезок — запись `solo-thread`
// репозитория, которую пишет фаза `running` попытки (одной транзакцией с
// деревом попытки). Работа берёт нить, если нить свободна: владельца нет,
// он — эта же работа, или его работа принята. Иначе (другая работа нити ещё
// открыта или её попытка ещё сворачивается) — своё дерево работы, как в
// потоке works.

import {
  soloFlowOn,
  WORKSPACE_OWNER,
  type AttemptState,
  type ExecutionView,
  type WorkState,
} from '../contracts/index.ts';
import type { ThinKit } from './kit.ts';

/** Дерево сдачи и каталог сессий CLI (без runtime). */
export interface ThinTree {
  /** Каталог дерева, как его пишет попытка (`kit.checkout`, не настоящий путь). */
  dir: string;
  sessions: string;
  /** Нить solo репозитория: дерево и сессии общие у его работ выпуска. */
  thread: boolean;
}

/** Имя нити в каталогах checkout: точки в ID работ нет — имена не совпадут. */
export const threadName = (repositoryId: string) => `solo.${repositoryId}`;

/** Дерево и сессии нити solo репозитория. */
export const threadTree = (kit: Pick<ThinKit, 'checkout'>, repositoryId: string): ThinTree => ({
  dir: kit.checkout(repositoryId, 'worktrees', threadName(repositoryId)),
  sessions: kit.checkout(repositoryId, 'sessions', threadName(repositoryId)),
  thread: true,
});

/** Своё дерево работы (поток works и занятая нить). */
export const workTree = (
  kit: Pick<ThinKit, 'checkout'>,
  repositoryId: string,
  workId: string,
): ThinTree => ({
  dir: kit.checkout(repositoryId, 'worktrees', `work-${workId}`),
  sessions: kit.checkout(repositoryId, 'sessions', workId),
  thread: false,
});

/**
 * Запись нити репозитория (`solo-thread`): кто взял нить последним и с
 * какого момента идёт её отрезок. Запись прежнего выпуска (до итога
 * `release done`) — уже не нить этого выпуска.
 */
export function threadRecord(view: ExecutionView, repositoryId: string) {
  const record = view.local('solo-thread', WORKSPACE_OWNER, repositoryId);
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  return record && !(done && record.at < done) ? record : undefined;
}

/**
 * Попытки нынешнего отрезка нити: репозиторий, дерево нити, начаты не
 * раньше начала отрезка (`since`). Порядок — выдачи, а последней всегда
 * стоит попытка, взявшая нить последней (её записывает фаза `running` под
 * замком выбора дерева): владелец — по взятию нити, а не по началу попытки.
 */
export function threadAttempts(
  view: ExecutionView,
  repositoryId: string,
  dir: string,
): AttemptState[] {
  const record = threadRecord(view, repositoryId);
  if (!record) return [];
  const all = view
    .attempts()
    .filter(
      (a) => a.repositoryId === repositoryId && a.worktree === dir && a.startedAt >= record.since,
    )
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  const taker = all.findIndex((a) => a.id === record.attemptId);
  return taker < 0 ? all : [...all.slice(0, taker), ...all.slice(taker + 1), all[taker]!];
}

/**
 * Живая ли нить: её взяли в этом выпуске, и работа, взявшая её последней,
 * не отменена. Принятая работа нить держит — следующая работа репозитория
 * её продолжит; итог выпуска (`release done`) нить закрывает.
 */
export function threadLive(view: ExecutionView, repositoryId: string): boolean {
  const record = threadRecord(view, repositoryId);
  return !!record && view.work(record.workId)?.status !== 'cancelled';
}

/**
 * Дерево сдачи. Вне потока solo — своё дерево работы. В solo — нить, если
 * она свободна; `reset` — прежние остатки нити (прежний выпуск, отменённый
 * владелец) убрать до сдачи. Работа, начатая в своём дереве, в нём и
 * остаётся. Нить занята, пока любая попытка другой работы в ней активна
 * или её задание ещё идёт в этом процессе (`activeJob`: отменённая попытка
 * сворачивается, её writer ещё может писать в дерево) — тогда своё дерево,
 * а не сброс нити под живым writer. Задание принятой попытки, которое лишь
 * дописывает итог, нить не держит.
 */
export function chooseTree(
  kit: Pick<ThinKit, 'checkout' | 'policy' | 'engine' | 'activeJob'>,
  attempt: AttemptState,
  work: WorkState,
): { tree: ThinTree; reset: boolean } {
  const repositoryId = work.order.repositoryId;
  const own = workTree(kit, repositoryId, work.id);
  if (!soloFlowOn(kit.policy)) return { tree: own, reset: false };
  const thread = threadTree(kit, repositoryId);
  return kit.engine.read((v) => {
    const mine = v
      .attempts(work.id)
      .filter((a) => a.id !== attempt.id && a.worktree)
      .at(-1);
    if (mine && mine.worktree !== thread.dir) return { tree: own, reset: false };
    const busy = v.attempts().some(
      (a) =>
        a.id !== attempt.id &&
        a.workId !== work.id &&
        a.repositoryId === repositoryId &&
        a.worktree === thread.dir &&
        // Принятая попытка, чьё задание лишь дописывает итог, нить не держит
        // (N2): её writer закончил, дерево уже не меняется.
        (a.status === 'active' || (a.status !== 'succeeded' && kit.activeJob(a.id))),
    );
    if (busy) return { tree: own, reset: false };
    const record = threadRecord(v, repositoryId);
    if (!record) return { tree: thread, reset: true };
    if (record.workId === work.id) return { tree: thread, reset: false };
    const status = v.work(record.workId)?.status;
    if (status === 'cancelled') return { tree: thread, reset: true };
    if (status === 'done') return { tree: thread, reset: false };
    return { tree: own, reset: false };
  });
}

/**
 * Прежние сдачи, чью сессию может продолжить эта: в нити — попытки нити (и
 * других работ), иначе — попытки работы.
 */
export function earlierHandovers(
  kit: Pick<ThinKit, 'engine' | 'history'>,
  attempt: AttemptState,
  tree?: ThinTree,
): AttemptState[] {
  const earlier = tree?.thread
    ? kit.engine.read((v) => threadAttempts(v, attempt.repositoryId, tree.dir))
    : kit.history(attempt);
  return earlier.filter((a) => a.id !== attempt.id);
}

/**
 * Выбор дерева и его запись попыткой — по одной на нить в процессе
 * controller. Замок — в памяти процесса: одну очередь состояния ведёт один
 * controller (аренда), поэтому второго процесса, выбирающего ту же нить,
 * нет; `run --once` под драйвером ведущего отклоняется (alpha.78).
 */
const locks = new Map<string, Promise<unknown>>();
export async function withTreeLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prior = locks.get(dir) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(dir, tail);
  try {
    return await run;
  } finally {
    if (locks.get(dir) === tail) locks.delete(dir);
  }
}
