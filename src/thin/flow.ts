// Поток сдачи тонкого режима (alpha.73). Сдача — одна попытка:
//   1. дерево работы (одно на все сдачи) и окружение в нём;
//   2. writer: новая сессия на первой сдаче, продолжение — на следующих (и
//      после разбора ведущего — с его текстом, R4);
//   3. коммит дерева — кандидат;
//   4. дерево интеграции: чистый checkout цели + слияние кандидата;
//   5. свои gates поручения, проверки потребителей, требования, одно ревью,
//      затем регрессионные gates (`regressionGates`, alpha.76) — только после
//      одобрения: отказ ревью возвращает сдачу writer без них;
//   6. CAS цели под замком интеграции репозитория. Цель сдвинулась — проверка
//      заново один раз; ещё раз — незасчитанный повтор следующей сдачей без writer.
// Отказ — обычный отказ попытки (те же записи, фаза integration): следующая
// сдача продолжит ту же сессию с находками. Принятие убирает дерево работы
// и её сессии.
//
// Поток solo (alpha.79, `thinFlow: solo`): на шаге 5 ревью сдачи нет (и
// регрессионных gates — их отклоняет validate), кроме чувствительной работы
// (`handoverReviewOn`, alpha.81): её сдача проходит ревью, как в works; у
// исправления выпуска (alpha.83) — нет при любых метках. Принятие дерево и сессии не
// убирает — их продолжает следующая работа репозитория в выпуске (`thread.ts`).
//
// Поток pair (alpha.84, `thinFlow: pair`): нить solo, но на шаге 5 нет ни
// gates, ни ревью сдачи при любых метках (`handoverGatesOn`,
// `handoverReviewOn`): коммит, слияние на чистом checkout, требования и CAS.

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  codeReviewHistory,
  codeReviewScope,
  implementationResultSchema,
  inputPolicyOf,
  INPUT_LIMITS,
  TaskFailure,
  uncountedStop,
  type AttemptState,
  type RuntimeRequest,
  regressionAfterReview,
  handoverGatesOn,
  handoverReviewOn,
  pairFlowOn,
  sensitiveLabelOf,
  soloFlowOn,
} from '../contracts/index.ts';
import { gateFeedback } from '../engine/gate-feedback.ts';
import { releaseFixMark, releaseFixWork } from '../engine/release-fix.ts';
import { countedFailure } from '../projections/lead-recovery.ts';
import { evaluateInput, normalizeImplementation } from '../engine/input-policy.ts';
import { attemptSecretsNote, leadDiagnosisNote, prompt } from '../engine/prompt.ts';
import { git } from '../environment/process.ts';
import { redactDeep } from '../environment/redaction.ts';
import { scopeRejectedPaths } from '../engine/scope.ts';
import { orderedScope } from '../verification/gate-scope.ts';
import { droppedGateOutputs, gateOutputPaths } from '../verification/gate-outputs.ts';
import { generatorNote, selectGenerators } from '../verification/generators.ts';
import { writerDependenciesNote, writerDependencyGates } from '../verification/gates.ts';
import type { ThinHandover, ThinKit } from './kit.ts';
import {
  handoverSummary,
  mergeText,
  nextWorkPrompt,
  orderDiffText,
  setupText,
  regressionGatesText,
  pairWriterText,
  resumePrompt,
  soloWriterText,
  THIN_WRITER_TEXT,
  type ThinDelta,
} from './prompt.ts';
import { thinEnvironment, thinGate } from './rerun.ts';
import {
  diagnosisSince,
  intervention,
  lostSession,
  orderChange,
  planSession,
  recordOrder,
  sessionHome,
} from './session.ts';
import {
  applicableCheap,
  cheapGate,
  configChangedGates,
  configGateStage,
  releaseFixCandidates,
  releaseFixGates,
  releaseFixHandover,
  releaseFixStage,
} from './config-gates.ts';
import { chooseTree, threadTree, withTreeLock, workTree, type ThinTree } from './thread.ts';
import {
  commitWork,
  conflictMarkerFiles,
  ensureThreadTree,
  ensureWorkTree,
  integrationTree,
  mergeBase,
  mergeTarget,
  releaseTree,
} from './tree.ts';

const text = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Метка первого конфликта слияния при проверке: незасчитанный повтор (M4). */
export const MERGE_REQUEUE = 'MERGE_CONFLICT_REQUEUE';
type Gates = ThinHandover['repo']['gates'];

