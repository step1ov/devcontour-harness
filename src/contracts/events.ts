import { z } from 'zod';
import { API_VERSION } from './version.ts';
import {
  digestSchema,
  gitShaSchema,
  idSchema,
  isoTimeSchema,
  runtimeNameSchema,
} from './primitives.ts';
import { sourceRefSchema } from './work.ts';
import {
  activitySchema,
  failureKindSchema,
  jointResetActors,
  leadDiagnosisCauses,
  livenessStateSchema,
  stallActionSchema,
  workStatusSchema,
} from './execution.ts';
import { inputFloorSchema, inputRequestSchema } from './input.ts';
import { updatePairSchema, updateRecordActions } from './update.ts';

const inputRequestId = inputRequestSchema.shape.id;

const sha = gitShaSchema;
const text = z.string().max(4000);
const runtime = runtimeNameSchema;
const phase = z.enum(['candidate', 'integration']);
/**
 * Причина отказа окружения (`attempt.diagnosed`): ставится в точке
 * обнаружения (песочница gate, сеть установки зависимостей, провайдер,
 * транспорт), а не разбором текста потом. `none` — отказ не окружения
 * (код, ревью, область); `other` — отказ окружения без известной причины.
 */
export const environmentCauses = [
  'sandbox-launch',
  'sandbox-network',
  'sandbox-filesystem',
  'sandbox-policy',
  /**
   * Gate запустил список процессов (`ps`, `pgrep`, `top`), а в песочнице ОС
   * проверок он недоступен (`GATE_SANDBOX_PROCESS_LIST`): ядро macOS не
   * запускает setuid-программы в песочнице. Правка кода этого не снимет.
   */
  'sandbox-process-list',
  /**
   * Gate посылает сигнал (`kill`) процессу вне своей песочницы ОС, а она это
   * запрещает (`GATE_SANDBOX_SIGNAL`, 0.1.0-alpha.68): `kill EPERM`.
   */
  'sandbox-signal',
  /**
   * Gate запускает браузер или его демон, а в песочнице ОС проверок он не
   * стартует (`GATE_SANDBOX_BROWSER`, 0.1.0-alpha.68).
   */
  'sandbox-browser',
  /**
   * Gate упал, не назвав причины: в выводе нет ни упавших тестов, ни строки
   * ошибки (`GATE_DEFINITION_NO_CAUSE`, 0.1.0-alpha.69). Это правка команды
   * gate (ход ведущего), а не кода задачи; попытка не засчитана.
   */
  'gate-definition',
  'dependency-network',
  'provider-auth',
  'provider-limit',
  'transport',
  /**
   * Ответ провайдера оборван на его стороне (0.1.0-alpha.78, P13-3): codex
   * «Incomplete response returned, reason: max_output_tokens». Попытка не
   * засчитана, очередь не на паузе; повтор продолжает ту же сессию writer.
   */
  'provider-incomplete',
  /**
   * Провайдер недоступен по сети (0.1.0-alpha.81): вызов writer или
   * reviewer упал с признаками недоступности (codex «workspace routing
   * discovery timed out», «request timed out», «error sending request for
   * url», DNS, соединение, обрыв потока). Попытка не засчитана, очередь не
   * на паузе; повтор — после паузы `PROVIDER_BACKOFF_MS`, в пределе
   * незасчитанных отказов.
   */
  'provider-unreachable',
  'preflight',
  'lease-expired',
  'stalled',
  'shutdown',
  'process-reap',
  'cleanup',
  'resource-busy',
  /**
   * Исполнитель остановился, не доделав работу, и назвал причиной окружение:
   * обязательный шаг (сеть, локальный сервер, инструмент, источник) закрыт
   * его песочницей. Класс отказа — `needs-lead`, попытка не засчитана.
   */
  'writer-environment',
  /**
   * Исполнитель в начале попытки предложил разделить работу (0.1.0-alpha.70):
   * класс `needs-lead`, попытка не засчитана, решает ведущий.
   */
  'writer-split',
  /**
   * Тонкий режим (alpha.73): проверка сдачи упала до кода (нет инструмента,
   * таймаут без упавшего теста) и после автоповтора — `needs-lead`, не
   * засчитана, без паузы очереди и удержаний.
   */
  'gate-environment',
  /** Тонкий режим (alpha.73): сдача не сливается с целью — `needs-lead`, не засчитана. */
  'merge-conflict',
  /**
   * Toolchain среды: закреплённый `policy.toolchain` не разрешился, либо
   * проверка упала под другим node, чем последний её успешный запуск на базе.
   * О коде это не говорит; попытка не засчитана.
   */
  'toolchain',
  'other',
  'none',
] as const;
export const environmentCauseSchema = z.enum(environmentCauses);
export type EnvironmentCause = (typeof environmentCauses)[number];
/** Кто повторил поручение (`work.retried`): `host` — хост не назвал актёра. */
export const retryActors = ['operator', 'recovery', 'host', 'lead'] as const;
export type RetryActor = (typeof retryActors)[number];
/** Кто отменил поручение (`work.cancelled`): `graph` — новая редакция графа его убрала. */
export const cancelActors = ['operator', 'host', 'graph'] as const;
export type CancelActor = (typeof cancelActors)[number];
/** Кто сдвинул ref базы (`base.moved`): `host` — хост не назвал актёра. */
export const baseMoveActors = ['operator', 'controller', 'host'] as const;
export type BaseMoveActor = (typeof baseMoveActors)[number];
/** Предел имени стадии в событии `attempt.stage`. */
export const STAGE_NAME_LIMIT = 300;
const delivery = {
  sink: idSchema,
  key: z.string().min(1).max(300),
  revision: z.string().min(1).max(200),
  attempts: z.number().int().min(0),
};

