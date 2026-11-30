import type { RuntimeName } from './primitives.ts';
import type { RuntimeBinding } from './policy.ts';
import type { WorkGraph, Prerequisite, SourceRef } from './work.ts';
import type { ContextSnapshot } from './context.ts';
import type { InputTarget } from './input.ts';
import type { ContractDocument } from './checks.ts';
import type { RunResult } from './result.ts';
import type { RunEvent, RunEventDraft, TransactionKind } from './events.ts';
import type {
  AttemptState,
  CallRecord,
  ContextLimit,
  EvidenceRecord,
  ControlState,
  ControllerLease,
  GraphState,
  JointVerificationState,
  LocalNamespace,
  LocalValue,
  Usage,
  WorkState,
} from './execution.ts';

/* ------------------------------------------------------------------ */
/* ExecutionStore                                                      */
/* ------------------------------------------------------------------ */

/** Чтение состояния исполнения из одного согласованного снимка. */
export interface ExecutionView {
  control(): ControlState;
  controller(): ControllerLease | undefined;
  graph(id: string): GraphState | undefined;
  graphs(): GraphState[];
  work(id: string): WorkState | undefined;
  works(graphId?: string): WorkState[];
  attempt(id: string): AttemptState | undefined;
  attempts(workId?: string): AttemptState[];
  /**
   * Только активные попытки. Необязательный быстрый путь: такт очереди ищет
   * истёкшие среди активных, и адаптеру с длинной историей не нужно строить
   * все прежние попытки. Без метода — `attempts()` с фильтром по статусу.
   */
  activeAttempts?(): AttemptState[];
  verification(id: string): JointVerificationState | undefined;
  verifications(): JointVerificationState[];
  /**
   * Аренда активной попытки — строка хранилища (D53), без проекции всей
   * попытки и без чтения документа. `undefined` — у попытки нет аренды
   * (она не активна, строки нет или token строки не её). Необязательный
   * метод: адаптер, у которого он есть, обязан иметь и `renewLease`,
   * `dataVersion` — тогда продление идёт строкой (`activeLeases` — по
   * желанию: движок его не вызывает).
   *
   * Продление строкой проверяет политику и guards полностью (`withAttempt`)
   * не на каждом продлении, а когда сменилась `dataVersion` или с прошлой
   * полной проверки прошёл `leaseMs`. Условие guard хоста, которое хранится
   * вне записей с `dataVersion`, движок замечает не позже чем через
   * ~`leaseMs + leaseMs/3` (интервал продления — `leaseMs/3`), а не на
   * следующем продлении.
   */
  attemptLease?(id: string): AttemptLease | undefined;
  /**
   * Аренды активных попыток, ещё действующие в момент `at` (`leaseUntil > at`).
   * Необязателен и движком не вызывается — для хоста и диагностики.
   */
  activeLeases?(at: number): AttemptLease[];
  /**
   * Счётчик версии данных: меняется при каждой фиксации, которая записала
   * записи модели, локальные записи или события, и не меняется продлением
   * аренды (`renewLease`). По нему движок решает, нужна ли продлению полная
   * проверка политики и guards.
   */
  dataVersion?(): number;
  /**
   * Транзакция — внешняя (не вложенная) и ещё ничего не записала: ни записей
   * модели, ни локальных записей, ни событий. Тогда видимые данные — ровно
   * зафиксированные при текущей `dataVersion`, и движок может переиспользовать
   * вычисленное по ним между транзакциями (учёт вызовов при выдаче). Вид
   * чтения и вложенная транзакция — `false`. Необязательный метод: без него
   * (или с `false`) движок пересчитывает каждый раз.
   *
   * `true` допустимо, только если `dataVersion` этого хранилища меняет каждая
   * фиксация любого писателя (другой процесс, другая версия), изменившая
   * записи модели или локальные записи, и прежнее значение не повторяется
   * для других данных; иначе — `false` (у SQLite — пока в базу может писать
   * прежняя версия без счётчика). Движок хранит вычисленное по хранилищу
   * (`host.store`) и версии; прочитанные объекты не должны меняться после
   * закрытия транзакции.
   */
  pristine?(): boolean;
  /**
   * Локальные записи исполнения, адресуемые `(namespace, owner, key)`.
   * Пространства и схемы — `localSchemas`; `owner` — репозиторий, за которым
   * закреплена запись, или `WORKSPACE_OWNER`. Адаптер хранит их в той же
   * базе, что и состояние владельца, и проверяет схему при чтении и записи.
   */
  local<N extends LocalNamespace>(
    namespace: N,
    owner: string,
    key: string,
  ): LocalValue<N> | undefined;
  /** Все записи пространства у владельца; без `owner` — у всех владельцев. */
  locals<N extends LocalNamespace>(
    namespace: N,
    owner?: string,
  ): { owner: string; key: string; value: LocalValue<N> }[];
}