/** Вызов writer сдачи: новая сессия или продолжение; потерянная — одна новая со сводкой. */
async function writer(
  kit: ThinKit,
  h: ThinHandover,
  attempt: AttemptState,
  tree: string,
  /** Дерево сдачи: своё у работы или нить solo репозитория (сессии CLI). */
  t: ThinTree,
  /** Свои gates работы: их writer видит и гоняет сам. */
  gates: Gates,
  /** Регрессионные gates: harness исполняет их после ревью, writer — нет. */
  regression: string[],
  /** Слияние текущей цели в дерево работы перед этой сдачей; конфликт — файлы. */
  merged?: { conflicts: string[] },
  /** Подготовка окружения в дереве прошлых сдач упала (H-B): исполнитель чинит файлы. */
  setupError?: string,
) {
  const { work, repo, base, artifacts, signal, context } = h;
  const execution = kit.environment(attempt, 'candidate', tree);
  // Зависимости в дереве работы и самопроверка — как в облегчённом режиме:
  // исполнитель сам гоняет проверки поручения.
  const dependencies = await kit.writerDependencies(
    attempt,
    repo,
    tree,
    base,
    repo.writerDependencies === false ? [] : writerDependencyGates(gates),
    join(artifacts, 'candidate', 'writer-dependencies'),
    signal,
    execution,
    true,
  );
  await kit.prepareSelfCheck(attempt, repo, join(artifacts, 'self-check'));
  const history = kit.history(attempt);
  const previous = history.filter((a) => a.id !== attempt.id).at(-1);
  // Провал gates — только прошлого засчитанного отказа и только если это
  // провал gate; не через сброс попыток.
  const resetAt = work.leadRecovery?.resets.at(-1)?.at;
  const counted = history
    .filter((a) => a.id !== attempt.id && countedFailure(a) && (!resetAt || a.startedAt > resetAt))
    .at(-1);
  const failedGates = counted?.failureKind === 'gate' ? counted : undefined;
  const findings = (await kit.reviewProtocol(attempt.reviewer))
    ? kit.engine.read((v) =>
        codeReviewHistory(
          v.attempts(work.id),
          codeReviewScope(repo.id, work.id),
          v.work(work.id)?.codeReviewDecisions,
        ),
      )
    : undefined;
  const feedback = failedGates
    ? (await gateFeedback(failedGates, execution.redact).catch(() => undefined))?.text
    : undefined;
  // Отказ только областью (R1): пути и база работы — убрать или вернуть их.
  const outside =
    previous?.failureKind === 'scope-violation' ? scopeRejectedPaths(previous.error) : undefined;
  // Новые файлы прошлой сдачи, которые harness не взял в кандидата как выходы gates.
  const dropped = previous ? await droppedGateOutputs(join(dirname(artifacts), previous.id)) : [];
  // Постановка с прошлой сессии (alpha.79): та же работа с новой редакцией —
  // разница; другая работа нити или принятая редакция — новая постановка.
  const change = await orderChange(kit, attempt, work, artifacts, t);
  const delta: ThinDelta = {
    ...(change?.kind === 'changed' ? { order: orderDiffText(change.previous, work.order) } : {}),
    ...(previous?.error ? { reason: previous.error } : {}),
    ...(dropped.length ? { dropped } : {}),
    ...(outside
      ? {
          scope: {
            paths: outside,
            base: await mergeBase(tree, base, 'HEAD').catch(() => base),
          },
        }
      : {}),
    ...(previous &&
    (uncountedStop(previous) ||
      previous.blocked ||
      previous.failureKind === 'environment' ||
      previous.failureKind === 'stalled')
      ? { stopped: true }
      : {}),
    ...(attempt.input ? { answer: attempt.input.requestId } : {}),
    ...(feedback ? { feedback } : {}),
    ...regressionDelta(failedGates, previous),
    ...(findings ? { findings } : {}),
    ...(context ? { context } : {}),
    ...(merged ? { merged } : {}),
    ...(setupError ? { setupError } : {}),
  };
  // Правило solo; работа-исправление выпуска (alpha.82) узнаёт дешёвые
  // gates, которые её сдача исполнит сверх поручения.
  const soloText = () => {
    const shown = (g: Gates[number]) => ({
      id: g.id,
      command: g.command.map((a) => execution.redact(a)),
    });
    const others = repo.gates.filter((g) => !gates.some((x) => x.id === g.id));
    const fix = kit.engine.read((v) => releaseFixHandover(v));
    // Дешёвый gate с тем же запуском, что gate поручения, не повторяется
    // (alpha.83). Здесь — со всеми gates поручения: какие из них окажутся
    // неприменимыми, решит только сдача, а текст — лишь подсказка исполнителю
    // (сама сдача сверяет с исполненными, ревью alpha.83 B3).
    const cheap = fix ? releaseFixCandidates(repo.gates, gates).candidates : [];
    // Ревью сдачи — по тому же правилу, что на шаге 5 (alpha.83): у
    // исправления выпуска метка его не включает, и текст о нём молчит.
    const reviewed = handoverReviewOn(
      kit.policy,
      work.order.labels,
      kit.engine.read((v) => releaseFixWork(v, work.id)),
    );
    return soloWriterText(
      t.thread,
      others.filter((g) => !fix || !cheapGate(g)).map(shown),
      reviewed ? sensitiveLabelOf(kit.policy.review.passes, work.order.labels) : undefined,
      fix ? cheap.map(shown) : undefined,
      // «Настройку — во все места» — по записанному признаку (alpha.83), как
      // решение о ревью; без записи регистрации — по раунду выпуска.
      kit.engine.read((v) => releaseFixMark(v, work.id)) ?? fix,
    );
  };
  // Поток pair (alpha.84): gates и ревью сдачи нет — о дешёвых gates
  // исправления и gates изменённой конфигурации текст молчит.
  const pairText = () =>
    pairWriterText(
      t.thread,
      repo.gates
        .filter((g) => !gates.some((x) => x.id === g.id))
        .map((g) => ({ id: g.id, command: g.command.map((a) => execution.redact(a)) })),
      kit.engine.read((v) => releaseFixMark(v, work.id)) ??
        kit.engine.read((v) => releaseFixHandover(v)),
    );
  const full = prompt({
    work,
    attempt,
    history,
    ...(context ? { context } : {}),
    // Команды gates — с маской окружения: значения секретов в запрос не попадают.
    gates: gates.map((g) => ({
      id: g.id,
      command: g.command.map((a) => execution.redact(a)),
      ...(g.cwd ? { cwd: g.cwd } : {}),
    })),
    inputPolicy: attempt.inputPolicy ?? inputPolicyOf(kit.policy),
    notes: [
      ...kit.notes(attempt, false),
      ...(await kit.hostNotes(work, attempt, false)),
      ...(dependencies ? [writerDependenciesNote(dependencies)] : []),
      ...(repo.generators?.length ? [generatorNote(repo.generators)!] : []),
      ...((names) => (names.length ? [attemptSecretsNote(names)] : []))(kit.secretNames(attempt)),
      ...kit.proposalNotes(work),
      pairFlowOn(kit.policy) ? pairText() : soloFlowOn(kit.policy) ? soloText() : THIN_WRITER_TEXT,
      ...(regression.length ? [regressionGatesText(regression)] : []),
      ...(merged ? [mergeText(merged)] : []),
      ...(setupError ? [setupText(setupError)] : []),
    ],
    ...(findings ? { findings } : {}),
    ...(feedback ? { feedback } : {}),
  });
  // Сводка того, что уже сделано в дереве: для новой сессии вместо утраченной.
  const summary = async (why: string) => {
    const from = await mergeBase(tree, base, 'HEAD').catch(() => base);
    return handoverSummary({
      ...delta,
      why,
      commits: await git(tree, 'log', '--oneline', `${from}..HEAD`).catch(() => ''),
      diffStat: await git(tree, 'diff', '--stat', from).catch(() => ''),
    });
  };
  const home = await sessionHome(t, attempt.runtime);
  const dir = join(artifacts, 'implementation');
  // Постановка этого вызова: по ней следующая сдача назовёт разницу.
  await recordOrder(artifacts, work.order);
  const record = (id: string, mode: 'fresh' | 'resumed' | 'fallback', reason?: string) =>
    kit.engine.recordWriterSession(attempt.id, attempt.token, {
      runtime: attempt.runtime,
      id,
      mode,
      ...(reason ? { reason } : {}),
      ...(work.approvedDigest ? { spec: work.approvedDigest } : {}),
    });
  // Сессия записывается до исхода вызова: ID claude задаёт harness, ID codex
  // приходит событием — и при отказе следующая сдача продолжит её.
  const invoke = (
    request: string,
    session: Extract<RuntimeRequest['session'], { kind: 'continue' }> | undefined,
    mode: 'fresh' | 'resumed' | 'fallback',
    reason?: string,
  ) => {
    const preset = !session && attempt.runtime === 'claude' ? randomUUID() : undefined;
    if (session) record(session.id, mode, reason);
    if (preset) record(preset, mode, reason);
    return kit.timed(
      attempt,
      mode === 'fallback' ? 'implementation-fallback' : 'implementation',
      () =>
        kit.call(
          kit.adapter(attempt.runtime),
          {
            task: 'implement',
            attempt,
            cwd: tree,
            dir: mode === 'fallback' ? dir + '-fallback' : dir,
            phase: 'candidate',
            prompt: request,
            home,
            ...(session ? { session } : {}),
            ...(preset ? { freshSessionId: preset } : {}),
            onSession: (id) => record(id, mode, reason),
          },
          signal,
        ),
    );
  };
  const plan = await planSession(kit, attempt, work, t);
  try {
    // Разбор ведущего после прошлой сессии — в продолжение той же сессии
    // (R4); новой сессии он приходит заметкой полного запроса.
    const lead = diagnosisSince(kit, attempt, work, t);
    return plan.kind === 'resume'
      ? await invoke(
          change?.kind === 'next'
            ? // Следующая работа нити solo (или принятая редакция этой):
              // полный запрос новой постановки в ту же сессию.
              nextWorkPrompt({
                previousWorkId: change.workId,
                sameWork: change.sameWork,
                ...(change.sameWork && change.previous
                  ? { diff: orderDiffText(change.previous, work.order) }
                  : {}),
                full,
              })
            : resumePrompt({ ...delta, ...(lead ? { diagnosis: leadDiagnosisNote(lead) } : {}) }),
          { kind: 'continue', id: plan.id },
          'resumed',
        )
      : await invoke(
          // Новая сессия над деревом прежних сдач — со сводкой того, что в нём.
          previous ? full + '\n\n' + (await summary(plan.reason ?? 'новая сессия')) : full,
          undefined,
          'fresh',
          plan.reason,
        );
  } catch (error) {
    // Переполнение контекста или потерянная сессия: один новый вызов в той
    // же попытке со сводкой сдачи; второй такой же — обычный отказ попытки.
    if (!lostSession(error)) throw error;
    const why = text(error).slice(0, 500);
    return invoke(full + '\n\n' + (await summary(why)), undefined, 'fallback', why);
  }
}

