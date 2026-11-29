// Восстановление ведущим после повторных отказов (`policy.recovery`,
// docs/principles.md). Чистые правила над записанным состоянием: движок
// решает по ним выдачу и сброс, explain и представление — кто ходит. Без
// node:* и zod.

import type {
  AttemptState,
  LeadDiagnosis,
  LeadDiagnosisCause,
  WorkState,
} from '../contracts/execution.ts';
import type { RecoveryPolicy } from './decisions.ts';
import { MAX_NEUTRAL_FAILURES, uncountedStop } from '../contracts/repair-policy.ts';

type AttemptFacts = Pick<
  AttemptState,
  'id' | 'workId' | 'status' | 'failureKind' | 'blocked' | 'writerBlocked' | 'interrupted'
> &
  Partial<
    Pick<
      AttemptState,
      | 'writerSplit'
      | 'leadCause'
      | 'failureFingerprint'
      | 'evidence'
      | 'environmentCause'
      | 'finishedAt'
    >
  >;
type WorkFacts = Pick<
  WorkState,
  'id' | 'status' | 'attempt' | 'approvedDigest' | 'rework' | 'leadRecovery' | 'recovery'
> &
  Partial<Pick<WorkState, 'recoveryHistory' | 'neutralFailures'>>;

/**
 * Засчитанный отказ — о самой работе: окружение, провайдер, отказ до работы,
 * остановка controller, истёкшее владение, остановка исполнителя из-за
 * окружения и вопрос исполнителя алгоритм не проверяли. Вопрос сверх своего
 * предела движок засчитывает в попытки, но разбора он не требует: это не
 * дефект решения.
 */
export const countedFailure = (a: AttemptFacts) =>
  a.status === 'failed' &&
  !a.blocked &&
  !uncountedStop(a) &&
  !a.interrupted &&
  a.failureKind !== undefined &&
  a.failureKind !== 'environment' &&
  a.failureKind !== 'provider-auth' &&
  a.failureKind !== 'needs-input';

/** Предел попыток, к которому относятся диагностики и сбросы (`rework.budgets`). */
export const epochOf = (w: Pick<WorkState, 'rework'>) => w.rework?.budgets ?? 0;

/**
 * Технический разбор: ведущий сам даёт новый предел по нему. `environment`
 * — технический с alpha.71 (P8-4(b), решение владельца; ревью C MEDIUM-2)
 * только с доказательством исправления (например, прошедший `harness
 * smoke`) и только когда каждый разобранный отказ harness сам отнёс к
 * окружению (`failureKind: environment`): засчитанные дефекты gate и ревью
 * причиной «окружение» не сбрасываются — их исчерпание решает человек.
 */
export const technicalCause = (
  d: Pick<LeadDiagnosis, 'cause' | 'hypothesis'> &
    Partial<Pick<LeadDiagnosis, 'evidence' | 'failures'>>,
  attempts: readonly (Pick<AttemptState, 'id' | 'failureKind' | 'status'> &
    Partial<Pick<AttemptState, 'interrupted' | 'leadCause'>>)[] = [],
) =>
  d.cause === 'coverage' ||
  d.cause === 'approach' ||
  (d.cause === 'other' && !!d.hypothesis) ||
  (d.cause === 'environment' &&
    (d.evidence?.length ?? 0) > 0 &&
    (d.failures?.length ?? 0) > 0 &&
    d.failures!.every((id) => {
      const a = attempts.find((x) => x.id === id);
      return !!a && environmentStop(a);
    }));

/** Предел незасчитанных отказов работы исчерпан (`MAX_NEUTRAL_FAILURES`). */
export const neutralFailuresExhausted = (w: Pick<WorkState, 'neutralFailures'>) =>
  (w.neutralFailures ?? 0) >= MAX_NEUTRAL_FAILURES;

