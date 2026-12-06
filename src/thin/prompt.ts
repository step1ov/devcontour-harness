// Запросы writer тонкого режима (alpha.73). Новая сессия получает обычный
// запрос работы (`prompt()`) и короткое правило тонкого режима; продолжение
// — только то, что изменилось с прошлой сдачи: причину отказа, хвосты
// проверок, открытые находки с ID controller и новые ответы. Сводка сдачи —
// для новой сессии вместо утраченной (переполнение, потерянная сессия).

import { pinnedBytes, type ContextSnapshot } from '../contracts/index.ts';
import { findingsText } from '../engine/prompt.ts';
import { scopePathList } from '../engine/scope.ts';
import type { CodeReviewHistory, WorkOrder } from '../contracts/index.ts';
import { droppedOutputsWriterText } from '../verification/gate-outputs.ts';
import { SAFE_DEFAULT_TEXT } from '../control/safe-default.ts';

/** Правило тонкого режима в запросе новой сессии. */
export const THIN_WRITER_TEXT =
  'Thin mode: this is the one writer session for the whole work order, and it will be resumed with the controller findings if a handover is rejected. Work like a developer in this worktree: run the gates listed above yourself (the exact commands; only these), fix what fails and repeat until they pass, then hand back (completed=true). The harness commits your worktree, merges it into the current target on a clean checkout (untracked and ignored files such as build output do not travel), reruns these gates there and asks one independent review. Do not switch branches or rewrite history.';

/**
 * Исправление выпуска добавило настройку не везде (alpha.83): писатель
 * обновляет каждое место, где она живёт. С alpha.86 — только места,
 * которые выпуск вправе менять: compose и файлы выкладки — лишь там, где
 * постановка это разрешает; запретные постановкой места и защищённые пути
 * (конфигурация harness в том числе) не правятся — об этом последнее
 * сообщение хода или вопрос; безопасное умолчание — `SAFE_DEFAULT_TEXT`.
 */
export const RELEASE_FIX_SETTING_TEXT =
  'When your fix adds or changes a setting (an environment variable, a config key, a flag or a default), update in the same handover every place it lives that this release may change: the environment example, the config schema and its validation, the docs and the tests, and compose or deploy files only where the brief allows changes to them. Never edit a place that the brief forbids (for example the deploy infrastructure) or a protected path (the harness configuration under .harness/ included): if a setting would need such a place, prefer a fix without the new setting, or make it optional with a safe default so that the release works without it there, and say so in your final message (or ask the owner if it is a product question). ' +
  SAFE_DEFAULT_TEXT +
  ' The release review checks every place the release may change.';

/**
 * Правило потока solo (alpha.79) в запросе новой сессии вместо
 * `THIN_WRITER_TEXT`: ревью сдачи нет, тяжёлые наборы исполнитель гоняет сам.
 * `thread` — сессия нити репозитория (весь выпуск), иначе — своя у работы
 * (нить занята другой работой). `heavy` — прочие gates репозитория с
 * командами (замаскированными). `sensitive` — чувствительная метка работы
 * (alpha.81): её сдача проходит независимое ревью, как в потоке works.
 * `releaseFix` — работа-исправление выпуска (alpha.82): дешёвые gates
 * репозитория вне поручения, которые сдача исполнит; их нет в `heavy`; с
 * alpha.83 — и правило «настройку — во все места» (`RELEASE_FIX_SETTING_TEXT`).
 */