/** Переход живости по обходу зависших: общая часть событий попытки и совместной проверки. */
const liveness = {
  state: livenessStateSchema,
  previous: livenessStateSchema,
  lastMovementAt: isoTimeSchema,
  idleMs: z.number().int().min(0),
  activity: activitySchema.optional(),
  /** ps не дал данных о процессах: оценка только по выводу, не выше `quiet`. */
  cpuUnavailable: z.boolean().optional(),
  action: stallActionSchema.optional(),
  snapshot: z
    .strictObject({
      processes: z
        .array(
          z.strictObject({
            pid: z.number().int().positive(),
            parentPid: z.number().int().min(0),
            /** Процессорное время; нет — ps его не сообщил. */
            cpuMs: z.number().int().min(0).optional(),
            command: z.string().max(300),
          }),
        )
        .max(20),
      /** ps не дал списка процессов: снимок только из вывода. */
      processesUnavailable: z.boolean().optional(),
      tail: z.string().max(2000),
      artifact: z.string().max(1000).optional(),
    })
    .optional(),
};

/**
 * Нагрузка каждого типа события — закрытая схема: лишних полей нет, и
 * поэтому в событие нельзя положить fencing-токен, секрет или произвольный
 * объект попытки. Событие читают внешние получатели и CLI.
 */