/**
 * Запись внутри транзакции. Все изменения транзакции фиксируются вместе или
 * не фиксируются вовсе; события, записанные `emit`, получают номера только
 * при фиксации.
 */
export interface ExecutionTransaction extends ExecutionView {
  putGraph(graph: GraphState): void;
  putWork(work: WorkState): void;
  putAttempt(attempt: AttemptState): void;
  putVerification(verification: JointVerificationState): void;
  setControl(control: ControlState): void;
  setController(lease: ControllerLease | undefined): void;
  putLocal<N extends LocalNamespace>(
    namespace: N,
    owner: string,
    key: string,
    value: LocalValue<N>,
  ): void;
  emit(event: RunEventDraft): void;
  /**
   * Условное продление одной строки аренды (D53): срок становится `until`,
   * только если строка `(kind, id)` есть, её token, владелец и версия движка
   * совпадают с переданными и срок ещё не истёк (`leaseUntil > now`).
   * `true` — продлено. Записи модели, события и `dataVersion` не меняются.
   * Истёкший срок не продлевается даже прежним token.
   */
  renewLease?(
    kind: LeaseKind,
    id: string,
    token: string,
    owner: string,
    engineVersion: string | undefined,
    until: number,
    now: number,
  ): boolean;
}

/** Вид аренды, которую хранилище держит строкой. Пока только попытки. */
export type LeaseKind = 'attempt';

/** Строка аренды попытки: кто держит попытку и до какого момента. */
export interface AttemptLease {
  id: string;
  token: string;
  owner: string;
  engineVersion: string | undefined;
  leaseUntil: number;
}

/** Результат транзакции не может быть Promise: внутри нельзя ждать внешней работы. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Транзакционный порт состояния исполнения.
 *
 * Договор, который проверяет общий набор тестов обоих адаптеров:
 * - `transact` сериализуем: два процесса над одной базой не видят частичных
 *   записей друг друга, вторая транзакция видит результат первой;
 * - исключение внутри `fn` откатывает все изменения и события;
 * - `fn` синхронна; адаптер отклоняет возврат Promise;
 * - вложенный `transact` выполняется в той же транзакции и видит её
 *   несохранённые изменения; исключение во вложенном откатывает только его
 *   изменения и события; изменения вложенного и внешнего сохраняются оба;
 * - события транзакции — только явно записанные `emit`; возвращаемое `fn`
 *   значение в журнал не попадает (в нём бывают токены владения);
 * - событие фиксируется вместе с транзакцией, даже если она не изменила
 *   записей модели (только `emit` или только локальная запись и `emit`);
 * - `kind === 'heartbeat'` продлевает только сроки владения и не создаёт события;
 *   у адаптера со строками аренды (`renewLease`) продление попытки меняет
 *   только её строку: документ, записи модели и `dataVersion` прежние;
 * - аренда попытки (D53): `putAttempt` активной попытки пишет её строку
 *   аренды (token, владелец, версия движка, `leaseUntil`) той же
 *   транзакцией, неактивной — удаляет; чтение попытки (`attempt`,
 *   `attempts`, `activeAttempts`) отдаёт срок из строки, пока token строки
 *   равен token попытки, а без такой строки у активной попытки срок 0
 *   (аренды нет). Правило «максимум строки и документа» не действует;
 * - внутри `fn` допустим один синхронный внешний эффект — CAS продвижения
 *   target ref (`git update-ref <ref> <new> <old>`) при приёмке: он
 *   выполняется до фиксации, и его отказ откатывает транзакцию. Падение
 *   процесса между update-ref и фиксацией разбирает recovery по
 *   сохранённому integration SHA.
 *
 * Правила переходов (claim, finish, fencing, приёмка) реализует движок
 * поверх этого порта; адаптер не принимает решений и не меняет их.
 */