export function soloWriterText(
  thread: boolean,
  heavy: readonly { id: string; command: readonly string[] }[],
  sensitive?: string,
  releaseFix?: readonly { id: string; command: readonly string[] }[],
  /** Правило «настройку — во все места» (alpha.83); по умолчанию — у `releaseFix`. */
  settingNote: boolean = releaseFix !== undefined,
): string {
  const commands = (gates: readonly { id: string; command: readonly string[] }[]) =>
    gates
      .map((g) => `${g.id}: ${g.command.join(' ')}`)
      .join('; ')
      .slice(0, 3000);
  return [
    thread
      ? 'Solo flow: you own the whole release in this repository. This is the one writer session for it: it is resumed after a rejected handover and again for every later work order of this release in this repository (release-review fixes included), in this same worktree.'
      : 'Solo flow: this is the one writer session for this work order; it is resumed with the reason if a handover is rejected.',
    `Your attempt environment has real services: ports, the compose project and test secrets (read HARNESS_ATTEMPT_ENV_FILE). Work like a developer in this worktree: run the gates listed above yourself (the exact commands), and before you hand back also run the heavy suites that your change touches (end-to-end, browser, full integration) yourself and fix what fails. The harness commits your worktree, merges it into the current target on a clean checkout (untracked and ignored files such as build output do not travel), reruns the gates listed above there and ${sensitive ? `asks an independent review of the handover (this work order is labelled "${sensitive}": sensitive works are reviewed at every handover, also in the solo flow); the full gates and the release review still run once, at release` : 'accepts without a review of the handover; the full gates and the independent review run once, at release'}. If your change touches the definition of another gate (its runner config such as playwright.config.ts, a --config file it names, or the package.json script it runs), the harness also runs that gate at the handover, and its failure comes back to you with its tail.${releaseFix ? ' The release review of this release has already run, so this handover counts as a release fix: at it the harness also runs every cheap check of this repository that your gates do not cover and that applies to your change' + (releaseFix.length ? ` (${commands(releaseFix)})` : '') + '; run them yourself too before you hand back, and fix what fails.' : ''}${settingNote ? ' ' + RELEASE_FIX_SETTING_TEXT : ''} Hand back (completed=true) only when your gates and the heavy suites you ran pass. Do not switch branches or rewrite history.`,
    heavy.length
      ? 'Other checks of this repository (heavy suites; run the ones your change touches): ' +
        commands(heavy)
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Исправление находки — по классу (alpha.84, поток pair): тот же дефект в
 * других местах выпуска следующий раунд ревью выпуска найдёт снова.
 */
export const PAIR_SAME_CLASS_TEXT =
  'For every finding, fix the defect by class, not only at the cited line: find the same class of defect everywhere else in the code this release adds or changes (other changed files, routes, settings, tables and places of the same kind) and fix each instance in this handover. Do not change code that the release did not touch to fix a class: such instances are not part of this order. A test you weaken, skip or bypass with a fallback does not fix a finding.';

/**
 * Рамки постановки в поручении исправлений (alpha.85): исправление, которое
 * их нарушает, — само блокирующая находка следующего раунда.
 */
export const RELEASE_FRAME_FIX_TEXT =
  'Keep to the frame conditions of the release brief: do not touch the areas it says not to touch, keep existing sections and behaviour working as before, and keep its done-when checks green (run them in a plain checkout). A fix that breaks a frame condition is itself a blocking finding of the next release round.';

/**
 * Правило потока pair (alpha.84) в запросе новой сессии: нить solo, но сдача
 * — коммит и слияние без gates и без ревью сдачи; полный прогон gates и
 * ревью — у раунда выпуска, его находки приходят в эту же сессию.
 * `heavy` — прочие gates репозитория с командами (замаскированными);
 * `settingNote` — правило «настройку — во все места» (исправление выпуска).
 */
export function pairWriterText(
  thread: boolean,
  heavy: readonly { id: string; command: readonly string[] }[],
  settingNote = false,
): string {
  return [
    thread
      ? 'Pair flow: you own the whole release in this repository. This is the one writer session for it: it is resumed with the findings of every release review round, in this same worktree.'
      : 'Pair flow: this is the one writer session for this work order; it is resumed with the reason if a handover is rejected.',
    'Your attempt environment has real services: ports, the compose project and test secrets (read HARNESS_ATTEMPT_ENV_FILE). Work like a developer in this worktree: run the gates listed above yourself (the exact commands), and before you hand back also run the heavy suites that your change touches (end-to-end, browser, full integration) yourself and fix what fails. The harness does not rerun any gate at the handover and does not review it: it commits your worktree and merges it into the current target on a clean checkout (untracked and ignored files such as build output do not travel). The full gates and the independent release review run once, on the merged target, and their findings come back to this session. A test you weaken, skip or bypass with a fallback, a setting that silently falls back to a standard port, a default host or a default service, and untrusted input that is not decoded and validated are blocking findings there.' +
      (settingNote ? ' ' + RELEASE_FIX_SETTING_TEXT : '') +
      ' Hand back (completed=true) only when your gates and the heavy suites you ran pass. Do not switch branches or rewrite history.',
    heavy.length
      ? 'Other checks of this repository (heavy suites; run the ones your change touches): ' +
        heavy
          .map((g) => `${g.id}: ${g.command.join(' ')}`)
          .join('; ')
          .slice(0, 3000)
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const list = (items: readonly string[]) => items.map((x, i) => `${i + 1}. ${x}`).join('\n');

/** Постановка работы целиком, коротко: для продолжения сессии новой работой нити. */
export function orderText(order: WorkOrder): string {
  return [
    `Work order ${order.id}: ${order.title}`,
    'Goal:\n' + order.goal.slice(0, 8000),
    'Acceptance criteria:\n' + list(order.acceptance),
    'Write scope: ' + order.writeScope.join(', '),
    order.gates?.length ? 'Gates: ' + order.gates.join(', ') : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Разница постановок (alpha.79): что изменилось с прошлой сессии — название,
 * цель, критерии, область записи, gates. Прежняя постановка не записана —
 * нынешняя целиком.
 */
export function orderDiffText(previous: WorkOrder | undefined, order: WorkOrder): string {
  const head = 'The work order changed since your last turn';
  if (!previous)
    return `${head} (the earlier version is not on record). The current work order:\n\n${orderText(order)}`;
  const parts: string[] = [];
  if (previous.title !== order.title) parts.push(`Title: "${previous.title}" → "${order.title}"`);
  if (previous.goal !== order.goal) parts.push('Goal (now):\n' + order.goal.slice(0, 8000));
  const added = order.acceptance.filter((c) => !previous.acceptance.includes(c));
  const removed = previous.acceptance.filter((c) => !order.acceptance.includes(c));
  if (added.length) parts.push('Acceptance criteria added:\n' + list(added));
  if (removed.length) parts.push('Acceptance criteria removed:\n' + list(removed));
  const same = (a: readonly string[] = [], b: readonly string[] = []) =>
    a.length === b.length && a.every((x, i) => x === b[i]);
  if (!same(previous.writeScope, order.writeScope))
    parts.push(`Write scope: ${previous.writeScope.join(', ')} → ${order.writeScope.join(', ')}`);
  if (!same(previous.gates, order.gates))
    parts.push(
      `Gates: ${(previous.gates ?? ['all']).join(', ')} → ${(order.gates ?? ['all']).join(', ')}`,
    );
  if (!same(previous.regressionGates, order.regressionGates))
    parts.push(
      `Regression gates: ${(previous.regressionGates ?? ['none']).join(', ')} → ${(order.regressionGates ?? ['none']).join(', ')}`,
    );
  return parts.length
    ? `${head} (a new approved revision, for example with the owner's answers). What changed:\n\n${parts.join('\n\n')}\n\nWork to the order as it is now; the full current acceptance criteria:\n${list(order.acceptance)}`
    : `${head}: it was approved again with no change to its title, goal, criteria, write scope or gates. Continue to the same order.`;
}

/**
 * Продолжение сессии следующей работой (alpha.79, нить solo): прошлая
 * работа принята и слита в цель, дерево переключено на ветку новой работы.
 * `full` — полный запрос новой работы (постановка, gates, заметки, формат
 * ответа), как у новой сессии.
 */
export function nextWorkPrompt(p: {
  previousWorkId: string;
  sameWork: boolean;
  diff?: string;
  full: string;
}): string {
  return [
    p.sameWork
      ? `Your previous handover of work order ${p.previousWorkId} was accepted and merged into the target. The order was reopened with a new revision; this worktree is on its branch at the current target, so your accepted work is already in it.`
      : `Your previous work order ${p.previousWorkId} was accepted and merged into the target. This worktree is now on a new branch for the next work order of this release, started at the current target, so your accepted work is already in it; files outside git (dependencies, build output) are as you left them.`,
    p.diff ?? '',
    ENV_CHANGED_TEXT,
    'The next work order follows in full. Implement it in this worktree, run its gates (and the heavy suites your change touches) until they pass, then hand back with its JSON response format (completed=true).',
    p.full,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Текст ответов на вопросы исполнителя из закреплённого контекста (`input/<id>.md`). */
export function answersText(context: ContextSnapshot | undefined, only?: string): string {
  const files = (context?.sources ?? []).flatMap((s) =>
    s.files.filter(
      (f) =>
        f.path.startsWith('input/') &&
        f.path.endsWith('.md') &&
        (only === undefined || f.path === `input/${only}.md`),
    ),
  );
  return files.length
    ? 'Answers to your questions (owner or lead):\n\n' +
        files.map((f) => pinnedBytes(f).toString('utf8')).join('\n\n')
    : '';
}

/** Что изменилось с прошлой сдачи: общая часть продолжения и сводки сдачи. */
export interface ThinDelta {
  /** Причина отказа прошлой сдачи (текст отказа попытки). */
  reason?: string;
  /** Прошлая сдача не отклонена, а не завершилась (незасчитанная остановка). */
  stopped?: boolean;
  /** Только ответ, с которым выдана эта сдача (новый); нет — ответов нет. */
  answer?: string;
  /** Блок провала gates прошлой сдачи (`gateFeedback`, его пределы). */
  feedback?: string;
  /** Упавшие регрессионные gates засчитанной сдачи: ревью её одобрило (alpha.76). */
  regressed?: string[];
  /** Эта сдача — не прошлая: после неё был незасчитанный отказ. */
  regressedEarlier?: boolean;
  findings?: CodeReviewHistory;
  context?: ContextSnapshot;
  /** Цель слита в дерево работы перед сдачей; `conflicts` — файлы с конфликтом. */
  merged?: { conflicts: string[] };
  /** Подготовка окружения в дереве упала до вызова (хвост отказа). */
  setupError?: string;
  /**
   * Прошлая сдача отклонена только областью (R1): пути, которые надо убрать
   * или вернуть, и база работы; gates и ревью не исполнялись.
   */
  scope?: { paths: string[]; base: string };
  /** Разбор ведущего после прошлой сессии (`leadDiagnosisNote`, R4). */
  diagnosis?: string;
  /** Новые файлы прошлой сдачи, убранные из кандидата как выходы gates (P11-5). */
  dropped?: string[];
  /** Постановка изменилась с прошлой сессии (`orderDiffText`, alpha.79). */
  order?: string;
}

/**
 * Регрессионные gates поручения (alpha.76, R3): чужие сценарии цели, harness
 * исполняет их после одобренного ревью; writer их не гоняет.
 */
export function regressionGatesText(ids: readonly string[]): string {
  return `Regression gates of this order: ${ids.join(', ')}. They check suites of other works on the target that this work must not break. They are not yours to run: the harness runs them on the merge in the profile's gate order — those after your last gate run after the review approves, before accepting; a failure comes back to you with its output.`;
}

/** Reviewer тонкого режима: регрессионные gates — у harness после одобрения. */
export function regressionReviewText(ids: readonly string[]): string {
  return `The harness runs the regression gates ${ids.join(', ')} after approval, before merging; they are not part of this review.`;
}

/**
 * Засчитанная сдача одобрена ревью и упала на регрессионных gates: прошлая
 * или, если после неё был незасчитанный отказ, более ранняя (`earlier`).
 */
export function regressedText(ids: readonly string[], earlier = false): string {
  const which = earlier ? 'an earlier handover' : 'the previous handover';
  return `The review approved ${which}, but the regression gates ${ids.join(', ')} failed after it: your change breaks a suite of another work. Fix that within the write scope; you may rerun the failing cases alone to reproduce. The next handover runs your gates and a new review again.`;
}

/** Подготовка окружения упала на файлах дерева работы: исполнитель их чинит. */
export function setupText(tail: string): string {
  return `The environment setup in this worktree (dependency store, prepare steps or lifecycle) failed before your turn, most likely because of files in this tree (for example a conflicted manifest): ${tail.slice(-2000)}. Fix those files first, then rerun your gates.`;
}

/** Окружение попытки — новое на каждой сдаче (M1). */
export const ENV_CHANGED_TEXT =
  'This handover runs in a new attempt environment: ports, the compose project name, test secrets and HARNESS_ATTEMPT_ENV_FILE may have changed. Read them again from the environment; never reuse values from earlier turns.';

/** Что сказать исполнителю о слиянии цели в его дерево. */
export function mergeText(m: { conflicts: string[] }): string {
  return m.conflicts.length
    ? `The target branch moved; the harness merged it into this worktree and the merge has conflicts in: ${m.conflicts.join(', ')}. Resolve them by editing these files only (keep both intents) and make sure no conflict markers remain; do not run git add, commit or merge — the harness concludes the merge when you hand back. Rerun your gates, then hand back.`
    : 'The target branch moved; the harness merged it into this worktree cleanly. Rerun your gates on the merged tree.';
}

/** Отказ только областью: какие пути убрать или вернуть (R1). */
export function scopeText(s: { paths: string[]; base: string }): string {
  return `The handover was rejected only because it changes files outside the work order's write scope (or protected files); the gates and the review did not run. Drop exactly these paths from your work: ${scopePathList(s.paths)}. Delete the ones you added (outputs of your own check runs included) and restore the ones you changed to the work base (git checkout ${s.base} -- <path>); do not rewrite history.`;
}

/** Последняя строка продолжения после отказа только областью: gates заново не нужны. */
export const SCOPE_ONLY_TEXT =
  'You do not need to rerun the gates for this: rerun them if code inside the write scope uses any removed path. Then hand back with the same JSON response format (completed=true).';

/**
 * Отказ только областью, и других поводов гонять gates заново нет: ни
 * открытых находок, ни провала gates, ни ответа, слияния, отказа подготовки
 * или разбора ведущего.
 */
const scopeOnly = (d: ThinDelta) =>
  d.scope &&
  !d.order &&
  !d.merged &&
  !d.setupError &&
  !d.answer &&
  !d.diagnosis &&
  !d.feedback &&
  !d.findings?.findings.some((f) => f.status === 'open');

const deltaParts = (d: ThinDelta) => [
  d.reason
    ? `${d.stopped ? 'The previous handover did not complete' : 'The previous handover was rejected'}: ${d.reason.slice(0, 2000)}`
    : '',
  d.order ?? '',
  d.scope ? scopeText(d.scope) : '',
  d.diagnosis ?? '',
  d.dropped?.length ? droppedOutputsWriterText(d.dropped) : '',
  d.feedback ?? '',
  d.regressed?.length ? regressedText(d.regressed, d.regressedEarlier) : '',
  findingsText(d.findings, false),
  d.answer ? answersText(d.context, d.answer) : '',
  d.merged ? mergeText(d.merged) : '',
  d.setupError ? setupText(d.setupError) : '',
];

/** Запрос продолжения той же сессии. */
export function resumePrompt(d: ThinDelta): string {
  return [
    d.stopped
      ? 'Your previous handover did not complete. Everything you did before is still in this worktree.'
      : 'The harness checked your handover and it did not pass. Everything you did before is still in this worktree.',
    ...deltaParts(d),
    ENV_CHANGED_TEXT,
    scopeOnly(d)
      ? SCOPE_ONLY_TEXT
      : 'Fix every point above, rerun your gates in this worktree until they pass, then hand back with the same JSON response format (completed=true).',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Сводка сдачи для новой сессии вместо утраченной: что уже сделано в дереве. */
export function handoverSummary(
  d: ThinDelta & { commits: string; diffStat: string; why: string },
): string {
  return [
    `Handover summary: an earlier writer session on this work order is no longer available (${d.why}). Its work is in this worktree; continue from it instead of starting over.`,
    d.commits ? 'Commits since the target base:\n' + d.commits.slice(0, 4000) : '',
    d.diffStat
      ? 'Changes against the target base (git diff --stat):\n' + d.diffStat.slice(0, 4000)
      : '',
    ...deltaParts(d),
  ]
    .filter(Boolean)
    .join('\n\n');
}