/** Гипотезы сравниваются без регистра, пунктуации по краям и лишних пробелов. */
export const normalizedHypothesis = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\s ]+/g, ' ')
    .replace(/^[\s.,;:!?«»"'()-]+|[\s.,;:!?«»"'()-]+$/g, '');

/** Попытки работы после её последней приёмки (текущая редакция), по порядку. */
function sinceAccepted(work: WorkFacts, attempts: readonly AttemptFacts[]) {
  const own = attempts.filter((a) => a.workId === work.id && a.status !== 'active');
  const last = own.findLastIndex((a) => a.status === 'succeeded');
  return own.slice(last + 1);
}

/**
 * Отказы окружения текущей редакции после последнего засчитанного отказа
 * (до 20 последних): их разбирает ведущий, когда попытки съел предел
 * незасчитанных отказов (alpha.71, P8-4(b)). Последний из них — отказ без
 * повтора (`environmentCause`) — пусто: это правка gate, решает человек.
 */
/**
 * Отказ среды, который тратит предел незасчитанных отказов и разбирается
 * ведущим причиной `environment` (P13b-2, alpha.78): отказ класса
 * `environment`, в том числе истёкшее владение (`status: expired` — сон
 * машины, остановленный controller), и остановка тонкого режима
 * `gate-environment` (проверка дважды упала средой).
 */
export const environmentStop = (
  a: Pick<AttemptFacts, 'status' | 'failureKind' | 'interrupted'> &
    Partial<Pick<AttemptFacts, 'leadCause'>>,
) =>
  !a.interrupted &&
  ((a.failureKind === 'environment' && (a.status === 'failed' || a.status === 'expired')) ||
    (a.status === 'failed' &&
      a.failureKind === 'needs-lead' &&
      a.leadCause === 'gate-environment'));

export function environmentFailures(work: WorkFacts, attempts: readonly AttemptFacts[]) {
  const own = sinceAccepted(work, attempts);
  const lastCounted = own.findLastIndex(countedFailure);
  const env = own.slice(lastCounted + 1).filter(environmentStop);
  // Отказ без повтора (gate зовёт ps в песочнице, gate-definition) — правка
  // gate, а не сбой среды: его исчерпание по-прежнему решает человек.
  if (env.at(-1)?.environmentCause) return [];
  return env.map((a) => a.id).slice(-20);
}

/** Засчитанные отказы текущей редакции — по порядку. */
export const countedFailures = (work: WorkFacts, attempts: readonly AttemptFacts[]) =>
  sinceAccepted(work, attempts).filter(countedFailure);

/** Последний засчитанный отказ текущей редакции. */
export const lastCountedFailure = (work: WorkFacts, attempts: readonly AttemptFacts[]) =>
  countedFailures(work, attempts).at(-1)?.id;

/**
 * Засчитанные отказы без решения по ним: после последнего сброса попыток,
 * их не разобрала диагностика ведущего, не покрыл сброс (ведущего или
 * человека) и не разобрал эпизод восстановления свойства с решением.
 *
 * Отказы до последнего сброса решены этим сбросом, даже без записи о нём
 * (сброс человеком прежней сборки или при правиле `user`): засчитанных
 * отказов текущего предела не больше счётчика попыток (`work.attempt` —
 * засчитанный отказ его не возвращает), поэтому в расчёт идут только
 * последние `attempt` из них. Разбор и сброс решают все отказы, ждавшие
 * решения в их момент, а записывают не больше 20 последних: покрытым
 * считается всё до последнего записанного ими отказа включительно, и
 * больше 20 отказов не заставляют разбирать их снова.
 */
export function pendingFailures(work: WorkFacts, attempts: readonly AttemptFacts[]): string[] {
  const counted = countedFailures(work, attempts);
  const current = work.attempt > 0 ? counted.slice(-work.attempt) : [];
  const decided = new Set<string>([
    ...(work.leadRecovery?.diagnoses ?? []).flatMap((d) => d.failures),
    ...(work.leadRecovery?.resets ?? []).flatMap((r) => r.failures),
  ]);
  const through = counted.findLastIndex((a) => decided.has(a.id));
  const settled = new Set(counted.slice(0, through + 1).map((a) => a.id));
  const episodes = new Set<string>(
    [...(work.recoveryHistory ?? []), ...(work.recovery ? [work.recovery] : [])]
      .filter((r) => r.decision)
      .flatMap((r) => r.runs),
  );
  return current.filter((a) => !settled.has(a.id) && !episodes.has(a.id)).map((a) => a.id);
}

/**
 * Тот же дефект в двух засчитанных отказах подряд (alpha.71, C3) — только
 * провал gate или отклонение ревью: тот же
 * отпечаток отказа или та же блокирующая находка ревью (её ID протокола) в
 * решающих отклонениях обеих попыток. Отказы окружения и провайдера серию не
 * обрывают и не продолжают. Следующая попытка начинается с чистого дерева,
 * а выдача ждёт разбора ведущего с гипотезой.
 */
export interface RepeatedDefect {
  runs: [string, string];
  by: 'fingerprint' | 'finding';
  /** ID повторившейся блокирующей находки (`by: finding`). */
  finding?: string;
}

const blockingFindings = (a: AttemptFacts) =>
  new Set(
    (a.evidence ?? [])
      .findLast((e) => e.kind === 'review' && !e.passed && !e.consumer)
      ?.findings?.filter((f) => f.severity === 'blocking' && f.id)
      .map((f) => f.id!) ?? [],
  );

export function repeatedDefect(
  work: WorkFacts,
  attempts: readonly AttemptFacts[],
): RepeatedDefect | undefined {
  const counted = countedFailures(work, attempts);
  const [before, last] = counted.slice(-2);
  if (!before || !last) return undefined;
  // Только дефекты исполнителя — провал gate и отклонение ревью (ревью C
  // LOW-4): время, окно контекста и протокол ревью — не дефект решения.
  const defect = (a: AttemptFacts) => a.failureKind === 'gate' || a.failureKind === 'review';
  if (!defect(before) || !defect(last)) return undefined;
  const runs: [string, string] = [before.id, last.id];
  if (last.failureFingerprint && last.failureFingerprint === before.failureFingerprint)
    return { runs, by: 'fingerprint' };
  if (last.failureKind === 'review' && before.failureKind === 'review') {
    const earlier = blockingFindings(before);
    const finding = [...blockingFindings(last)].find((id) => earlier.has(id));
    if (finding) return { runs, by: 'finding', finding };
  }
  return undefined;
}

/** Повтор дефекта, последний отказ которого ещё не разобран: автоматического повтора нет. */
export const repeatedDefectPending = (work: WorkFacts, attempts: readonly AttemptFacts[]) => {
  const defect = repeatedDefect(work, attempts);
  return defect && pendingFailures(work, attempts).includes(defect.runs[1]) ? defect : undefined;
};

export const latestDiagnosis = (work: WorkFacts) => work.leadRecovery?.diagnoses.at(-1);

/**
 * Нерешённый разбор `contradiction` или `split` текущего предела и текущей
 * постановки (ревью alpha.78 HIGH-1): он держит работу, пока не решит
 * человек (сброс оператора) или не согласована другая постановка, — даже
 * если после него записан другой разбор. Новый разбор его не снимает.
 */
export function openDecision(work: WorkFacts): LeadDiagnosis | undefined {
  const epoch = epochOf(work);
  const operatorAfter = (at: string) =>
    (work.leadRecovery?.resets ?? []).some((r) => r.by === 'operator' && r.at >= at);
  return (work.leadRecovery?.diagnoses ?? []).findLast(
    (d) =>
      d.epoch === epoch &&
      (d.cause === 'contradiction' || d.cause === 'split') &&
      !d.resolved &&
      d.approvedDigest === work.approvedDigest &&
      !operatorAfter(d.at),
  );
}

/** Разбор свежий: разбирает последний засчитанный отказ текущей редакции. */
export function freshDiagnosis(
  work: WorkFacts,
  attempts: readonly AttemptFacts[],
): LeadDiagnosis | undefined {
  const d = latestDiagnosis(work);
  if (!d || d.epoch !== epochOf(work)) return undefined;
  const last = lastCountedFailure(work, attempts);
  if (last && d.failures.includes(last)) return d;
  // Разбор окружения последнего отказа окружения после последнего
  // засчитанного (предел незасчитанных отказов, alpha.71).
  const env = environmentFailures(work, attempts).at(-1);
  return d.cause === 'environment' && env && d.failures.includes(env) ? d : undefined;
}

/** Сбросы ведущего текущего предела попыток. */
export const leadResetsUsed = (work: WorkFacts) =>
  (work.leadRecovery?.resets ?? []).filter((r) => r.by === 'lead' && r.epoch === epochOf(work))
    .length;

/** Последний сброс ведущего текущего предела (для строки «ведущий дал ещё N попыток»). */
export const latestLeadReset = (work: WorkFacts) => {
  const r = work.leadRecovery?.resets.at(-1);
  return r && r.by === 'lead' && r.epoch === epochOf(work) ? r : undefined;
};

/** Почему ведущий держит выдачу работы (`policy.recovery`). */
export type LeadHold =
  | { kind: 'diagnosis-required'; failures: string[] }
  | { kind: 'replan'; diagnosis: LeadDiagnosis }
  | { kind: 'contradiction'; diagnosis: LeadDiagnosis };

/**
 * Удержание выдачи правилом восстановления. Эпизод восстановления свойства
 * ведёт работу сам (его разбор и есть диагностика). Разбор `split` держит
 * работу до перепланирования (согласована другая постановка), `contradiction`
 * — до решения человека (сброс оператора или новая постановка). Засчитанных
 * отказов без решения `diagnoseAfter` и больше, а попытки ещё есть —
 * следующей попытки нет без разбора; на исчерпании действует правило сброса.
 */
export function leadHold(
  work: WorkFacts,
  attempts: readonly AttemptFacts[],
  policy: RecoveryPolicy,
  maxAttempts: number,
): LeadHold | undefined {
  if (!policy.enabled) return undefined;
  if (work.status === 'done' || work.status === 'cancelled') return undefined;
  if (work.recovery && work.recovery.status !== 'closed') return undefined;
  const open = openDecision(work);
  if (open)
    return open.cause === 'split'
      ? { kind: 'replan', diagnosis: open }
      : { kind: 'contradiction', diagnosis: open };
  const pending = pendingFailures(work, attempts);
  // Тот же дефект дважды подряд — разбор до следующей попытки при любом
  // `diagnoseAfter` (alpha.71): третье продолжение того же патча не выдаётся.
  const repeated = repeatedDefect(work, attempts);
  // Время и зависание — известные технические причины (alpha.71, E2): один
  // такой отказ harness повторяет сам, разбора он не требует. Второй подряд
  // (ревью D/E MEDIUM-3, при любой метке активности) — уже не случайность:
  // зависание исполнителя разбирает ведущий, как прочие дефекты.
  const byId = new Map(attempts.map((a) => [a.id, a]));
  const hang = (id: string | undefined) => {
    const kind = id === undefined ? undefined : byId.get(id)?.failureKind;
    return kind === 'timeout' || kind === 'stalled';
  };
  const hangTwice = pending.some((id, i) => i > 0 && hang(id) && hang(pending[i - 1]));
  const defects = pending.filter((id) => !hang(id));
  if (
    (defects.length >= policy.diagnoseAfter ||
      hangTwice ||
      (!policy.thin && repeated && pending.includes(repeated.runs[1]))) &&
    work.attempt < maxAttempts
  )
    return { kind: 'diagnosis-required', failures: pending };
  return undefined;
}

/** Ход по исчерпанным попыткам: ведущий разбирает или сбрасывает сам, иначе — человек. */
export type ExhaustedStep =
  | { actor: 'lead'; step: 'diagnose'; failures: string[] }
  | { actor: 'lead'; step: 'reset'; diagnosis: LeadDiagnosis; index: number; cap: number }
  | { actor: 'lead'; step: 'replan'; diagnosis: LeadDiagnosis }
  | {
      actor: 'user';
      why: 'mode' | 'cap' | 'cause' | 'repeated' | 'nothing' | 'budget';
      diagnosis?: LeadDiagnosis;
    };

/**
 * Кто ходит по исчерпанным попыткам. Ведущий — только при правиле `lead`, с
 * оставшимися сбросами и без исчерпанного бюджета расходов: нет свежего
 * разбора последнего отказа — разобрать; есть технический (покрытие,
 * подход, другое с гипотезой), ещё не использованный для сброса — дать новый
 * предел; `split` — перепланировать. Иначе — человек, как прежде.
 */
export function exhaustedStep(
  work: WorkFacts,
  attempts: readonly AttemptFacts[],
  policy: RecoveryPolicy,
  budgetHeld = false,
): ExhaustedStep {
  if (!policy.enabled) return { actor: 'user', why: 'mode' };
  if (budgetHeld) return { actor: 'user', why: 'budget' };
  const used = leadResetsUsed(work);
  if (used >= policy.leadResets) return { actor: 'user', why: 'cap' };
  // Противоречие или разделение, ещё не решённое, — прежде любого разбора
  // и сброса (ревью alpha.78 HIGH-1).
  const open = openDecision(work);
  if (open?.cause === 'contradiction') return { actor: 'user', why: 'cause', diagnosis: open };
  if (open?.cause === 'split') return { actor: 'lead', step: 'replan', diagnosis: open };
  const fresh = freshDiagnosis(work, attempts);
  if (!fresh) {
    const pending = pendingFailures(work, attempts);
    if (pending.length) return { actor: 'lead', step: 'diagnose', failures: pending };
    // Попытки съел предел незасчитанных отказов окружения: разбор окружения
    // с доказательством исправления — ход ведущего (alpha.71, P8-4(b)).
    const env = neutralFailuresExhausted(work) ? environmentFailures(work, attempts) : [];
    return env.length
      ? { actor: 'lead', step: 'diagnose', failures: env }
      : { actor: 'user', why: 'nothing' };
  }
  // Предел незасчитанных отказов съели отказы среды, закончившиеся ПОСЛЕ
  // разбора, который их не разбирал (P13b-2; ревью alpha.78 MEDIUM-1): ход
  // ведущего — новый разбор `environment` с доказательством исправления, а
  // не человек по прежнему разбору. Технический разбор, записанный после
  // них, сбрасывает сам (его гипотеза доходит до исполнителя).
  const env = neutralFailuresExhausted(work) ? environmentFailures(work, attempts) : [];
  const lastEnv = env.length ? attempts.find((a) => a.id === env.at(-1)) : undefined;
  if (
    env.length &&
    !env.some((id) => fresh.failures.includes(id)) &&
    (lastEnv?.finishedAt ?? '') > fresh.at
  )
    return { actor: 'lead', step: 'diagnose', failures: env };
  if ((work.leadRecovery?.resets ?? []).some((r) => r.diagnosis === fresh.id))
    return { actor: 'user', why: 'repeated', diagnosis: fresh };
  if (fresh.cause === 'split' && fresh.approvedDigest === work.approvedDigest)
    return { actor: 'lead', step: 'replan', diagnosis: fresh };
  // Разделение согласовано (другая постановка после разбора `split`): это
  // технический ход ведущего, и новый предел попыток по этому разбору даёт
  // он сам — в пределе `leadResets`, как по любому техническому разбору.
  const replanned = fresh.cause === 'split' && fresh.approvedDigest !== work.approvedDigest;
  if (!technicalCause(fresh, attempts) && !replanned)
    return { actor: 'user', why: 'cause', diagnosis: fresh };
  return {
    actor: 'lead',
    step: 'reset',
    diagnosis: fresh,
    index: used + 1,
    cap: policy.leadResets,
  };
}

/**
 * Ход восстановления ведущим одной записью для следующего шага (`nextAction`)
 * и корней цепочки (`chainRoots`): удержание выдачи и ход по исчерпанным
 * попыткам. Правило `user` — `undefined` (прежние шаги).
 */
export interface LeadRecoveryStep {
  hold?: LeadHold['kind'];
  exhausted?: { actor: 'lead'; step: 'diagnose' | 'reset' | 'replan' } | { actor: 'user' };
}

export function leadRecoveryStep(
  work: WorkFacts,
  attempts: readonly AttemptFacts[],
  policy: RecoveryPolicy,
  maxAttempts: number,
  budgetHeld = false,
): LeadRecoveryStep | undefined {
  if (!policy.enabled) return undefined;
  const hold = leadHold(work, attempts, policy, maxAttempts);
  const step = exhaustedStep(work, attempts, policy, budgetHeld);
  return {
    ...(hold ? { hold: hold.kind } : {}),
    exhausted: step.actor === 'lead' ? { actor: 'lead', step: step.step } : { actor: 'user' },
  };
}

/** Причина разбора простыми словами. */
export const causeText: Record<LeadDiagnosisCause, { ru: string; en: string }> = {
  coverage: { ru: 'слабое покрытие — добавить случаи', en: 'weak coverage — add cases' },
  approach: { ru: 'неверный подход — новая гипотеза', en: 'wrong approach — a new hypothesis' },
  split: { ru: 'задача велика — разделить', en: 'the task is too big — split it' },
  contradiction: {
    ru: 'противоречивое обещание — решение человека',
    en: 'contradictory promise — a human decision',
  },
  environment: { ru: 'окружение', en: 'the environment' },
  other: { ru: 'другое', en: 'other' },
};

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** «ведущий дал ещё N попыток (сброс K из M): причина …; гипотеза …». */
export function leadResetLine(work: WorkFacts): { ru: string; en: string } | undefined {
  const r = latestLeadReset(work);
  if (!r) return undefined;
  const d = work.leadRecovery?.diagnoses.find((x) => x.id === r.diagnosis);
  const cause = d ? causeText[d.cause] : undefined;
  const hyp = d?.hypothesis ? clip(d.hypothesis, 200) : undefined;
  return {
    ru: `ведущий дал ещё ${r.granted} ${r.granted % 10 === 1 && r.granted % 100 !== 11 ? 'попытку' : r.granted % 10 >= 2 && r.granted % 10 <= 4 && (r.granted % 100 < 12 || r.granted % 100 > 14) ? 'попытки' : 'попыток'} (сброс ${r.index ?? '?'} из ${r.cap ?? '?'})${cause ? `: причина — ${cause.ru}` : ''}${hyp ? `; гипотеза — ${hyp}` : ''}`,
    en: `the lead granted ${r.granted} more attempt${r.granted === 1 ? '' : 's'} (reset ${r.index ?? '?'} of ${r.cap ?? '?'})${cause ? `: cause — ${cause.en}` : ''}${hyp ? `; hypothesis — ${hyp}` : ''}`,
  };
}