export const eventPayloads = {
  'graph.registered': z.strictObject({
    digest: digestSchema,
    orders: z.number().int().positive(),
    source: sourceRefSchema,
  }),
  'graph.reviewed': z.strictObject({
    kind: z.enum(['plan', 'contract']),
    subject: idSchema,
    digest: digestSchema,
    round: z.number().int().positive(),
    approved: z.boolean(),
    open: z.number().int().min(0),
  }),
  'graph.approved': z.strictObject({
    digest: digestSchema,
    actor: z.enum(['operator', 'agent']),
    /** Повторное согласование после правки политики: кто, почему, раунд и политики. */
    reapproval: z
      .strictObject({
        by: z.string().min(1).max(200),
        reason: z.string().min(1).max(2000),
        round: z.number().int().positive(),
        previousPolicyDigest: digestSchema,
        policyDigest: digestSchema,
      })
      .optional(),
  }),
  'work.ready': z.strictObject({ orderDigest: digestSchema }),
  'work.held': z.strictObject({
    operation: z.string().min(1).max(200),
    reason: text,
    released: z.boolean(),
  }),
  'attempt.claimed': z.strictObject({
    owner: z.string().min(1).max(300),
    runtime,
    reviewer: runtime,
    policyDigest: digestSchema,
    engineVersion: z.string().min(1),
  }),
  'attempt.phase': z.strictObject({ phase: workStatusSchema, sha: sha.optional() }),
  'attempt.gate': z.strictObject({
    phase,
    gate: idSchema,
    sha,
    passed: z.boolean(),
    evidenceId: z.string().min(1).max(200),
    consumer: idSchema.optional(),
    /** Gate с `when.paths` не исполнялся: diff фазы его не задел (не PASS и не провал). */
    notApplicable: z.literal(true).optional(),
    /** Повтор провала интеграции: повторённая запись и исход. */
    recheck: z
      .strictObject({
        of: z.string().min(1).max(200),
        outcome: z.enum(['flaky', 'confirmed']),
      })
      .optional(),
    /** PASS интеграции взят из кандидата (`reusedEvidence`): ID записи кандидата. */
    reusedFrom: z.string().min(1).max(200).optional(),
  }),
  'attempt.review': z.strictObject({
    phase,
    sha,
    passed: z.boolean(),
    evidenceId: z.string().min(1).max(200),
    reviewer: runtime,
    sameVendor: z.boolean(),
    blocking: z.number().int().min(0),
  }),
  /**
   * Граница стадии попытки (замер `AttemptState.timings`): одно `started` и
   * не больше одного `finished` на стадию, в той же транзакции под fencing,
   * что и замер. Стадия попытки, утратившей владение или упавшей, остаётся
   * открытой: её конец — событие конца попытки. `at` и `durationMs` — по
   * часам движка, те же, что в замере.
   */
  'attempt.stage': z.strictObject({
    timingId: z.string().min(1).max(200),
    stage: z.string().min(1).max(STAGE_NAME_LIMIT),
    phase: z.enum(['started', 'finished']),
    at: isoTimeSchema,
    /** Только у `finished`. */
    durationMs: z.number().int().min(0).optional(),
    /** Только у `finished`. */
    outcome: z.enum(['passed', 'failed']).optional(),
    /**
     * Только у `finished`: стадия прошла, но её средство не применялось —
     * `dependency-store`, когда seed не развёрнут (версия менеджера вне
     * проверенных, промах, нет lockfile) и установка идёт обычным путём.
     */
    unused: z.literal(true).optional(),
  }),
  /**
   * Обход controller сменил живость исполняющейся попытки (только переходы).
   * У `stalled` — снимок: процессы исполняющихся команд и хвост их вывода
   * (замаскированные), и что controller сделал (`action`).
   */
  'attempt.liveness': z.strictObject(liveness),
  'attempt.failed': z.strictObject({
    failureKind: failureKindSchema,
    message: text,
    blocked: z.boolean(),
  }),
  /**
   * Причина отказа попытки: пишется в той же транзакции, что `attempt.failed`
   * (и `attempt.expired`, причина `lease-expired`). `counted` — отказ
   * засчитан в предел попыток поручения. Текста отказа здесь нет.
   */
  'attempt.diagnosed': z.strictObject({
    failureKind: failureKindSchema,
    cause: environmentCauseSchema,
    counted: z.boolean(),
  }),
  'attempt.expired': z.strictObject({ leaseUntil: z.number().int().min(0) }),
  'attempt.cancelled': z.strictObject({ reason: text }),
  'attempt.recovered': z.strictObject({
    integrationSha: sha,
    accepted: z.boolean(),
    reason: text.optional(),
  }),
  'work.accepted': z.strictObject({ resultSha: sha, integrationSha: sha }),
  /**
   * Поручение возвращено в очередь повтором (`engine.retry`). `reset` —
   * сброс исчерпанного предела; `spent` — засчитанных попыток до сброса
   * (сброс обнуляет счётчик). Причины сброса нет: только её длина.
   */
  'work.retried': z.strictObject({
    by: z.enum(retryActors),
    reset: z.boolean(),
    spent: z.number().int().min(0).optional(),
    reasonLength: z.number().int().min(0).optional(),
    /**
     * Сброс ведущего (`by: lead`, `policy.recovery`): диагностика, по которой
     * дан предел, его номер `index` из `cap` и сколько попыток дано.
     */
    diagnosis: z.string().optional(),
    index: z.number().int().min(1).optional(),
    cap: z.number().int().min(0).optional(),
    granted: z.number().int().min(1).optional(),
    /**
     * Повтор ведущего снял удержание этого gate (`ENVIRONMENT_GATE_HELD`,
     * 0.1.0-alpha.66): тест исправлен, новая попытка проверит gate снова.
     */
    gateHoldLifted: z.string().optional(),
  }),
  /**
   * Повтор ведущего снял удержание gate (`ENVIRONMENT_GATE_HELD`), а сам
   * повтор отклонён правилами (`refused` — код отказа, например
   * `ATTEMPTS_EXHAUSTED` после исчерпанного предела незасчитанных отказов).
   * Успешный повтор пишет снятие в `work.retried.gateHoldLifted`.
   */
  'work.gate-hold-lifted': z.strictObject({
    gate: z.string().min(1).max(200),
    by: z.literal('lead'),
    refused: z.string().min(1).max(60),
  }),
  /**
   * Ведущий записал диагностику повторных отказов (`harness diagnose`):
   * причина, разобранные засчитанные отказы и длина гипотезы (текста нет).
   */
  'work.diagnosed': z.strictObject({
    diagnosis: z.string(),
    cause: z.enum(leadDiagnosisCauses),
    failures: z.array(z.string()).max(20),
    hypothesisLength: z.number().int().min(0),
    evidence: z.number().int().min(0),
  }),
  /**
   * Ведущий дополнил разбор (`harness diagnose --addendum`, 0.1.0-alpha.68):
   * номер разбора, номер дополнения и длина текста (текста нет).
   */
  'work.diagnosis-amended': z.strictObject({
    diagnosis: z.string(),
    addendum: z.number().int().min(1),
    textLength: z.number().int().min(0),
    evidence: z.number().int().min(0),
  }),
  /**
   * Принятое поручение получило изменённую постановку новой редакцией графа
   * (`WorkState.rework`): доработка `revision` после приёмки `acceptedSha`.
   * `budget: fresh` — у неё свой предел попыток, `carried` — сверх
   * `MAX_REWORK_BUDGETS`, счётчик прежней редакции перенесён. `spent` —
   * засчитанные попытки принятой редакции.
   */
  'work.reopened': z.strictObject({
    revision: z.number().int().positive(),
    budget: z.enum(['fresh', 'carried']),
    acceptedSha: sha,
    spent: z.number().int().min(0),
  }),
  /**
   * Доработка после приёмки оставлена (0.1.0-alpha.66): `cancel` открытой
   * доработки или новая редакция графа без поручения вернули работу к
   * принятой редакции — `done` с результатом `acceptedSha`; прежняя приёмка
   * и история попыток сохраняются. `restored` — поручению возвращена
   * принятая постановка; `hadAttempt` — идущая попытка доработки отменена.
   */
  'work.rework-abandoned': z.strictObject({
    by: z.enum(cancelActors),
    revision: z.number().int().positive(),
    acceptedSha: sha,
    restored: z.boolean(),
    hadAttempt: z.boolean(),
  }),
  /**
   * Находки ревью кода поручения приняты известным ограничением
   * (`review-accept`, docs/review-protocol.md §10): ID, решающий, раунд
   * области на момент решения; основания нет — только его длина.
   */
  'work.findings-accepted': z.strictObject({
    findings: z
      .array(z.string().regex(/^[0-9a-f]{64}$/))
      .min(1)
      .max(500),
    by: z.enum(['lead', 'operator']),
    round: z.number().int().min(0),
    reasonLength: z.number().int().min(0),
  }),
  /**
   * Поручение отменено (`engine.cancel` или новая редакция графа).
   * `hadAttempt` — отменена и активная попытка (её `attempt.cancelled` — в
   * той же транзакции).
   */
  'work.cancelled': z.strictObject({ by: z.enum(cancelActors), hadAttempt: z.boolean() }),
  'work.blocked': z.strictObject({ code: z.string().min(1).max(60), message: text }),
  'control.paused': z.strictObject({
    reason: z.enum(['operator', 'shutdown', 'runtime', 'base-check', 'reconfigure']),
    failures: z.array(failureKindSchema).optional(),
    /** Паузу `operator` поставил ведущий (alpha.72, P9-3); нет — человек. */
    by: z.literal('lead').optional(),
  }),
  'control.resumed': z.strictObject({
    reason: z.enum(['operator', 'shutdown', 'runtime', 'base-check', 'reconfigure']),
  }),
  'controller.acquired': z.strictObject({ owner: z.string().min(1).max(300) }),
  /**
   * Ref базы сдвинут (`fencedRefMove`) — в той же транзакции, что проверка
   * владения и `git update-ref`. Одно событие на репозиторий.
   */
  'base.moved': z.strictObject({ by: z.enum(baseMoveActors) }),
  'controller.released': z.strictObject({ owner: z.string().min(1).max(300) }),
  'budget.blocked': z.strictObject({
    scope: z.enum(['work', 'group', 'total']),
    scopeId: z.string().max(200).optional(),
    state: z.enum(['exceeded', 'undetermined']),
    reason: text,
  }),
  /** Задачи приняли версию корпуса; тела случаев в журнал не попадают. */
  'corpus.adopted': z.strictObject({
    suite: z.string().min(1).max(300),
    pending: z.string().min(1).max(200),
    version: z.number().int().min(0),
    digest: digestSchema,
    status: z.enum(['waiting', 'completed']),
    accepted: z.array(idSchema).max(500),
  }),
  /** Эпизод повторяющихся отказов по свойству сменил состояние. */
  'work.recovery': z.strictObject({
    recoveryId: z.string().min(1).max(200),
    property: z.string().min(1).max(200),
    status: z.enum([
      'awaiting-lead',
      'analyzing',
      'applying',
      'retry',
      'retrying',
      'awaiting-user',
      'stopped',
      'closed',
    ]),
    reason: text.optional(),
  }),
  /** Совместная проверка комбинации репозиториев началась (без manifest). */
  'joint.started': z.strictObject({
    verificationId: z.string().min(1).max(200),
    workIds: z.array(idSchema).max(500),
    policyDigest: digestSchema,
  }),
  /**
   * Обход зависших совместной проверки сменил её живость (только переходы);
   * нагрузка — как у `attempt.liveness`. При `report` это единственный след
   * зависания: записи попытки у проверки нет.
   */
  'joint.liveness': z.strictObject({
    verificationId: z.string().min(1).max(200),
    ...liveness,
  }),
  /** Совместная проверка закончилась: `passed` — только с manifest. */
  'joint.finished': z.strictObject({
    verificationId: z.string().min(1).max(200),
    status: z.enum(['passed', 'failed']),
    manifestDigest: digestSchema.optional(),
    error: text.optional(),
    /** Прервана до результата gates (остановка, потеря владения): предел не тратит. */
    interrupted: z.literal(true).optional(),
  }),
  /**
   * Явный сброс бюджета совместных проверок набора: `settled` завершённых
   * проверок больше не тратят его предел. Текст причины — в записи сброса.
   */
  'joint.budget-reset': z.strictObject({
    resetId: z.string().min(1).max(200),
    workIds: z.array(idSchema).max(500),
    by: z.enum(jointResetActors),
    settled: z.number().int().min(0),
    reasonLength: z.number().int().min(0),
  }),
  /**
   * Применённая политика подняла пределы бюджета (0.1.0-alpha.68): кто
   * применил, поколение и каждое поднятое значение `before → after`
   * (`null` — без предела). Причину называет `reapprove --reason`.
   */
  'budget.raised': z.strictObject({
    by: z.string().min(1).max(300),
    generation: z.number().int().min(0),
    /**
     * `executionDigest` применённой политики: повторное согласование под ней
     * (`graph.approved.reapproval.policyDigest`) называет причину правки.
     */
    policyDigest: digestSchema.optional(),
    changes: z
      .array(
        z.strictObject({
          field: z.string().min(1).max(60),
          before: z.number().nullable(),
          after: z.number().nullable(),
        }),
      )
      .min(1)
      .max(20),
  }),
  /** Политика стала применённой: запуском процесса или операцией reconfigure. */
  'policy.applied': z.strictObject({
    digest: digestSchema,
    generation: z.number().int().min(0),
    by: z.string().min(1).max(300),
    operation: z.string().min(1).max(200).optional(),
  }),
  /** Запрос операции применить политику с ожидаемым digest или его отказ. */
  'policy.reconfigure': z.strictObject({
    operation: z.string().min(1).max(200),
    digest: digestSchema,
    status: z.enum(['requested', 'failed', 'cleared']),
    error: text.optional(),
  }),
  /**
   * Исполнитель остановился с вопросом или controller записал неблокирующий
   * запрос (follow-up, отклонённый вопрос): только ID, вид, серьёзность,
   * минимумы и digests — текста вопроса в журнале нет.
   */
  'input.requested': z.strictObject({
    requestId: inputRequestId,
    kind: z.enum(['question', 'follow-up']),
    blocking: z.boolean(),
    lifecycle: z.enum(['pending', 'cancelled']),
    effectiveSeverity: z.number().int().min(1).max(10),
    floors: z.array(inputFloorSchema).max(2),
    criticalHits: z.number().int().min(0),
    questionDigest: digestSchema,
    draftDigest: digestSchema.nullable(),
  }),
  /** Записан ответ (новая версия): digest и вид, без текста. */
  'input.answered': z.strictObject({
    requestId: inputRequestId,
    revision: z.number().int().positive(),
    answerDigest: digestSchema,
    kind: z.enum(['clarification', 'requirement-change']),
    actor: z.enum(['operator', 'lead', 'host']),
  }),
  /**
   * Ответ применён: основание продолжения активировано, поручение
   * возвращено в очередь (`retried`) — одной транзакцией, без вызова модели.
   */
  'input.applied': z.strictObject({
    requestId: inputRequestId,
    answerDigest: digestSchema,
    targetDigest: digestSchema,
    contextDigest: digestSchema.nullable(),
    retried: z.boolean(),
  }),
  /** Запрос закрыт без продолжения: отменён или заменён преемником. */
  'input.closed': z.strictObject({
    requestId: inputRequestId,
    lifecycle: z.enum(['cancelled', 'superseded']),
    by: z.enum(['operator', 'lead', 'host', 'controller']),
    successor: z.string().min(1).max(200).optional(),
  }),
  /**
   * Применённое основание устарело до выдачи (claim): запрос снова
   * `answered`, работа ждёт нового применения; без текста.
   */
  'input.stale': z.strictObject({
    requestId: inputRequestId,
    targetDigest: digestSchema,
    reason: z.enum(['context', 'graph', 'order', 'policy']),
  }),
  /** Ответ передан исполнителю: начался вызов runtime попытки с этим ответом. */
  'input.delivered': z.strictObject({
    requestId: inputRequestId,
    answerDigest: digestSchema,
    callId: z.string().min(1).max(200),
  }),
  /**
   * Развилки, решённые исполнителем: только число, наибольшая действующая
   * серьёзность, число сработавших минимумов и неблокирующих запросов,
   * digest списка — текста допущений в журнале нет.
   */
  'attempt.assumptions': z.strictObject({
    count: z.number().int().min(0).max(20),
    maxSeverity: z.number().int().min(0).max(10),
    floors: z.number().int().min(0),
    followUps: z.number().int().min(0),
    digest: digestSchema,
  }),
  'delivery.pending': z.strictObject(delivery),
  'delivery.delivered': z.strictObject({ ...delivery, receipt: z.string().max(1000).optional() }),
  'delivery.failed': z.strictObject({ ...delivery, error: text }),
  'delivery.conflict': z.strictObject({ ...delivery, currentRevision: z.string().min(1).max(200) }),
  /**
   * Исход мутации получателя не доказан (только получатели, сообщающие это
   * явно): повтор не отправляет мутацию до разбора (reconcile).
   */
  'delivery.uncertain': z.strictObject({
    ...delivery,
    operation: z.string().min(1).max(300),
    reason: text,
  }),
  /**
   * Пакеты harness и панели сменились командой `harness update`
   * (0.1.0-alpha.60): поставлены (`applied`), возвращены после сбоя
   * проверки (`restored`) или откатом (`rolled-back`).
   */
  /**
   * Запись окружения smoke (`LS-*`) или проверки `gates-at`, оставшаяся
   * `cleanup-failed` или `active` при умершем владельце, сверена командой
   * `harness cleanup` (0.1.0-alpha.67): рабочего дерева нет, ресурсов Docker
   * с меткой прогона нет (или lifecycle Docker не использует) — запись
   * переведена в `cleaned`. `receipt` — путь записи от каталога состояния.
   */
  'environment.reconciled': z.strictObject({
    receipt: z.string().min(1).max(500),
    from: z.enum(['cleanup-failed', 'active']),
    worktree: z.literal('absent'),
    docker: z.enum(['absent', 'not-used']),
  }),
  'harness.updated': z.strictObject({
    action: z.enum(updateRecordActions),
    from: updatePairSchema,
    to: updatePairSchema,
    by: z.enum(['operator', 'schedule']),
    reason: z.string().max(500).optional(),
  }),
} as const;
export type EventType = keyof typeof eventPayloads;
/** Нагрузка события своего типа. */
export type RunEventPayload<T extends EventType> = z.infer<(typeof eventPayloads)[T]>;
export const eventTypes = Object.keys(eventPayloads) as EventType[];