/**
 * Упавшие регрессионные gates засчитанной сдачи `counted` (её ревью
 * одобрило, alpha.76) для продолжения writer. Сдача не прошлая (после неё —
 * незасчитанный отказ: окружение, вопрос, прерывание) — «более ранняя».
 */
export function regressionDelta(
  counted: AttemptState | undefined,
  previous: AttemptState | undefined,
): Pick<ThinDelta, 'regressed' | 'regressedEarlier'> {
  const regressed = counted ? failedRegression(counted) : [];
  if (!regressed.length) return {};
  return { regressed, ...(counted !== previous ? { regressedEarlier: true } : {}) };
}

/**
 * Регрессионные gates попытки, чья последняя запись — провал ПОСЛЕ
 * одобренного ревью (ревью alpha.78 M1): регрессионный gate, который
 * профиль ставит раньше своего, исполняется до ревью, и его провал —
 * обычный провал gate, а не «ревью одобрило, но…».
 */
function failedRegression(a: AttemptState): string[] {
  const regression = new Set(a.regressionGates ?? []);
  const approved = a.evidence.findIndex((e) => e.kind === 'review' && e.passed);
  if (approved < 0) return [];
  const last = new Map<string, boolean>();
  for (const [i, e] of a.evidence.entries())
    if (i > approved && e.kind === 'test' && !e.consumer && regression.has(e.gate))
      last.set(e.gate, e.passed);
  return [...last].filter(([, passed]) => !passed).map(([gate]) => gate);
}

