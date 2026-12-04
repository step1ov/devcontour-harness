import type { z } from 'zod';
import {
  STATE_VERSION,
  WORKSPACE_OWNER,
  inputPolicyOf,
  pausedByLead,
  soloFlowOn,
  type statusDataSchema,
  type AttemptState,
  type CallRecord,
  type ExecutionPolicy,
  type ExecutionView,
  type WorkState,
  type WorkflowJob,
} from '../contracts/index.ts';
import {
  attemptSummaryLine,
  attemptSummaryOf,
  currentRevisionAttempts,
  type AttemptBudget,
} from '../report/compute.ts';
import { budgetOverview, legacyGroupCall } from '../engine/budget.ts';
import { callRecords } from '../engine/usage.ts';
import { infraPendingIndex, type Engine } from '../engine/engine.ts';
import { requestsOf } from '../engine/input-requests.ts';
import { reviewSummaryRows, reviewsText } from './review-summary.ts';
import { ruCount } from '../contracts/plural.ts';
import { MAX_NEUTRAL_FAILURES } from '../contracts/repair-policy.ts';
import { releaseReviewState } from './release-review-state.ts';
import { releaseReviewView } from '../projections/operator-view.ts';
import {
  livePlanReviews,
  nextRunControl,
  repairJobOf,
  stopInputsIn,
  type StopSource,
} from '../explain/state.ts';
import { explainStop } from '../projections/stop.ts';
import { decisionSettingsView } from '../projections/decisions.ts';
import { leadResetLine } from '../projections/lead-recovery.ts';
import { workStageOf, type StageNeeds } from './stage.ts';
import { blockerCodeText, plainBlocker, type BlockerCode } from './blocker-plain.ts';
import { verificationOf } from '../report/verification.ts';
import { carrierLine } from '../projections/operator-view.ts';
import {
  CLIP_DIAGNOSTIC,
  attemptView,
  clipText,
  queuePause,
  queueStop,
  workInputOf,
} from '../projections/index.ts';

/**
 * Что читает `statusOf`: движок над хранилищем и политика исполнения.
 * `Harness` удовлетворяет ему структурно; хост со своим `Engine` передаёт
 * `{ engine, policy }`.
 */
export interface StatusSource {
  readonly engine: Engine;
  readonly policy: ExecutionPolicy;
  /**
   * Задания графов (`Harness.workflows`, тот же адаптер, что у
   * `StopSource`): с ними сводка попыток называет остаток восстановлений
   * группы по правилу `explain` (`repairJobOf`). Нет — сводка без `repairs`.
   */
  readonly workflows?: StopSource['workflows'];
  /** Идёт `lead drive` (P14a-2): передачу очереди он доведёт сам. Нет — неизвестно. */
  leadDriveActive?(): boolean;
}

/** Попытки всех работ одним проходом по хранилищу (порядок — как у `v.attempts(id)`). */
export function attemptsByWork(v: ExecutionView): (workId: string) => AttemptState[] {
  const byWork = new Map<string, AttemptState[]>();
  for (const a of v.attempts()) {
    const list = byWork.get(a.workId);
    if (list) list.push(a);
    else byWork.set(a.workId, [a]);
  }
  return (workId) => byWork.get(workId) ?? [];
}

/**
 * Сводки попыток работ одного чтения: попытки — одним проходом, задание
 * группы — `repairJobOf` (как `explain`), если источник передал задания.
 */
export function attemptSummaries(source: StatusSource, v: ExecutionView) {
  const attemptsOf = attemptsByWork(v);
  const workflows = source.workflows;
  const jobOf = workflows
    ? repairJobOf({ engine: source.engine, policy: source.policy, workflows }, v)
    : undefined;
  return (w: WorkState) =>
    attemptSummaryView(w, attemptsOf(w.id), source.policy, jobOf?.(w.graphId, w));
}

/**
 * Сводка попыток поручения для `status` и `explain`: числа — `attemptSummaryOf`
 * (правила отчёта), остаток попыток — по засчитанным `work.attempt` и
 * `maxAttempts`, восстановлений — по заданию графа и `repairBudget`; `line` —
 * `attemptSummaryLine`.
 */
/** Предел `attempts.line` схемы `status` (`attemptSummarySchema.line`). */
const ATTEMPT_LINE_MAX = 1000;