const envelope = {
  apiVersion: z.literal(API_VERSION),
  /** Строго возрастающий номер в пределах ExecutionStore. */
  seq: z.number().int().positive(),
  at: isoTimeSchema,
  graphId: idSchema.optional(),
  workId: idSchema.optional(),
  runId: z.string().min(1).max(200).optional(),
  attempt: z.number().int().positive().optional(),
};
const envelopeSchema = z.strictObject(envelope);
type Envelope = z.infer<typeof envelopeSchema>;
const variants = (Object.keys(eventPayloads) as EventType[]).map((type) =>
  envelopeSchema.extend({ type: z.literal(type), payload: eventPayloads[type] }),
);
/** Событие: общий конверт и нагрузка своего типа (дискриминатор `type`). */
export const runEventSchema = z.discriminatedUnion(
  'type',
  variants as [(typeof variants)[number], ...(typeof variants)[number][]],
);
/** Событие известного этой версии типа: так оно записывается. */
export type KnownRunEvent = {
  [T in EventType]: Envelope & { type: T; payload: z.infer<(typeof eventPayloads)[T]> };
}[EventType];

/**
 * Событие типа, которого эта версия не знает (его записала более новая
 * версия): при чтении журнала оно не обрывает список, а возвращается
 * непрозрачным — конверт, `type: 'unknown'` и исходный тип в `original`;
 * нагрузка не возвращается. Записать такое событие нельзя: писатель строгий
 * (`runEventSchema`). Известный тип с нарушенной нагрузкой — по-прежнему отказ.
 */