/**
 * Новые файлы под объявленными выходами gates (P11-5) остаются в дереве, но
 * не в кандидате; их пути — в `implementation/gate-outputs.json` попытки.
 */
function gateOutputs(h: ThinHandover) {
  const outputs = gateOutputPaths(h.repo.gates);
  const dropped = new Set<string>();
  return {
    outputs,
    dropped: (paths: string[]) => paths.forEach((p) => dropped.add(p)),
    record: async () => {
      if (!dropped.size) return;
      const dir = join(h.artifacts, 'implementation');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'gate-outputs.json'),
        JSON.stringify({ outputs: outputs.paths, dropped: [...dropped].sort() }, null, 2),
      );
    },
  };
}

/** Ответ writer → кандидат: разбор, коммит дерева, область, вопросы. */
async function candidateOf(
  kit: ThinKit,
  h: ThinHandover,
  attempt: AttemptState,
  tree: string,
  response: Awaited<ReturnType<ThinKit['call']>>,
) {
  const { work, repo, base, context } = h;
  const output = redactDeep(response.output, response.redact);
  const parsed = implementationResultSchema.safeParse(output);
  const normalized = parsed.success ? undefined : normalizeImplementation(output);
  if (!parsed.success && !normalized)
    throw new Error('Ответ исполнителя вне схемы: ' + parsed.error.issues[0]?.message);
  const data = parsed.success ? parsed.data : normalized!.output;
  kit.engine.heartbeat(attempt.id, attempt.token);
  const left = gateOutputs(h);
  let sha = await commitWork(tree, `${work.id}: ${work.order.title}`, left.outputs, left.dropped);
  const from = await mergeBase(tree, base, sha);
  const changedOf = async (to: string) =>
    (await git(tree, 'diff', '--no-renames', '--name-only', from, to)).split('\n').filter(Boolean);
  // Генераторы политики — на изменённые входы, до проверки области: их
  // выходы — не правка исполнителя.
  const generators = selectGenerators(repo.generators ?? [], await changedOf(sha));
  if (generators.length) {
    h.rearm();
    await kit.generate(attempt, generators, tree, 'write', 'candidate', {
      execution: kit.environment(attempt, 'candidate', tree),
      signal: h.signal,
      artifacts: h.artifacts,
    });
    sha = await commitWork(tree, `${work.id}: generated outputs`, left.outputs, left.dropped);
  }
  await left.record();
  const empty = await kit.assertScope(
    work,
    repo,
    tree,
    context,
    [from, sha],
    true,
    generators.flatMap((g) => g.outputs),
  );
  const changed = await changedOf(sha);
  const decided = {
    ...data,
    ...(data.inputRequest ? { inputRequest: redactDeep(data.inputRequest, response.redact) } : {}),
    assumptions: redactDeep(data.assumptions, response.redact).slice(0, INPUT_LIMITS.assumptions),
  };
  const policy = attempt.inputPolicy ?? inputPolicyOf(kit.policy);
  kit.decideInput(
    attempt,
    decided,
    evaluateInput(decided, policy, changed, repo.gates),
    response.callId,
    normalized?.issues,
  );
  if (empty)
    throw new TaskFailure(
      'empty-result',
      'Изменений нет: сдача отчиталась о выполнении без правок в дереве работы',
    );
  // Маркеры конфликта в правке (ревью alpha.80 M1): неразрешённое слияние —
  // обратно исполнителю с файлами, без gates.
  const marked = await conflictMarkerFiles(tree, from, sha);
  if (marked.length)
    throw new TaskFailure(
      'unfinished',
      `Маркеры конфликта в правке: ${marked.slice(0, 20).join(', ')} — разрешите конфликт (уберите строки <<<<<<< / ======= / >>>>>>>) и сдайте снова`,
    );
  await kit.implemented({ attempt, output: data, sha });
  return sha;
}