export function attemptSummaryView(
  work: WorkState,
  attempts: readonly AttemptState[],
  policy: Pick<ExecutionPolicy, 'maxAttempts' | 'repairBudget'>,
  job?: Pick<WorkflowJob, 'repairs'>,
) {
  // Доработка после приёмки: сводка и предел — по её попыткам, прежняя
  // приёмка — началом строки и полем `rework`.
  const own = currentRevisionAttempts(work, attempts);
  const summary = attemptSummaryOf(work, own);
  // Оставленная доработка — снова принятая редакция: строка без «доработки».
  const r = work.rework?.abandoned ? undefined : work.rework;
  const rework = r
    ? { revision: r.revision, acceptedSha: r.accepted.resultSha, fresh: r.fresh }
    : undefined;
  const neutral = { used: work.neutralFailures ?? 0, max: MAX_NEUTRAL_FAILURES };
  // Предел незасчитанных отказов держит только незавершённую работу: у
  // принятой или отменённой строка называет итог, а не повтор со сбросом.
  const final = work.status === 'done' || work.status === 'cancelled';
  const budget: AttemptBudget = {
    attempts: { used: work.attempt, max: policy.maxAttempts },
    ...(final ? {} : { neutral }),
    ...(job ? { repairs: { used: job.repairs ?? 0, budget: policy.repairBudget } } : {}),
    ...(rework ? { rework } : {}),
  };
  const left = (used: number, max: number) => Math.max(0, max - used);
  return {
    ...summary,
    ...(r
      ? {
          rework: {
            revision: r.revision,
            fresh: r.fresh,
            acceptedSha: r.accepted.resultSha,
            ...(r.accepted.at ? { acceptedAt: r.accepted.at } : {}),
            earlierRuns: attempts.length - own.length,
          },
        }
      : {}),
    attempts: { ...budget.attempts, left: left(work.attempt, policy.maxAttempts) },
    neutral,
    ...(budget.repairs
      ? { repairs: { ...budget.repairs, left: left(budget.repairs.used, budget.repairs.budget) } }
      : {}),
    line: attemptSummaryLine(summary, budget, 'ru', ATTEMPT_LINE_MAX),
  };
}

/**
 * Состояние очереди, графов и поручений (`Harness.status`, `harness status`)
 * над движком и политикой источника. С `detail` — ещё снимок наблюдателя:
 * почему стоит выдача (`queueStop` и `queuePause`) и активные попытки
 * (`attemptView`); без него ответ прежний. Только чтение, один `read`.
 */