export interface ExecutionStore {
  readonly stateVersion: number;
  transact<T>(kind: TransactionKind, fn: (tx: ExecutionTransaction) => NotPromise<T>): T;
  read<T>(fn: (view: ExecutionView) => NotPromise<T>): T;
  /**
   * События строго после `after`, по возрастанию `seq`. Тип, которого эта
   * версия не знает, возвращается `UnknownRunEvent` (`readRunEvent`), а не
   * обрывает список.
   */
  events(after?: number, limit?: number): RunEvent[];
  close(): void;
}

/* ------------------------------------------------------------------ */
/* RuntimeAdapter                                                      */
/* ------------------------------------------------------------------ */

/**
 * Задача вызова. `review-refute` (0.1.0-alpha.70) — второй проход ревью:
 * reviewer только читает, ответ — `refuteResultSchema`.
 */
export type RuntimeTask =
  'implement' | 'review-code' | 'review-refute' | 'review-plan' | 'review-contract' | 'plan';

export interface SandboxSpec {
  mode: 'os' | 'none';
  /** Каталоги, доступные на запись; всё остальное — только чтение или закрыто. */
  writable: string[];
  /** Пути, закрытые и на чтение: состояние controller, учётные данные, чужие checkout. */
  denied: string[];
  /** Что внутри закрытого снова открыто на чтение (свой worktree внутри каталога состояния). */
  readable?: string[];
  /**
   * Корни рабочих деревьев вне каталога состояния: закрыты целиком, как
   * каталог состояния; свой checkout открыт более конкретным разрешением
   * (`writable`, `readable`).
   */
  checkouts?: string[];
  network: { domains: string[] };
  /**
   * Облегчённый режим (alpha.69, только исполнитель): собственная песочница
   * runtime снята — сеть, Docker, браузер, процессы открыты. `guard` —
   * граница записи: пути, куда процесс runtime и его потомки могут писать
   * (рабочее дерево, временный каталог, кеши); адаптер добавляет состояние
   * своего CLI. Нет `guard` — без границы (`writeGuard.off` или
   * `isolation.mode: none`). Нет поля — прежняя изоляция.
   */
  light?: {
    guard?: string[];
    /** Закрыто на чтение (ревью 3: общий stash владельца). */
    guardDenyRead?: string[];
    /**
     * Постоянный домашний каталог CLI работы (тонкий режим, alpha.73):
     * в нём сессия, которую продолжит следующая сдача; адаптер его не
     * удаляет, копию входа обновляет. Нет — свой каталог на вызов.
     */
    home?: string;
  };
}

