// Нить solo тонкого режима (alpha.79, `thinFlow: solo`): одно дерево и одна
// сессия исполнителя на репозиторий за выпуск. Работы репозитория идут в
// нити по очереди: принятая работа дерево и сессии не убирает, следующая
// (обычно работа исправлений по ревью выпуска или доработка) переключает
// дерево на свою ветку от текущей цели и продолжает ту же сессию CLI.
//
// Нить выводится из записанных попыток, отдельного состояния у неё нет:
// попытки репозитория с деревом нити после итога прежнего выпуска
// (`release done`), начиная с первой после отменённой работы-владельца.
// Работа берёт нить, если нить свободна: владельца нет, он — эта же работа,
// или его работа принята. Иначе (другая работа нити ещё открыта) — своё
// дерево работы, как в потоке works.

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
 * Попытки нити в порядке выдачи: репозиторий, дерево нити, после итога
 * прежнего выпуска; после отменённой работы-владельца нить начата заново.
 */
export function threadAttempts(
  view: ExecutionView,
  repositoryId: string,
  dir: string,
): AttemptState[] {
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  const all = view
    .attempts()
    .filter(
      (a) => a.repositoryId === repositoryId && a.worktree === dir && (!done || a.startedAt > done),
    )
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  let from = 0;
  for (let i = 1; i < all.length; i++)
    if (
      all[i]!.workId !== all[i - 1]!.workId &&
      view.work(all[i - 1]!.workId)?.status === 'cancelled'
    )
      from = i;
  return all.slice(from);
}

/**
 * Живая ли нить: у неё есть владелец (последняя попытка нити), и его работа
 * не отменена. Принятая работа нить держит — следующая работа репозитория
 * её продолжит; итог выпуска (`release done`) нить закрывает.
 */
export function threadLive(view: ExecutionView, repositoryId: string, dir: string): boolean {
  const owner = threadAttempts(view, repositoryId, dir).at(-1);
  return !!owner && view.work(owner.workId)?.status !== 'cancelled';
}

/**
 * Дерево сдачи. Вне потока solo — своё дерево работы. В solo — нить, если
 * она свободна; `reset` — прежние остатки нити (прежний выпуск, отменённый
 * владелец) убрать до сдачи. Работа, начатая в своём дереве, в нём и
 * остаётся.
 */
export function chooseTree(
  kit: Pick<ThinKit, 'checkout' | 'policy' | 'engine'>,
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
    const owner = threadAttempts(v, repositoryId, thread.dir)
      .filter((a) => a.id !== attempt.id)
      .at(-1);
    if (!owner) return { tree: thread, reset: true };
    if (owner.workId === work.id) return { tree: thread, reset: false };
    const status = v.work(owner.workId)?.status;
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

/** Выбор дерева и его запись попыткой — по одной на нить в процессе controller. */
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