export function statusOf(
  source: StatusSource,
  graphId?: string,
  options: { detail?: boolean } = {},
) {
  const { engine } = source;
  // Задания графов — из их адаптера до чтения (как у explain); диагноз,
  // этап и всё остальное — внутри одного чтения: один снимок хранилища.
  const jobs = source.workflows?.list().filter((j) => j.kind === 'graph');
  const leadDrive = source.leadDriveActive?.() ?? false;
  return engine.read((v) => {
    const summaryOf = attemptSummaries(source, v);
    const now = engine.clock();
    const attemptsOf = attemptsByWork(v);
    const selected = v.works(graphId);
    // Что нужно от кого — диагнозом explain по тому же виду и часам.
    const needsOf = jobs ? stageNeedsOf(source, v, { jobs, now }) : undefined;
    // Ревью плана, идущее в живом `harness run`: согласование — ход harness.
    const planReviews = livePlanReviews(v, source.policy, now);
    // Ревью выпуска по репозиториям (alpha.69) — и для строки принятой работы
    // solo без ревью сдачи (alpha.81): «принято (ревью — на выпуске)», пока
    // ревью выпуска её репозитория не одобрено.
    const release = releaseReviewState(v, source.policy);
    const releaseApproved = new Set(
      release.repositories.filter((r) => r.status === 'approved').map((r) => r.repositoryId),
    );
    // Работа прежнего выпуска (принята до последнего release done) — уже
    // проверена его ревью: строка прежняя (то же правило, что у шага документации).
    const doneAt = v.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
    const reviewAtRelease = (w: WorkState) =>
      w.status === 'done' &&
      soloFlowOn(source.policy) &&
      !(
        doneAt &&
        (attemptsOf(w.id)
          .filter((a) => a.status === 'succeeded' && a.finishedAt)
          .map((a) => a.finishedAt!)
          .sort()
          .at(-1) ?? '') <= doneAt
      ) &&
      !releaseApproved.has(w.order.repositoryId) &&
      !attemptsOf(w.id)
        .filter((a) => a.status === 'succeeded')
        .at(-1)
        ?.evidence.some((e) => e.kind === 'review' && e.passed);
    // Итоговое «что нужно» каждого поручения — для строки `runner`.
    const needsByWork = new Map<string, StageNeeds>();
    // Собственные вызовы поручения (без вызовов о группе) — одним проходом;
    // прежняя запись без поручения — по индексам попыток и поручений (правило
    // `recordWorkOf`), а не поиском по хранилищу на каждую запись.
    const runWork = new Map<string, string>();
    for (const a of v.attempts()) runWork.set(a.id, a.workId);
    const known = new Set(v.works().map((w) => w.id));
    const ids = new Set(selected.map((w) => w.id));
    const recordsByWork = new Map<string, CallRecord[]>();
    for (const r of callRecords(v)) {
      if (r.workIds) continue;
      const id = r.workId ?? legacyWork(r, runWork, known);
      if (!id || !ids.has(id)) continue;
      const list = recordsByWork.get(id);
      if (list) list.push(r);
      else recordsByWork.set(id, [r]);
    }
    return {
      stateVersion: STATE_VERSION,
      control: v.control(),
      ...(v.controller() ? { controller: v.controller() } : {}),
      graphs: v
        .graphs()
        .filter((g) => !graphId || g.id === graphId)
        .map((g) => ({
          id: g.id,
          digest: g.digest,
          source: g.graph.source,
          approved: g.approval?.digest === g.digest,
        })),
      works: selected.map((w) => ({
        id: w.id,
        graphId: w.graphId,
        status: w.status,
        attempt: w.attempt,
        ...(w.activeRunId ? { activeRunId: w.activeRunId } : {}),
        ...((a) =>
          a?.status === 'active' && a.liveness && a.liveness.state !== 'active'
            ? { liveness: a.liveness.state }
            : {})(w.activeRunId ? v.attempt(w.activeRunId) : undefined),
        ...(w.resultSha ? { resultSha: w.resultSha } : {}),
        // Вопрос исполнителя: ID, состояние, версия и серьёзность, без текста;
        // неблокирующие запросы ведущему — числом.
        // У итоговой работы вопрос — история: статус его не показывает.
        ...((view, raw) => {
          const active = w.activeRunId ? v.attempt(w.activeRunId) : undefined;
          const input = carriedInput(
            view.input && w.status !== 'done' && w.status !== 'cancelled' ? view.input : undefined,
            attemptsOf(w.id),
          );
          const reviewSince = planReviews.get(w.graphId);
          const planReview =
            reviewSince && w.status !== 'done' && w.status !== 'cancelled' && !active
              ? { since: reviewSince }
              : undefined;
          // Причина простыми словами и кто её снимает — рядом с кодом и сообщением.
          // Ревью плана снимает только шаг согласования: вопрос, исчерпание и
          // отказ называет диагноз explain (`needsOf`) раньше него.
          const needs =
            needsOf?.(w) ??
            (input?.state === 'awaiting-answer'
              ? {
                  // Технический вопрос при leadAnswers.technical решает ведущий.
                  actor: input.leadMay === 'technical' ? ('lead' as const) : ('user' as const),
                  action: 'answer-input' as const,
                }
              : planReview && w.status === 'draft'
                ? { actor: 'controller' as const, action: 'review-plan' as const }
                : undefined);
          if (needs) needsByWork.set(w.id, needs);
          const plainContext = {
            control: v.control(),
            approvalMode: source.policy.approvalMode,
            status: w.status,
            work: w,
            statusOf: (id: string) => v.work(id)?.status,
            needsOf: (id: string) => ((d) => (d ? needsOf?.(d) : undefined))(v.work(id)),
            ...(needs ? { needs } : {}),
            ...(active?.status === 'active' ? { active: true } : {}),
            ...(planReview ? { planReview: true } : {}),
            ...(leadDrive ? { leadDrive: true } : {}),
          };
          const blockers = withSteps(raw.map((b) => ({ ...b, ...plainBlocker(b, plainContext) })));
          // Строка этапа называет блокировку, которую снимают первой
          // (`blockerOrder`; порядок `blockers` прежний, порядок — в `step`).
          const first = [...blockers].sort(blockerOrder)[0];
          const attemptSummary = summaryOf(w);
          const verification = verificationOf(w, currentRevisionAttempts(w, attemptsOf(w.id)));
          return {
            ...(input ? { input } : {}),
            ...(view.followUps ? { followUps: view.followUps } : {}),
            blockers,
            attemptSummary,
            stage: workStageOf({
              work: w,
              attempts: currentRevisionAttempts(w, attemptsOf(w.id)),
              ...(active ? { active } : {}),
              ...(input ? { inputState: input.state } : {}),
              blocked: blockers.length > 0,
              records: recordsByWork.get(w.id) ?? [],
              maxAttempts: source.policy.maxAttempts,
              ...(attemptSummary.lastFailure ? { lastFailure: attemptSummary.lastFailure } : {}),
              ...(first ? { blockedBy: first } : {}),
              ...(needs ? { needs } : {}),
              ...(planReview ? { planReview } : {}),
              ...(reviewAtRelease(w) ? { reviewAtRelease: true } : {}),
              now,
            }),
            ...(verification ? { verification } : {}),
            ...((l) => (l ? { recovery: { line: l.ru, lineEn: l.en } } : {}))(
              w.status !== 'done' && w.status !== 'cancelled' ? leadResetLine(w) : undefined,
            ),
          };
        })(workInputOf(requestsOf(v, w), inputPolicyOf(source.policy)), engine.blockers(w, v)),
      })),
      ...((r) => (r ? { runner: r } : {}))(
        runnerOf(v, selected, planReviews, now, (w) => needsByWork.get(w.id), {
          // Пауза, которую новый run не снимет (оператор, отказ провайдера,
          // проверка базы, чужая операция), или другое общее препятствие
          // выдачи — запуск ничего не выдаст.
          paused: nextRunControl(source, v).control.paused || engine.claimBlockedGlobally(v),
          issuable: issuableIn(engine, v, (w) => needsByWork.get(w.id)),
        }),
      ),
      ...((budgets) => (budgets ? { budgets } : {}))(budgetOverview(engine.budgetContext(), v)),
      ...(({ reviews, reviewsTruncated }) => ({
        ...(reviews.length ? { reviews } : {}),
        ...(reviewsTruncated ? { reviewsTruncated } : {}),
      }))(reviewSummaryRows(v, source.policy, graphId === undefined ? {} : { graphId })),
      ...(options.detail ? { detail: statusDetail(source, v, graphId) } : {}),
      decisions: decisionSettingsView(source.policy),
      ...((o) => (o ? { outline: o } : {}))(graphId === undefined ? outlineStatus(v) : undefined),
      // Приёмка выпуска и база выпуска (alpha.69): цель — по состоянию.
      ...((r) =>
        graphId === undefined && r.repositories.length
          ? {
              releaseReview: {
                required: r.required,
                status: r.status,
                ...(r.base ? { base: r.base, baseSource: r.baseSource! } : {}),
                ...(r.round !== undefined ? { round: r.round } : {}),
                ...(r.blocking !== undefined ? { blocking: r.blocking } : {}),
                line: releaseReviewView(r).line,
              },
            }
          : {})(release),
    };
  });
}