export interface RuntimeRequest {
  /** Идентификатор вызова для учёта и диагностики. */
  callId: string;
  task: RuntimeTask;
  /**
   * Предмет вызова исполнения: поручение, попытка и фаза. Адаптер хоста
   * может найти по нему свои сведения о задаче; в запросе модели их нет.
   */
  subject?: { workId: string; attemptId: string; phase: string };
  binding: RuntimeBinding;
  cwd: string;
  prompt: string;
  /** JSON Schema структурированного ответа; ответ вне схемы — отказ, не самооценка. */
  outputSchema?: Record<string, unknown>;
  /**
   * Сессия всегда новая для reviewer и planner. `continue` разрешён только
   * writer той же работы (тонкий режим, адаптер с `sessionContinue`);
   * reviewer не получает ID сессии writer.
   */
  session:
    /** `id` — ID новой сессии, заданный хостом (claude `--session-id`, тонкий режим). */
    | { kind: 'fresh'; id?: string }
    | { kind: 'continue'; id: string }
    /**
     * Новая сессия writer, ответвлённая от сессии исследования работы
     * (0.1.0-alpha.70, `claude --resume <id> --fork-session`): только writer
     * и только у адаптера с `RuntimeCapabilities.sessionFork`. Reviewer —
     * всегда `fresh`.
     */
    | { kind: 'fork'; id: string };
  sandbox: SandboxSpec;
  timeoutMs: number;
  env: Record<string, string>;
  /** Каталог служебных файлов вызова (схема ответа, журнал); вне worktree. */
  artifactDir?: string;
  /** Значения, которые маскируются в тексте ответа, журнале и диагностике. */
  secrets?: string[];
  /**
   * Сервер проверок reviewer с пределами controller (только ревью кода).
   * Адаптер подключает его к CLI как MCP-сервер; переменные окружения
   * передаются серверу по имени, значения на диск не пишутся.
   */
  probe?: ProbeServer;
  /**
   * История находок ревью кода в структурированном виде (docs/review-protocol.md)
   * — те же данные, что раздел запроса: адаптеру без модели не нужно разбирать
   * текст. Передаётся только адаптеру с `RuntimeCapabilities.reviewProtocol`.
   * `open` — находки, каждой из которых ответ обязан назвать ровно один переход
   * в `previous` (`{id, status: open|closed|withdrawn, basis}`); `closed` —
   * история: повторно — только явное открытие (`status: open`).
   */
  findings?: ReviewRequestFindings;
}

/** Находки ревью кода, выданные controller, для запроса reviewer. */
export interface ReviewRequestFindings {
  scope: string;
  open: ReviewRequestFinding[];
  closed: ReviewRequestFinding[];
}
export interface ReviewRequestFinding {
  /** ID, выданный controller (SHA-256 hex): только им ссылается ответ. */
  id: string;
  severity: string;
  message: string;
  path: string | null;
  line: number | null;
  status: 'open' | 'closed' | 'withdrawn';
  origin: { runId: string; phase: 'candidate' | 'integration'; sha: string; round: number };
  basis?: string;
}

/** Команда запуска сервера проверок reviewer и его пределы. */
export interface ProbeServer {
  command: string;
  args: string[];
  /** Имена переменных окружения, которые CLI передаёт серверу. */
  env: string[];
  commandTimeoutMs: number;
  /**
   * Наибольший предел одного запуска (команда или объявленный gate, P14a-8,
   * alpha.79): по нему CLI ставит срок вызова инструмента; нет — `commandTimeoutMs`.
   */
  runCapMs?: number;
}

export interface RuntimeResponse {
  status: 'ok' | 'failed' | 'timeout' | 'cancelled' | 'unavailable';
  /**
   * Сырой структурированный ответ — вход парсера. Движок разбирает его
   * `implementationResultSchema`/`reviewResultSchema`; невалидный ответ —
   * отказ, а не самооценка.
   */
  output?: unknown;
  /** Модель, о которой сообщил runtime (по ней выбирается тариф); `null` — не сообщил. */
  model: string | null;
  /** Версия CLI runtime (`<runtime> --version`); `null` — неизвестна. */
  runtimeVersion: string | null;
  /** Текст ответа после маскирования секретов. */
  text: string;
  sessionId?: string;
  usage: Usage;
  /**
   * Безопасная диагностика: код выхода, причина, путь сохранённого журнала.
   * `contextExhausted` — runtime сам сообщил, что запрос не помещается в окно
   * контекста модели, и какой предел (у claude — `terminal_reason` итогового
   * события); движок относит такой отказ к классу `context-exhausted`, а не
   * к тексту причины. Необязательное поле: адаптер без него — прежняя
   * семантика.
   */
  diagnostics: {
    exitCode: number | null;
    reason?: string;
    log?: string;
    contextExhausted?: ContextLimit;
    /** Продолжение сессии writer не началось: сессии нет у CLI (alpha.73). */
    sessionLost?: boolean;
  };
  /** Что reviewer выполнил по событиям runtime (только для ревью). */
  inspection?: NonNullable<EvidenceRecord['inspection']>;
}

