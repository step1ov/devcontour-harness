// Работа-исправление выпуска (alpha.83). В потоке solo сдача такой работы
// ревью сдачи не проходит при любых метках: сразу за ней идёт раунд ревью
// выпуска, и ревью сдачи его дублировало. Признак записывается один раз —
// при первой регистрации работы (`work-seen.releaseFix`): у репозитория
// работы в нынешнем выпуске уже был раунд ревью выпуска. Сдача, приёмка
// движка и проверка получателя читают одну запись, а не «есть ли раунд
// сейчас»: поздняя сдача основной работы исправлением не становится.

import { WORKSPACE_OWNER, type ExecutionView } from '../contracts/index.ts';

/**
 * Последний раунд ревью выпуска репозитория в нынешнем выпуске (после итога
 * прежнего `release done`, если он был): его ID или undefined.
 */
export function currentReleaseRound(
  view: Pick<ExecutionView, 'local' | 'locals'>,
  repositoryId: string,
): string | undefined {
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  return view
    .locals('code-reviews', WORKSPACE_OWNER)
    .map((r) => r.value)
    .filter(
      (r) => r.kind === 'release' && r.repositoryId === repositoryId && !(done && r.at <= done),
    )
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .at(-1)?.id;
}

/** Работа записана исправлением выпуска при первой регистрации. */
export const releaseFixWork = (view: Pick<ExecutionView, 'local'>, workId: string): boolean =>
  view.local('work-seen', WORKSPACE_OWNER, workId)?.releaseFix !== undefined;

/**
 * Признак исправления выпуска по записи регистрации: есть запись
 * `work-seen` — её `releaseFix`; записи нет (работа прежней сборки) —
 * undefined, решает вызывающий.
 */
export const releaseFixMark = (
  view: Pick<ExecutionView, 'local'>,
  workId: string,
): boolean | undefined => {
  const seen = view.local('work-seen', WORKSPACE_OWNER, workId);
  return seen ? seen.releaseFix !== undefined : undefined;
};