/**
 * План выпуска ведущего (alpha.68): записан — редакция и объём; нет, а
 * работы есть и выпуск не закрыт — подсказка `RELEASE_OUTLINE_MISSING`
 * (прогноз тогда по зарегистрированным работам; `run` не блокируется).
 */
function outlineStatus(v: ExecutionView) {
  const outline = v.local('release-outline', WORKSPACE_OWNER, 'outline');
  if (outline)
    return {
      state: 'recorded' as const,
      revision: outline.revision,
      units: outline.units,
      stages: outline.stages.length,
      line: `План выпуска: редакция ${outline.revision}, ${ruCount(outline.stages.length, ['этап', 'этапа', 'этапов'])}, ~${ruCount(outline.units, ['задача', 'задачи', 'задач'])}.`,
      lineEn: `Release outline: revision ${outline.revision}, ${outline.stages.length} stage(s), ~${outline.units} task(s).`,
    };
  const works = v.works();
  if (!works.length) return undefined;
  const open = works.some((w) => w.status !== 'done' && w.status !== 'cancelled');
  if (!open && v.local('lead', WORKSPACE_OWNER, 'log')?.release) return undefined;
  return {
    state: 'missing' as const,
    code: 'RELEASE_OUTLINE_MISSING' as const,
    line: 'Плана выпуска нет — прогноз по одному графу: ведущий записывает этапы и компоненты выпуска командой harness lead outline --file F (run не блокируется).',
    lineEn:
      'No release outline — the forecast covers the registered works only: the lead records the release stages and components with harness lead outline --file F (run is not blocked).',
  };
}

/**
 * Применённый ответ и последняя попытка поручения, если ответ закреплён за
 * ней при выдаче (`AttemptState.input`): идёт она — ответ уже у попытки
 * (`delivered`, ждать нечего); закончилась — `carrier.running: false`
 * (у `applied-awaiting-claim` ответ получит следующая попытка, у `delivered`
 * — ответ был передан этой попытке). Последняя попытка без этого ответа —
 * без `carrier`: где ответ, по ней не сказать.
 */
export function carriedInput<T extends { requestId: string; state: string }>(
  input: T | undefined,
  attempts: readonly AttemptState[],
): (T & { carrier?: { attempt: number; running: boolean } }) | undefined {
  if (!input || (input.state !== 'applied-awaiting-claim' && input.state !== 'delivered'))
    return input;
  const carrier = attempts.at(-1);
  if (!carrier || carrier.input?.requestId !== input.requestId) return input;
  const running = carrier.status === 'active';
  return {
    ...input,
    ...(running && input.state === 'applied-awaiting-claim' ? { state: 'delivered' } : {}),
    carrier: { attempt: carrier.attempt, running },
  };
}

/**
 * Порядок снятия блокировок: согласование (и пауза очереди) раньше всего —
 * без него сброс попыток и ответы ничего не изменят; дальше — по тому, кто
 * действует: человек, ведущий, harness, никто.
 */
const codeRank = (code: string) =>
  code === 'APPROVAL_STALE' || code === 'APPROVAL_REQUIRED' ? 0 : code === 'PAUSED' ? 1 : 2;
export const blockerOrder = (
  a: { code: string; actor?: string | null },
  b: { code: string; actor?: string | null },
) => codeRank(a.code) - codeRank(b.code) || actorRank(a.actor) - actorRank(b.actor);

const person = (actor: string | null | undefined) => actor === 'user' || actor === 'lead';