export interface RuntimeCapabilities {
  runtime: RuntimeName;
  version?: string;
  structuredOutput: boolean;
  sandbox: ('os' | 'none')[];
  cancellation: boolean;
  usage: boolean;
  /** Это управляемая подделка (fixture), а не живая модель. */
  fixture: boolean;
  /**
   * Версия протокола переходов находок ревью кода, которую адаптер передаёт
   * reviewer (docs/review-protocol.md): запрос с выданными controller ID
   * находок и ответ с переходом каждой. Нет поля — адаптер прежней версии:
   * переходы не требуются (семантика alpha.5), ошибка формата ответа
   * по-прежнему отделена от содержательного отказа. Необязательное поле.
   */
  reviewProtocol?: 1;
  /**
   * Адаптер умеет ответвить новую сессию writer от сохранённой сессии
   * исследования (`session.kind: fork`, 0.1.0-alpha.70). Нет поля — нет:
   * исследование передаётся только текстом в стабильном префиксе запроса.
   */
  sessionFork?: boolean;
  /**
   * Адаптер продолжает сессию writer (`session.kind: continue`, alpha.73,
   * тонкий режим): CLI умеет resume со структурированным ответом. Нет поля — нет.
   */
  sessionContinue?: boolean;
}

export interface RuntimeAdapter {
  readonly runtime: RuntimeName;
  capabilities(): Promise<RuntimeCapabilities>;
  /** Отмена через `signal` завершает все процессы вызова, включая дочерние. */
  invoke(request: RuntimeRequest, signal: AbortSignal): Promise<RuntimeResponse>;
}

/* ------------------------------------------------------------------ */
/* Connectors                                                          */
/* ------------------------------------------------------------------ */

/**
 * Источник поручений. Повторное чтение той же редакции возвращает тот же
 * граф и не создаёт нового запуска: запуск идемпотентен по (connector, ref,
 * revision, digest).
 */
export interface WorkSource {
  readonly id: string;
  fetch(ref: string): Promise<{ graph: WorkGraph; source: SourceRef }>;
  /** Текущая редакция записи в источнике — для обнаружения конфликта при доставке. */
  revision(ref: string): Promise<string | undefined>;
  /**
   * Доверяет ли источник receipt внешней предпосылки. По умолчанию — нет;
   * доверие не отменяет проверку доступности result SHA в target ref.
   */
  trusts(prerequisite: Prerequisite): Promise<boolean>;
}

/** Источник закрепляемого контекста; не требует хранилища задач. */
export interface ContextSource {
  readonly id: string;
  snapshot(ids: string[], at: { repositoryId: string; sha?: string }): Promise<ContextSnapshot>;
}

export type DeliveryOutcome =
  | { status: 'delivered'; receipt?: string }
  | { status: 'conflict'; currentRevision: string }
  /**
   * Необязательный вариант (opt-in): мутация получателя могла примениться, но
   * доказать исход нельзя. Автоматический повтор запрещён; `operation` —
   * ключ операции для явного разбора (reconcile). Прежние получатели его не
   * возвращают.
   */
  | { status: 'uncertain'; operation: string; reason: string };

/**
 * Получатель результата. Доставка идемпотентна по `key`: повтор с тем же
 * ключом не создаёт второй записи. Получатель не может менять политику,
 * выдавать lease, ослаблять gates или ставить технический PASS — у порта
 * нет таких операций.
 */
export interface ResultSink {
  readonly id: string;
  deliver(input: { key: string; result: RunResult }): Promise<DeliveryOutcome>;
}

/* ------------------------------------------------------------------ */
/* ExecutionHost                                                       */
/* ------------------------------------------------------------------ */