/** Проверка сдачи на чистом checkout цели и CAS; возвращает принятый SHA. */
async function verify(
  kit: ThinKit,
  h: ThinHandover,
  attempt: AttemptState,
  gates: Gates,
): Promise<string> {
  const { work, repo, repoPath, artifacts, signal, context, worktrees } = h;
  const regression = new Set(attempt.regressionGates ?? []);
  const candidate = attempt.candidateSha!;
  const target = await git(repoPath, 'rev-parse', repo.targetRef);
  const cwd = kit.checkout(repo.id, 'worktrees', attempt.id) + '-integration';
  if (!worktrees.includes(cwd)) worktrees.push(cwd);
  const sha = await integrationTree(repoPath, cwd, target, candidate).catch((error: unknown) => {
    // Первый конфликт слияния — незасчитанный повтор без ведущего: следующая
    // сдача сольёт цель в ветку работы, исполнитель разрешит конфликт.
    // Повторный — ведущему (`merge-conflict`).
    const prior = kit
      .history(attempt)
      .filter((a) => a.id !== attempt.id)
      .at(-1);
    if (
      error instanceof TaskFailure &&
      error.diagnosis === 'merge-conflict' &&
      !prior?.error?.startsWith(MERGE_REQUEUE)
    )
      throw new TaskFailure('stale-base', `${MERGE_REQUEUE}: ${error.message}`);
    throw error;
  });
  kit.engine.phase(attempt.id, attempt.token, 'integrating', { integrationSha: sha });
  const at: AttemptState = { ...attempt, integrationSha: sha };
  h.rearm();
  const execution = kit.environment(at, 'integration', cwd);
  const from = await mergeBase(cwd, target, candidate);
  // Поток pair (alpha.84, `handoverGatesOn`): gates на сдаче нет при любых
  // метках — исполнитель гоняет их сам, controller коммитит и сливает;
  // полный прогон gates и ревью — у раунда выпуска. Остаются требования и
  // проверки потребителей (gates другого репозитория, окружение — только ради них).
  if (!handoverGatesOn(kit.policy)) {
    if (at.consumers?.length)
      await thinEnvironment(
        kit,
        {
          attempt: at,
          repo,
          cwd,
          dir: join(artifacts, 'integration'),
          stage: 'integration',
          execution,
          signal,
          base: target,
        },
        () => kit.consumers(at, cwd, sha, artifacts, signal),
      );
    kit.requirements(at, work, repoPath, cwd, sha, 'integration');
    if (
      (await git(cwd, 'rev-parse', 'HEAD')) !== sha ||
      (await git(cwd, 'status', '--porcelain', '--untracked-files=no'))
    )
      throw new Error('Очистка окружения изменила проверенный код');
    signal.throwIfAborted();
    await kit.promote(at, work, repo, sha, target);
    return sha;
  }
  await thinEnvironment(
    kit,
    {
      attempt: at,
      repo,
      cwd,
      dir: join(artifacts, 'integration'),
      stage: 'integration',
      execution,
      signal,
      base: target,
    },
    async () => {
      const applicable = await kit.applicableGates(
        at,
        work,
        repo,
        gates,
        'integration',
        cwd,
        sha,
        from,
      );
      // Выходы генераторов на слиянии обязаны остаться прежними (проверка
      // после gates установки, как в облегчённом режиме).
      const generators = repo.generators?.length
        ? selectGenerators(
            repo.generators,
            (await git(cwd, 'diff', '--no-renames', '--name-only', from, candidate))
              .split('\n')
              .filter(Boolean),
          )
        : [];
      const run = (gate: Gates[number], stage?: string) =>
        thinGate(kit, {
          attempt: at,
          cwd,
          sha,
          gate,
          artifacts,
          signal,
          execution,
          ...(stage ? { stage } : {}),
        });
      // Порядок профиля сохраняется (P13b-5): регрессионный gate, который
      // профиль ставит раньше своего, исполняется до ревью на своём месте.
      // Иначе он шёл после своих и мог отменить их результат (генерация SDK
      // удаляла собранный своим gate `dist`, и сборка после одобренного ревью
      // падала). После ревью — только регрессионные gates за последним своим.
      const late = new Set(
        regressionAfterReview(
          applicable.map((g) => g.id),
          [...regression],
        ),
      );
      await kit.verifyGenerated(
        at,
        applicable.filter((g) => !late.has(g.id)),
        gates,
        generators,
        cwd,
        'integration',
        { execution, signal, artifacts },
        run,
      );
      // Поток solo (alpha.80): gates вне поручения, чью конфигурацию задевает
      // правка работы, — после своих, в порядке профиля; провал — обычный
      // провал gate с хвостом исполнителю. Сдача исправления выпуска
      // (alpha.82) — ещё и все применимые дешёвые gates репозитория, которые
      // сдача не исполнила; gate из обоих списков исполняется один раз.
      if (soloFlowOn(kit.policy)) {
        const ran = applicable.map((g) => g.id);
        // Исключаются исполненные gates (`applicable`), а не все gates
        // поручения: свой gate, пропущенный как неприменимый, чью
        // конфигурацию правка задела, исполняется (ревью alpha.80 L6).
        const extra = await configChangedGates(
          repo.gates,
          ran,
          (await git(cwd, 'diff', '--no-renames', '--name-only', from, candidate))
            .split('\n')
            .filter(Boolean),
          { cwd, from, to: candidate },
        );
        const config = new Set(extra.map((g) => g.gate));
        // Дешёвые gates вне поручения: о своих применимость уже решена. Gate
        // с тем же запуском (команда и каталог), что исполненный gate
        // поручения (`applicable`) или выбранный по конфигурации, не
        // повторяется (alpha.83). Двойник своего gate, пропущенного как
        // неприменимый, исполняется: его запуска не было (ревью alpha.83 B3,
        // как L6 выше).
        const releaseFix = kit.engine.read((v) => releaseFixHandover(v));
        const pool = releaseFix
          ? releaseFixCandidates(repo.gates, gates, config, applicable)
          : { candidates: [], duplicates: [] };
        const cheap = await applicableCheap(repo, pool.candidates, cwd, [
          { from, to: candidate },
          { from, to: sha },
        ]);
        // Свой gate, признанный неприменимым, неявной предпосылкой (по порядку
        // профиля) дешёвого не тянется — как неприменимый дешёвый (ревью a82
        // M1); явный `dependsOn` — тянется.
        const fix = releaseFixGates(
          repo.gates,
          [...ran, ...config, ...pool.duplicates.map((d) => d.gate)],
          cheap.run,
          [
            ...cheap.skipped,
            ...gates.filter((g) => !ran.includes(g.id) && !config.has(g.id)).map((g) => g.id),
          ],
        );
        const dir = join(artifacts, 'integration');
        if (extra.length || releaseFix) await mkdir(dir, { recursive: true });
        if (extra.length)
          await writeFile(
            join(dir, 'config-gates.json'),
            JSON.stringify({ reason: 'gate config changed', gates: extra }, null, 2),
          );
        // Сдача исправления выпуска пишет список всегда (alpha.83), и пустой —
        // с причиной: по артефакту видно, что шаг был.
        if (releaseFix)
          await writeFile(
            join(dir, 'release-fix-gates.json'),
            JSON.stringify(
              {
                reason: 'release fix: cheap gates of the repository',
                gates: fix,
                ...(fix.length
                  ? {}
                  : {
                      empty: pool.candidates.length
                        ? 'no cheap gate beyond the order applies to this change'
                        : 'every cheap gate of the repository is already in the order',
                    }),
                ...(cheap.skipped.length ? { notApplicable: cheap.skipped } : {}),
                ...(pool.duplicates.length ? { sameRunAsOrder: pool.duplicates } : {}),
              },
              null,
              2,
            ),
          );
        // Оба списка — в одном порядке профиля.
        const chosen = new Set([...config, ...fix.map((g) => g.gate)]);
        const order = orderedScope(
          repo.gates,
          repo.gates.filter((g) => chosen.has(g.id)).map((g) => g.id),
        );
        for (const gate of order) {
          // Срок фазы — на каждый gate, как у своих (ревью alpha.80 L4).
          h.rearm();
          // Одна запись замеров на gate (alpha.83): стадия gate — своя, без
          // обёртки поверх `integration-test:<gate>`.
          await run(
            gate,
            config.has(gate.id) ? configGateStage(gate.id) : releaseFixStage(gate.id),
          );
        }
      }
      await kit.consumers(at, cwd, sha, artifacts, signal);
      kit.requirements(at, work, repoPath, cwd, sha, 'integration');
      h.rearm();
      // Ревью — всё слияние против цели: diff всей работы, а не последней
      // сдачи. Поток solo (alpha.79) ревью сдачи не делает: независимое ревью
      // — у выпуска, один раз на принятой цели; чувствительная работа
      // (метки `sensitiveLabels`, alpha.81) проходит ревью сдачи и в solo.
      // Исправление выпуска (alpha.83, `work-seen.releaseFix`) — без ревью
      // сдачи при любых метках: следом идёт раунд ревью выпуска.
      if (
        handoverReviewOn(
          kit.policy,
          work.order.labels,
          kit.engine.read((v) => releaseFixWork(v, work.id)),
        )
      )
        await kit.review(at, work, cwd, target, sha, 'integration', artifacts, signal, context);
      // Регрессионные gates (alpha.76, R3) — после одобренного ревью, в том же
      // дереве и окружении, до CAS. Провал — обычный провал gate: writer
      // получает хвост, следующая сдача — свои gates и новое ревью.
      const after = applicable.filter((g) => late.has(g.id));
      if (after.length) h.rearm();
      for (const gate of after) await run(gate);
    },
  );
  if (
    (await git(cwd, 'rev-parse', 'HEAD')) !== sha ||
    (await git(cwd, 'status', '--porcelain', '--untracked-files=no'))
  )
    throw new Error('Очистка окружения изменила проверенный код');
  signal.throwIfAborted();
  await kit.promote(at, work, repo, sha, target);
  return sha;
}