/**
 * `step` — порядок снятия, когда блокировки снимают разные люди (человек и
 * ведущий): у их блокировок 1, 2, … по `blockerOrder`; ход harness без номера.
 */
function withSteps<B extends { code: string; actor?: string | null }>(
  blockers: B[],
): (B & { step?: number })[] {
  if (new Set(blockers.filter((b) => person(b.actor)).map((b) => b.actor)).size < 2)
    return blockers;
  const order = [...blockers].sort(blockerOrder).filter((b) => person(b.actor));
  return blockers.map((b) => (person(b.actor) ? { ...b, step: order.indexOf(b) + 1 } : b));
}

/** Предел `runner.readyWorks` (`statusDataSchema`). */
const READY_WORKS_MAX = 10_000;

/**
 * Работу выдаст новый запуск (alpha.67, P5-4) — та же проверка, что у
 * `claim` (`Engine.claimableWork`, со всеми блокировками самой работы).
 * Упавшая проверяется как готовая после повтора, и только если повтор —
 * ход controller (`retry`): удержание, ожидание инфраструктуры и прочее
 * держат и её.
 */
function issuableIn(
  engine: Engine,
  v: ExecutionView,
  needsOf: (w: WorkState) => StageNeeds | undefined,
) {
  const gateHolds = engine.environmentGateHolds(v);
  const infraPending = infraPendingIndex(v);
  // Бюджеты — одним расчётом на все работы вида, а не записями вызовов на каждую.
  const budgetBlock = engine.budgetBlockers(v);
  return (w: WorkState) => {
    if (w.status === 'failed') {
      const needs = needsOf(w);
      if (needs?.actor !== 'controller' || needs.action !== 'retry') return false;
      return engine.claimableWork({ ...w, status: 'ready' }, v, {
        gateHolds,
        infraPending,
        budgetBlock,
        fresh: true,
      });
    }
    return engine.claimableWork(w, v, { gateHolds, infraPending, budgetBlock, fresh: true });
  };
}

/**
 * Кто двигает очередь (`runner`): живой controller, попытка с действующим
 * владением или ревью плана в живом run — `running`; иначе открытые
 * поручения сдвинет только новый `harness run` (его делает ведущий). Нет
 * открытых поручений — поля нет.
 */
function runnerOf(
  v: ExecutionView,
  works: readonly WorkState[],
  planReviews: ReadonlyMap<string, string>,
  now: number,
  needsOf: (w: WorkState) => StageNeeds | undefined,
  queue: { paused: boolean; issuable: (w: WorkState) => boolean },
) {
  const open = works.filter((w) => w.status !== 'done' && w.status !== 'cancelled');
  if (!open.length) return undefined;
  const graphs = new Set(open.map((w) => w.graphId));
  const reviews = [...planReviews]
    .filter(([g]) => graphs.has(g))
    .map(([graphId, since]) => ({ graphId, since }));
  const lease = v.controller();
  const attempt = open.some((w) => {
    const a = w.activeRunId ? v.attempt(w.activeRunId) : undefined;
    return a?.status === 'active' && a.leaseUntil > now;
  });
  if (reviews.length) {
    const ids = reviews.map((r) => r.graphId).join(', ');
    // Ревью снимает только согласование: ход человека или ведущего по
    // открытым работам (вопрос, сброс, разбор) остаётся — строка его называет.
    const who = new Set(
      open.map((w) => needsOf(w)?.actor).filter((a) => a === 'user' || a === 'lead'),
    );
    const ru = [who.has('user') ? 'от вас' : '', who.has('lead') ? 'от ведущего' : '']
      .filter(Boolean)
      .join(' и ');
    const en = [who.has('user') ? 'from you' : '', who.has('lead') ? 'from the lead' : '']
      .filter(Boolean)
      .join(' and ');
    return {
      state: 'running' as const,
      planReviews: reviews.slice(0, 50),
      line: `Идёт ревью плана ${ids} — выдача начнётся после согласования; ${ru ? `ещё нужно ${ru} (см. работы)` : 'от вас ничего не нужно'}.`,
      lineEn: `The plan review of ${ids} is running — work starts after approval; ${en ? `still needed ${en} (see the works)` : 'nothing is needed from you'}.`,
    };
  }
  if ((lease && lease.leaseUntil > now) || attempt)
    return {
      state: 'running' as const,
      line: 'Очередь идёт: harness запущен.',
      lineEn: 'The queue is running: harness is up.',
    };
  // Никто не запущен: ждут ли открытые поручения только запуска или сперва
  // ответа, решения человека или хода ведущего.
  // Нет диагноза — ход controller; `null` (ждёт зависимости) — ничей.
  const waitsRun = open.some((w) => {
    const needs = needsOf(w);
    return !needs || needs.actor === 'controller';
  });
  // Вопрос держит только свою работу (alpha.67, P5-4): готовые независимые
  // работы двигает новый запуск, а не ответ — ход ведущего сейчас.
  const ready = queue.paused ? [] : open.filter(queue.issuable);
  const asked = open.filter((w) => needsOf(w)?.action === 'answer-input').map((w) => w.id);
  if (ready.length && asked.length) {
    const ids =
      asked.slice(0, 10).join(', ') + (asked.length > 10 ? ` и ещё ${asked.length - 10}` : '');
    const idsEn =
      asked.slice(0, 10).join(', ') + (asked.length > 10 ? ` and ${asked.length - 10} more` : '');
    return {
      state: 'not-running' as const,
      restartBy: 'lead' as const,
      ready: ready.length,
      readyWorks: ready.slice(0, READY_WORKS_MAX).map((w) => w.id),
      heldByQuestion: asked.slice(0, 50),
      line: `Очередь стоит — никто не запущен: запустите harness run: готово ${ruCount(ready.length, ['задача', 'задачи', 'задач'])}, ${asked.length > 1 ? 'вопросы блокируют' : 'вопрос блокирует'} только ${ids} (ведущий).`,
      lineEn: `The queue is idle — nothing is running: start harness run: ${ready.length} ${ready.length === 1 ? 'task is' : 'tasks are'} ready, the ${asked.length > 1 ? 'questions block' : 'question blocks'} only ${idsEn} (the lead).`,
    };
  }
  return {
    state: 'not-running' as const,
    restartBy: 'lead' as const,
    ...(ready.length
      ? { ready: ready.length, readyWorks: ready.slice(0, READY_WORKS_MAX).map((w) => w.id) }
      : {}),
    line: waitsRun
      ? 'Очередь стоит — никто не запущен: работу сдвинет только новый запуск (ведущий: harness run).'
      : 'Очередь стоит — никто не запущен: после ответа или решения нужен новый запуск (ведущий: harness run).',
    lineEn: waitsRun
      ? 'The queue is idle — nothing is running: only a new run moves the work (the lead: harness run).'
      : 'The queue is idle — nothing is running: after the answer or decision a new run is needed (the lead: harness run).',
  };
}