/** Принятая доверенным хостом граница завершённого цикла совместной проверки. */
export interface JointBudgetCheckpoint {
  /** Успешная проверка, которую хост действительно принял. */
  readonly verificationId: string;
  /** Неизменяемый снимок завершённых проверок при принятии, включая verificationId. */
  readonly settledVerificationIds: readonly string[];
}

/**
 * Основания согласования и попыток. Формулы digest — договор хоста:
 * DevContour вычисляет их по сохранённым формулам (они включают поля
 * продукта и записаны в принятой истории), standalone — `digestOf` от
 * нейтральных структур. Движок сравнивает строки и никогда не вычисляет
 * основание хоста сам: иначе прежние согласования стали бы недействительны.
 */
export interface BasisProvider {
  /** Digest постановки, который обязано совпасть с согласованным. */
  orderDigest(work: WorkState, view: ExecutionView): string;
  /** Digest области проверок (gates, потребители). */
  scopeDigest(work: WorkState, view: ExecutionView): string;
  /** Digest политики для попытки этого поручения. */
  policyDigest(work: WorkState, view: ExecutionView): string;
  /**
   * Версия проверок попытки по формуле хоста; без неё — формула harness
   * (`effectiveChecks`). Хост с принятой историей держит свою формулу: ею
   * подписаны его записи и receipts.
   */
  checksDigest?(work: WorkState, policyDigest: string, view: ExecutionView): string;
  /**
   * Digest политики совместной проверки по формуле хоста; без неё — формула
   * harness. Хост с принятыми проверками держит свою: ею подписаны его записи.
   */
  jointPolicyDigest?(view: ExecutionView): string;
  /**
   * Основание совместной проверки набора по формуле хоста (у DevContour — снимок
   * ChangeSet: доски и задачи). `verificationId` — проверка, основание которой
   * сверяется; при начале проверки её ещё нет.
   */
  jointSpecDigest?(workIds: string[], view: ExecutionView, verificationId?: string): string;
  /**
   * Принятые хостом циклы проверки этого набора. Только доверенная локальная
   * acceptance закрывает их бюджет: один passed без принятия недостаточен.
   * Снимки фиксируются при acceptance и не расширяются при чтении. Все
   * последующие проверки набора разделяют бюджет вне объединения снимков,
   * независимо от ID набора хоста, политики, постановки и порядка истории.
   * Без hook сохраняется предел всей истории sameWorks. Вызывается внутри
   * транзакции jointStart; исключение откатывает начало проверки.
   */
  jointBudgetCheckpoints?(workIds: string[], view: ExecutionView): readonly JointBudgetCheckpoint[];
  /**
   * Основание эпизода разбора по свойству (постановка и контракты поручения)
   * по формуле хоста; без неё — формула harness (`episodeBasis`). Хост с
   * прежними эпизодами держит свою: ею подписаны их основания.
   */
  episodeBasis?(work: WorkState, view: ExecutionView): string;
  /**
   * Нормативное основание корпуса договора проверки по формуле хоста; без неё —
   * формула harness (`suiteBasis`). Хост с прежними корпусами держит свою: ею
   * записано основание его корпусов и ID их случаев.
   */
  suiteBasis?(contract: ContractDocument): string;
}

/** Причина, по которой хост не разрешает действие; `null` — разрешено. */
export type HostRefusal = {
  code: 'NOT_READY' | 'APPROVAL_STALE' | 'PAUSED';
  message: string;
} | null;

/**
 * Дополнительные условия хоста поверх правил движка. Вызываются синхронно
 * внутри той же транзакции, что и решение движка, и могут только запретить:
 * снять отказ движка, выдать lease или поставить PASS хост не может.
 *
 * DevContour проверяет здесь продуктовые условия на закреплённой версии:
 * актуальность продуктового согласования, видимость в активной ревизии доски,
 * назначение участнику, барьер активной поставки/совместной проверки, размер
 * receipt. Standalone-хост ничего не добавляет.
 */