export const thinFlow = {
  handover: async (kit: ThinKit, h: ThinHandover): Promise<string> => {
    const { work, repo, repoPath, base, artifacts, signal } = h;
    // Дерево сдачи и его запись попыткой: в потоке solo нить репозитория
    // выбирается под замком, чтобы две работы не взяли её одновременно.
    const prepare = async () => {
      const { tree: t, reset } = chooseTree(kit, h.attempt, work);
      // Сброс попыток ведущим — работа заново от цели: прежние дерево, ветка и сессии убраны.
      const startOver = intervention(kit, h.attempt, work, t)?.reset === true;
      if (t.thread) {
        if (reset || startOver) await kit.discardThread(repo.id, startOver ? work.id : undefined);
      } else if (startOver) await kit.discard(repo.id, work.id);
      const dir = t.dir;
      // Своё дерево работы, оставшееся от попытки, упавшей до записи фазы,
      // держит ветку работы: нить её не переключит (L2). Его правки — в
      // ветку, дерево убрано; ветка переходит в нить.
      if (t.thread)
        await releaseTree(
          repoPath,
          workTree(kit, repo.id, work.id).dir,
          gateOutputPaths(repo.gates),
        );
      const { created } = t.thread
        ? await ensureThreadTree(repoPath, dir, work.id, base)
        : await ensureWorkTree(repoPath, dir, work.id, base);
      // Writer всегда в одном и том же дереве (настоящий путь): по нему CLI
      // находит сессию прошлой сдачи.
      const tree = realpathSync(dir);
      // Незакоммиченные правки прошлой сдачи — в ветку до слияния цели.
      if (!created)
        await commitWork(tree, `${work.id}: work in progress`, gateOutputPaths(repo.gates));
      const head = await git(tree, 'rev-parse', 'HEAD');
      // Прошлая сдача упала только сдвигом цели после проверки, а дерево то же:
      // проверка заново без writer (незасчитанный повтор).
      const previous = kit
        .history(h.attempt)
        .filter((a) => a.id !== h.attempt.id)
        .at(-1);
      const recheckOnly =
        previous?.failureKind === 'stale-base' &&
        !previous.error?.startsWith(MERGE_REQUEUE) &&
        previous.candidateSha === head
          ? head
          : undefined;
      // Цель сдвинулась с прошлой сдачи: она сливается в ветку работы; конфликт
      // остаётся в дереве, его разрешает исполнитель (не ход ведущего).
      const merged = created || recheckOnly ? undefined : await mergeTarget(tree, base);
      // Взятие нити — той же записью, что дерево попытки (владелец — по взятию).
      kit.engine.phase(
        h.attempt.id,
        h.attempt.token,
        'running',
        { baseSha: base, worktree: dir },
        t.thread ? { reset: reset || startOver } : undefined,
      );
      return { t, dir, created, tree, recheckOnly, merged };
    };
    const { t, dir, created, tree, recheckOnly, merged } = soloFlowOn(kit.policy)
      ? await withTreeLock(threadTree(kit, repo.id).dir, prepare)
      : await prepare();
    let attempt: AttemptState = { ...h.attempt, baseSha: base, worktree: dir };
    const gates = orderedScope(repo.gates, attempt.requiredGates ?? repo.gates.map((g) => g.id));
    // Writer видит и гоняет только свои gates; регрессионные — у harness (alpha.76).
    const regression = attempt.regressionGates ?? [];
    const own = gates.filter((g) => !regression.includes(g.id));
    const execution = kit.environment(attempt, 'candidate', tree);
    h.rearm();
    const candidate =
      recheckOnly ??
      (await thinEnvironment(
        kit,
        {
          attempt,
          repo,
          cwd: tree,
          dir: join(artifacts, 'candidate'),
          stage: 'candidate',
          execution,
          signal,
          base,
          // Дерево прошлых сдач или конфликт слияния цели: подготовка, упавшая
          // на файлах исполнителя, не останавливает сдачу (H-B).
          tolerateSetup: !created,
        },
        async (setupError) =>
          candidateOf(
            kit,
            h,
            attempt,
            tree,
            await writer(kit, h, attempt, tree, t, own, regression, merged, setupError),
          ),
      ));
    // База попытки — общая с целью база кандидата.
    const from = await mergeBase(tree, base, candidate);
    kit.engine.phase(attempt.id, attempt.token, 'verifying', {
      candidateSha: candidate,
      baseSha: from,
    });
    attempt = { ...attempt, candidateSha: candidate, baseSha: from };
    // Слияние, проверки, ревью и CAS — под замком интеграции репозитория.
    const sha = await kit.serialize(attempt, async () => {
      // Срок фазы — от взятия замка: ожидание чужой интеграции его не тратит.
      h.rearm();
      for (let round = 0; ; round++)
        try {
          return await verify(kit, h, attempt, gates);
        } catch (error) {
          // Цель сдвинулась между проверкой и CAS: проверка заново, без writer, один раз.
          if (round > 0 || !(error instanceof TaskFailure) || error.kind !== 'stale-base')
            throw error;
        }
    });
    // Принято: дерево работы, её ветка и сессии больше не нужны. Нить solo
    // остаётся следующей работе репозитория до итога выпуска.
    if (!t.thread) await kit.discard(repo.id, work.id);
    return sha;
  },
};