/**
 * Что нужно по каждому поручению — `actor` и `action` диагноза `explain`
 * (`stopInputsIn` → `explainStop`, отбор доски) в виде и по часам
 * вызывающего чтения. Принятое поручение и отменённое без ждущих в диагнозы
 * не входят: им ничего не нужно; идущему без остановки — ход controller.
 */
function stageNeedsOf(
  source: StatusSource,
  v: ExecutionView,
  context: { jobs: readonly WorkflowJob[]; now: number },
): (w: WorkState) => StageNeeds {
  const byWork = new Map<string, StageNeeds>();
  // Отбор доски, как у `explain` без `--work`: отменённая без ждущих в него
  // не входит (ей ничего не нужно), а не получает диагноз выбранной работы.
  for (const input of stopInputsIn(
    { engine: source.engine, policy: source.policy, workflows: source.workflows! },
    { maxAttempts: source.policy.maxAttempts, repairBudget: source.policy.repairBudget },
    v,
    context,
  ))
    if (input.kind === 'work' && !byWork.has(input.work.id)) {
      const d = explainStop(input);
      byWork.set(input.work.id, { actor: d.actor, action: d.action });
    }
  return (w) =>
    byWork.get(w.id) ??
    (w.status === 'done' || w.status === 'cancelled'
      ? { actor: null, action: 'none' }
      : { actor: 'controller', action: 'wait' });
}

/**
 * Поручение прежней записи вызова без `workId` — правило `recordWorkOf`
 * (`subjectWork`) по готовым индексам: сначала по попытке, затем по ID
 * предмета, если вид предмета не назван иначе и это не прежний вызов о группе.
 */
function legacyWork(r: CallRecord, runWork: Map<string, string>, works: Set<string>) {
  const byRun = r.runId !== undefined ? runWork.get(r.runId) : undefined;
  if (byRun) return byRun;
  if (r.subjectKind && r.subjectKind !== 'work') return undefined;
  if (legacyGroupCall(r)) return undefined;
  return r.subjectId && works.has(r.subjectId) ? r.subjectId : undefined;
}