export interface HostGuards {
  /** Можно ли выдать claim этому поручению сейчас. */
  claimable(work: WorkState, view: ExecutionView): HostRefusal;
  /** Глобальный барьер выдачи: активная поставка, операция хоста. */
  claimBarrier(view: ExecutionView): HostRefusal;
  /** Остаются ли входы попытки действительными: при claim и в каждой fenced-операции. */
  current(work: WorkState, attempt: AttemptState | undefined, view: ExecutionView): HostRefusal;
  /** Последняя проверка перед приёмкой, в транзакции приёмки, до CAS. */
  beforeAccept(work: WorkState, attempt: AttemptState, view: ExecutionView): HostRefusal;
  /**
   * Работы хоста, идущие под действующей политикой (поставка, preview):
   * применение новой политики их дожидается так же, как попыток движка.
   */
  busy?(view: ExecutionView): string[];
  /**
   * Продуктовые условия совместной проверки (у DevContour — ChangeSet не
   * принят, закреплённая проверка продуктового релиза): в каждой её записи,
   * кроме продления срока, на состоянии после записи (закреплённый manifest,
   * итог), в той же транзакции; отказ откатывает запись.
   */
  joint?(verification: JointVerificationState, view: ExecutionView, kind: string): HostRefusal;
}

/**
 * Области бюджетов. `work` — поручение; `group` — группировка хоста (у
 * DevContour — доска со всеми её ревизиями; standalone — граф); `total` —
 * вся установка. Атрибуция вызова закрепляется в `CallRecord` при вызове;
 * этот порт даёт её для нового вызова и один раз — для прежних записей.
 */
export interface BudgetScopes {
  /** Группа поручения сейчас; `undefined` — поручение вне группы. */
  groupOf(workId: string, view: ExecutionView): string | undefined;
  /** Все поручения группы, включая прежние редакции её состава. */
  members(groupId: string, view: ExecutionView): string[];
  /**
   * Атрибуция записи без закреплённых `workId`/`groupId`/`workIds`
   * (записи прежних версий): вычисляется по текущему графу один раз и
   * записывается; повторно не пересчитывается.
   */
  legacy(
    record: CallRecord,
    view: ExecutionView,
  ): Pick<CallRecord, 'workId' | 'groupId' | 'workIds'>;
}

/**
 * Согласование контрактов хостом. Хост, который сам ведёт согласование
 * контрактов (у DevContour — утверждённая редакция контракта с её историей
 * ревью), подтверждает, что редакция этого digest согласована: `null` —
 * согласована, иначе причина. Без порта согласованием служит одобренный
 * последний раунд технического ревью этого digest (`reviews`) при текущем
 * назначении reviewer. Записи ревью из сведений хоста не выдумываются.
 */
export interface ContractApprovals {
  approved(ref: { id: string; digest: string }, view: ExecutionView): HostRefusal;
}

/**
 * Продолжение после ответа на вопрос исполнителя (H02) у хоста, который ведёт
 * согласование сам и не хранит его в `graph.approval` (у DevContour —
 * согласование задачи и контекстные пакеты). Без порта движок использует
 * `graph.approval.context` и раунды ревью плана (`reviews`) — standalone.
 *
 * Все методы синхронны и вызываются внутри транзакции движка; отказ —
 * `HarnessError`, он откатывает транзакцию. Ослабить правило движка порт не
 * может: блокировку запросом, fencing, пределы попыток и бюджеты движок
 * проверяет сам до вызова порта.
 */