export const unknownRunEventSchema = envelopeSchema.extend({
  type: z.literal('unknown'),
  original: z.string().min(1).max(200),
});
export type UnknownRunEvent = z.infer<typeof unknownRunEventSchema>;
/** Событие журнала при чтении: известного типа или непрозрачное неизвестное. */
export type RunEvent = KnownRunEvent | UnknownRunEvent;
/** Схема прочитанного события (`events`): `runEventSchema` и `unknownRunEventSchema`. */
export const readRunEventSchema = z.discriminatedUnion('type', [
  ...(variants as [(typeof variants)[number], ...(typeof variants)[number][]]),
  unknownRunEventSchema,
]);

/**
 * Разобрать сохранённое событие терпимо к неизвестному типу: тип, которого
 * нет в `eventPayloads`, становится `UnknownRunEvent` (конверт проверяется
 * строго); известный тип разбирается строгой схемой, и её отказ — ошибка.
 */
export function readRunEvent(raw: unknown): RunEvent {
  const type = (raw as { type?: unknown } | null)?.type;
  if (typeof type === 'string' && !Object.hasOwn(eventPayloads, type)) {
    const env = z.object(envelope).parse(raw);
    return unknownRunEventSchema.parse({ ...env, type: 'unknown', original: type.slice(0, 200) });
  }
  return runEventSchema.parse(raw) as KnownRunEvent;
}
export type RunEventDraft = {
  [T in EventType]: Omit<Envelope, 'apiVersion' | 'seq' | 'at'> & {
    type: T;
    payload: z.infer<(typeof eventPayloads)[T]>;
  };
}[EventType];