function statusDetail(source: StatusSource, v: ExecutionView, graphId?: string) {
  const { engine, policy } = source;
  const now = engine.clock();
  const control = v.control();
  const works = v.works(graphId);
  const attempts = v.works().flatMap((w) => v.attempts(w.id));
  // Последний отказ классов паузы runtime — её подробность (как `queueStop`
  // хоста по ошибкам планировщика): порядок — по времени завершения.
  const failures = new Set(control.pauseFailures ?? []);
  const errors = attempts
    .filter((a) => a.status === 'failed' && a.failureKind && failures.has(a.failureKind))
    .sort((a, b) => (a.finishedAt ?? '').localeCompare(b.finishedAt ?? ''))
    .map((a, i) => ({ seq: i + 1, ...(a.error ? { message: a.error } : {}) }));
  const stop = queueStop({
    paused: control.paused,
    ...(control.pauseReason ? { pauseReason: control.pauseReason } : {}),
    errors,
  });
  const repositoryGates = (id: string) =>
    policy.repositories.find((r) => r.id === id)?.gates.map((g) => g.id);
  // Пауза, которую снимет следующий run, глазами explain: выдача не стоит,
  // поручения ждут controller.
  const next = nextRunControl(source, v);
  const queue = next.lifted
    ? {
        paused: true,
        ...(control.pauseReason ? { reason: control.pauseReason } : {}),
        detail: next.staleUpdate
          ? `Пауза прерванного обновления: процесс harness update ${next.staleUpdate.pid} завершился до изменений, возврата не нужно — паузу снимет следующий harness run (или harness update --check, resume)`
          : 'Паузу снимет следующий harness run',
        ...(control.pausedAt ? { since: control.pausedAt } : {}),
        ...(control.pauseOperation ? { operation: control.pauseOperation } : {}),
        liftedByRun: true as const,
        code: 'NOT_READY' as const,
        cause: 'not-ready' as const,
        actor: 'controller' as const,
        action: 'wait' as const,
      }
    : {
        ...stop,
        ...(stop.detail ? { detail: clipText(stop.detail, CLIP_DIAGNOSTIC)! } : {}),
        ...(control.paused && control.pausedAt ? { since: control.pausedAt } : {}),
        ...(control.paused && control.pauseOperation ? { operation: control.pauseOperation } : {}),
        ...(control.paused && control.pauseFailures?.length
          ? { failures: [...control.pauseFailures] }
          : {}),
        ...(queuePause(control) ?? {}),
        // Паузу поставил ведущий (alpha.72, P9-3): снимает он, не человек.
        ...(control.paused && pausedByLead(control) ? { by: 'lead' as const } : {}),
      };
  return {
    at: new Date(now).toISOString(),
    queue,
    attempts: works
      .map((w) => (w.activeRunId ? v.attempt(w.activeRunId) : undefined))
      .filter((a) => a?.status === 'active')
      .map((a) => {
        const gates = repositoryGates(a!.repositoryId);
        return attemptView(a!, {
          now,
          leaseMs: policy.leaseMs,
          ...(gates ? { repositoryGates: gates } : {}),
        });
      }),
  };
}

const answeredBy = { operator: 'оператор', lead: 'ведущий', host: 'хост' } as const;
/** Порядок блокировок для человека: его ход, ход ведущего, harness, итог. */
const actorRank = (actor: string | null | undefined) =>
  actor === 'user' ? 0 : actor === 'lead' ? 1 : actor === 'controller' ? 2 : 3;
const actorWho = { user: 'вы', lead: 'ведущий', controller: 'harness' } as const;
const actorText = {
  user: 'нужно от вас',
  lead: 'ход ведущего',
  controller: 'harness сам',
} as const;

/**
 * Текст `status --human`: состояние выдачи и строка на поручение — статус и
 * сводка попыток (`attemptSummaryLine`); с отступом — этап простыми словами
 * (`works[].stage.line`), вопрос исполнителя с тем, кто ответил,
 * блокировки простыми словами с кодами и что проверено и как
 * (`works[].verification.line`).
 */