export interface InputHost {
  /**
   * Действующий снимок контекста поручения по сведениям хоста — то, что
   * claim закрепит в `AttemptState.pinned.contextDigest`: digest, `null` —
   * без контекста, `undefined` — хост не связывает согласование с контекстом.
   */
  contextDigestOf(work: WorkState, view: ExecutionView): string | null | undefined;
  /**
   * Согласование цели по правилам хоста: снимок `contextDigest` прошёл
   * ревью для текущей постановки, и `actor` допустим режимом согласования.
   * Возвращает раунд ревью, на котором основана цель (`null` — у хоста нет
   * раундов), или бросает `HarnessError` (`APPROVAL_REQUIRED`,
   * `REVIEW_REJECTED`, `APPROVAL_STALE`). Ничего не пишет.
   */
  review(
    work: WorkState,
    contextDigest: string | null,
    actor: 'agent' | 'operator',
    view: ExecutionView,
    /** Запрос и ответ, которые продолжаются или переносятся. */
    request: InputTargetRequest,
  ): InputTarget['review'];
  /**
   * Активировать цель в транзакции `applyInput`: после записи
   * `contextDigestOf(work)` равен `target.contextDigest`. Движок перед вызовом
   * уже проверил, что активных попыток графа нет. Вызывается и при
   * переносе ответа заменённого запроса (`carryInput`).
   */
  activate(
    tx: ExecutionTransaction,
    work: WorkState,
    target: InputTarget,
    request: InputTargetRequest,
  ): void;
  /**
   * Снимок контекста по digest — для сверки manifest ответа в цели. Нет
   * метода — локальные `context-snapshots` (`WORKSPACE_OWNER`).
   */
  snapshot?(digest: string, view: ExecutionView): ContextSnapshot | undefined;
}

/** Запрос, ответ которого продолжает или переносит `InputHost.review/activate`. */
export interface InputTargetRequest {
  id: string;
  answerDigest: string;
  /** `apply` — продолжение остановки, `carry` — перенос ответа заменённого запроса. */
  mode: 'apply' | 'carry';
}

/** Хост, внутри которого работает движок: хранилище, основания, условия и области бюджетов. */
/** Возможности хоста (`ExecutionHost.capabilities`). */
export interface HostCapabilities {
  integrationReuse?: boolean;
}

/**
 * Почему политика не может исполняться под этим хостом, или undefined:
 * явное `integrationReuse: 'identical-tree'` требует объявленной поддержки
 * хоста (без поля перенос под таким хостом просто выключен).
 */
export function integrationReuseProblem(
  policy: { integrationReuse?: string | undefined },
  host: ExecutionHost,
): string | undefined {
  if (policy.integrationReuse !== 'identical-tree' || host.capabilities?.integrationReuse)
    return undefined;
  return `integrationReuse: '${policy.integrationReuse}' требует поддержки хоста (capabilities.integrationReuse): хост этой установки записи интеграции, взятые из кандидата, не принимает`;
}

export interface ExecutionHost {
  store: ExecutionStore;
  basis: BasisProvider;
  guards: HostGuards;
  budgets: BudgetScopes;
  /** Согласование контрактов хоста; нет — по раундам технического ревью. */
  contracts?: ContractApprovals;
  /** Версия потребителя (например, DevContour); записывается в попытку рядом с версией движка. */
  consumerVersion?: string;
  /**
   * Возможности хоста, которые политика включает только с его согласия.
   * `integrationReuse` — хост принимает записи интеграции, взятые из
   * кандидата (`EvidenceRecord.reusedEvidence`), и его получатель передаёт
   * деревья проверке результата (`ReceiverContext.trees`). Без объявления
   * движок с политикой `integrationReuse` не создаётся
   * (`integrationReuseProblem`): результат не должен отклоняться хостом
   * после приёмки.
   */
  capabilities?: HostCapabilities;
  /**
   * Когда поручение стало готово к выдаче (согласовано и дождалось
   * зависимостей) — по сведениям хоста, например с учётом результатов,
   * полученных из другого clone. Записывается в `wait.readyAt` новой попытки в
   * транзакции выдачи; нет порта или `undefined` — время неизвестно и не
   * выдумывается.
   */
  readyAt?(work: WorkState, view: ExecutionView): string | undefined;
  /**
   * Согласование продолжения после ответа на вопрос исполнителя (`InputHost`).
   * Нет порта — согласование графа движка (`graph.approval`).
   */
  input?: InputHost;
}