/**
 * Типы транзакций исполнения. Это сохранённые строки: DevContour пишет их
 * в журнал аудита как тип события и разбирает (`scheduler.error` — причина
 * остановки очереди), поэтому harness использует те же имена, а не новые.
 * `heartbeat` продлевает сроки и события не создаёт.
 */
export const transactionKinds = [
  'run.claimed',
  'heartbeat',
  'run.heartbeat-failed',
  'run.phase',
  'run.context',
  'run.dependencies',
  'run.dependency-freshness',
  'run.consumer-checked',
  'run.implementation-basis',
  'run.partial',
  'proposal.recorded',
  'proposal.decided',
  'run.research',
  'run.writer-session',
  'run.continuation',
  'run.model',
  'run.timing.started',
  'run.timing.finished',
  'run.liveness',
  'evidence.recorded',
  'reproduction.recorded',
  'findings.recorded',
  'task.done',
  'run.failed',
  'run.recovered',
  'recovery.rejected',
  'runs.expired',
  'task.retry',
  'task.cancelled',
  'task.held',
  'task.released',
  'task.hold-transferred',
  'wait.started',
  'wait.cleared',
  'recovery.reserved',
  'recovery.decided',
  'recovery.applied',
  'recovery.interrupted',
  'scheduler.started',
  'scheduler.paused',
  'scheduler.released',
  'scheduler.error',
  'scheduler.blockers',
  'config.started',
  'config.reconfigured',
  'config.reconfigure-requested',
  'config.reconfigure-cleared',
  'graph.registered',
  'graph.reviewed',
  'graph.approved',
  'delivery.recorded',
  'workspace.verification.started',
  'workspace.manifest',
  'workspace.evidence',
  'workspace.verified',
  'workspace.failed',
  'workspace.liveness',
  /** Явный сброс бюджета совместных проверок набора (`joint.budget-reset`). */
  'workspace.budget-reset',
  /**
   * Сдвиг ref базы внутри транзакции проверки владения: проверка, синхронный
   * `git update-ref` и событие `base.moved`; записей нет.
   */
  'base.moved',
  /** Только локальные записи технической очереди (`workflow-jobs`); событий журнала нет. */
  'workflow.updated',
  /**
   * Только локальные записи учёта вызовов (`usage`): начало вызова вместе с
   * проверкой бюджета, ход и итог вызова, закрытие прерванных, закрепление
   * атрибуции прежних записей. Событий журнала нет.
   */
  'usage.recorded',
  /**
   * Только локальные записи корпуса (`check-suites`): начало, продление и
   * завершение операции подтверждения, запись решения и версии. Событий
   * журнала нет.
   */
  'checks.recorded',
  'checks.adopted',
  'checks.awaiting-operator',
  'checks.adoption-abandoned',
  'checks.spike',
  /** Ответ на вопрос исполнителя (`input.answered`). */
  'input.answered',
  /** Применение ответа: активация основания и повтор (`input.applied`). */
  'input.applied',
  /** Отмена или замена запроса (`input.closed`). */
  'input.closed',
  /** Подтверждение передачи ответа началом вызова (`input.delivered`). */
  'input.delivered',
  /** Запись о смене пакетов командой `harness update` (`harness.updated`). */
  'harness.updated',
  /** Сверка оставшейся записи окружения smoke командой `harness cleanup` (`environment.reconciled`). */
  'environment.reconciled',
  /** Только локальная запись журнала ведущего (`lead`): заметки, команды, сессия, итог; событий журнала нет. */
  'lead.recorded',
] as const;
export type TransactionKind = (typeof transactionKinds)[number];