export function statusText(data: z.output<typeof statusDataSchema>): string {
  const c = data.control;
  // Пауза «очередь ещё не запускали» и штатная остановка снимет следующий
  // run: о ней говорит строка `runner` (кто двигает очередь).
  const lifted = c.paused && (!c.pauseReason || c.pauseReason === 'shutdown');
  const out = [
    c.paused && !(lifted && data.runner)
      ? `Выдача на паузе${c.pauseReason ? ` (${c.pauseReason})` : ''}.`
      : (data.runner?.line ?? 'Выдача идёт.'),
  ];
  if (c.paused && !lifted && data.runner?.state === 'not-running') out.push(data.runner.line);
  // Обновления по последней проверке `harness update --check` (alpha.60).
  if (data.updates && data.updates.state !== 'up-to-date')
    out.push(`Обновления: ${data.updates.line}`);
  if (!data.works.length) out.push('Поручений нет.');
  if (data.setupProgress) out.push(data.setupProgress.line);
  for (const w of data.works) {
    out.push(`${w.id} [${w.status}]${w.attemptSummary ? ': ' + w.attemptSummary.line : ''}`);
    if (w.stage) out.push(`  сейчас: ${w.stage.line.slice(w.id.length + 2)}`);
    if (w.input)
      out.push(
        `  вопрос ${w.input.requestId} [${w.input.state}, серьёзность ${w.input.severity}${w.input.impact === 'technical' ? ', технический' : ''}]` +
          ((l) => (l ? `: ${l}` : ''))(carrierLine(w.input.carrier, 'ru', w.input.state)) +
          (w.input.answerBasis === 'technical'
            ? ': решено ведущим (технический вопрос)'
            : w.input.answeredBy
              ? `: ответил ${answeredBy[w.input.answeredBy]}`
              : w.input.state === 'awaiting-answer'
                ? w.input.leadMay === 'technical'
                  ? ': технический вопрос — решает ведущий (input-answer --actor lead --reason)'
                  : ': ждёт ответа человека (input-show, input-answer --actor operator)'
                : ''),
      );
    // Блокировки простыми словами (кто снимает — в скобках), коды — после.
    if (w.blockers.length) {
      const sorted = [...w.blockers].sort(blockerOrder);
      // Снимают разные люди (`step`): «сначала ведущий: …; затем вы: …».
      out.push(
        `  не выдаётся: ${sorted
          .map((b) => {
            // Без простого текста (ответ другой версии) — общий текст кода,
            // а не сообщение: в нём может быть текст хоста.
            const text = b.plain ?? blockerCodeText[b.code as BlockerCode]?.ru ?? b.code;
            if (b.step !== undefined && b.actor && b.plain)
              return `${b.step === 1 ? 'сначала' : 'затем'} ${actorWho[b.actor]}: ${text}`;
            return b.plain && b.actor ? `${text} (${actorText[b.actor]})` : text;
          })
          .join('; ')} [коды: ${w.blockers.map((b) => b.code).join(', ')}]`,
      );
    }
    if (w.recovery) out.push(`  восстановление: ${w.recovery.line}`);
    if (w.verification) out.push(`  проверки: ${w.verification.line}`);
    // Принятая версия против текущего target ref: непроверенное после приёмки.
    if (w.target) out.push(`  ${w.target.line} (${w.target.lineEn})`);
    // Удалённая ветка — по локальной remote-tracking ref, без fetch.
    if (w.target?.remote) out.push(`  удалённая ветка: ${w.target.remote.line}`);
  }
  // Поток agent (alpha.85): последний цикл одной строкой.
  if (data.agent)
    out.push(
      `Цикл agent ${data.agent.id} (${data.agent.branch}): ${data.agent.line}` +
        (data.agent.round ? ` Раунд ${data.agent.round} из ${data.agent.maxRounds}.` : ''),
    );
  if (data.decisions) out.push(`Решения: ${data.decisions.summary.ru}.`);
  return out.join('\n') + '\n' + reviewsText(data.reviews, data.reviewsTruncated);
}

/**
 * Доска «успокоилась» для `status --human --watch`: ничего не сдвинется без
 * человека или ведущего. Не успокоилась, пока идёт попытка с действующим
 * владением (по `detail.attempts[].lease.stale`; без `detail` — любая
 * активная) или живой controller (`controller.leaseUntil` в будущем) сдвинет
 * открытое поручение, которому ничего не нужно от человека или ведущего
 * (`stage.needs.actor` controller или неизвестно), или идёт задание графа с
 * действующей арендой (`liveJobs`: восстановление группы). Попытка умершего
 * владельца без живого controller сама не продолжится.
 */
export function statusSettled(
  data: z.output<typeof statusDataSchema>,
  now: number,
  options: { liveJobs?: number } = {},
): boolean {
  // Восстановление группы идёт под арендой задания графа, после того как
  // run отпустил роль controller: живое задание — тоже движение.
  if (options.liveJobs) return false;
  const live = !!data.controller && data.controller.leaseUntil > now;
  const stale = new Set(
    (data.detail?.attempts ?? []).filter((a) => a.lease.stale).map((a) => a.runId),
  );
  if (data.works.some((w) => w.activeRunId && (live || !stale.has(w.activeRunId)))) return false;
  if (!live) return true;
  return !data.works.some(
    (w) =>
      w.status !== 'done' &&
      w.status !== 'cancelled' &&
      // Нет диагноза — ход controller; `null` (ждёт зависимости) — ничей.
      (w.stage?.needs ? w.stage.needs.actor : 'controller') === 'controller',
  );
}

/** Кадр `status --human --watch`: время снимка, период, текст `statusText`. */
export function statusFrame(
  data: z.output<typeof statusDataSchema>,
  at: number,
  intervalMs: number,
): string {
  return (
    `harness status — ${new Date(at).toISOString()} (обновление каждые ${Math.round(intervalMs / 1000)} с; Ctrl-C — выход)\n` +
    statusText(data)
  );
}

/** Статус до настройки: пустой статус с этапом настройки (`statusDataSchema.setup`). */
export function statusSetup(waitingFor: 'project' | 'state'): z.output<typeof statusDataSchema> {
  return {
    stateVersion: STATE_VERSION,
    control: { paused: false },
    graphs: [],
    works: [],
    setup: {
      waitingFor,
      lines: ['Идёт настройка harness', 'Задач пока нет'],
      linesEn: ['Harness setup is in progress', 'No tasks yet'],
    },
  };
}
