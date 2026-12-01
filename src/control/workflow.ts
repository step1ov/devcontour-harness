import { randomUUID } from 'node:crypto';
import {
  executionDigest,
  HarnessError,
  WORKSPACE_OWNER,
  digestOf,
  type ExecutionPolicy,
  type ExecutionStore,
  type ExecutionView,
  type NotPromise,
  type WorkflowJob,
} from '../contracts/index.ts';

/** Стадии работы над графом: 0 — ревью и согласование плана, 1 — исполнение, 2 — завершено. */
export const GRAPH_STAGES = 2;

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Порядок заданий: от старых к новым. Задания с номером постановки (`seq`) —
 * по номеру; задания прежних версий без номера старше любого с номером и
 * между собой идут по моменту `startedAt` (по времени, не по строке), затем
 * по ключу. Часы для заданий с номером не участвуют: откат или равенство
 * `startedAt` порядок не меняют.
 */
export function compareWorkflowJobs(
  a: Pick<WorkflowJob, 'seq' | 'startedAt' | 'key'>,
  b: Pick<WorkflowJob, 'seq' | 'startedAt' | 'key'>,
): number {
  if (a.seq !== undefined || b.seq !== undefined) {
    if (a.seq === undefined) return -1;
    if (b.seq === undefined) return 1;
    if (a.seq !== b.seq) return a.seq - b.seq;
  } else {
    const d = Date.parse(a.startedAt) - Date.parse(b.startedAt);
    if (d) return d;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/** Самое новое задание по `compareWorkflowJobs`; пустой список — `undefined`. */
export function newestWorkflowJob<T extends Pick<WorkflowJob, 'seq' | 'startedAt' | 'key'>>(
  jobs: readonly T[],
): T | undefined {
  return jobs.reduce<T | undefined>(
    (best, j) => (!best || compareWorkflowJobs(j, best) > 0 ? j : best),
    undefined,
  );
}

/**
 * Техническая очередь ведущего: долговечные задания над группой поручений
 * (у standalone — граф). Постановка идемпотентна по ключу (предмет и digest
 * входа); владелец задания fenced токеном и сроком; смена или удаление входа
 * делает задание `stale`; стадия сохраняется и переживает рестарт процесса;
 * автоматические восстановления считаются в задании и списываются в одной
 * транзакции с самим повтором.
 */
/**
 * Предметы заданий хоста. Хост, у которого свои предметы (например, доска
 * или набор изменений продукта), задаёт digest их входа и владельца, за
 * которым хранится задание; правила очереди — те же.
 */
export interface WorkflowSubjects {
  /**
   * Digest входа и владелец задания; нет предмета — `undefined`.
   * Недопустимый вход — `HarnessError`: постановка отклоняется с его текстом,
   * а уже поставленное задание считается устаревшим.
   */
  input(
    kind: string,
    id: string,
    view: ExecutionView,
  ): { digest: string; owner?: string } | undefined;
}

export class WorkflowQueue {
  constructor(
    private readonly store: ExecutionStore,
    private readonly policy: ExecutionPolicy,
    private readonly now: () => number = Date.now,
    private readonly subjects?: WorkflowSubjects,
  ) {}

  /** Вход задания. Без предметов хоста — граф: его digest, политика и режим согласования. */
  private bound(kind: string, id: string, view: ExecutionView) {
    if (this.subjects) return this.subjects.input(kind, id, view);
    if (kind !== 'graph')
      throw new HarnessError('INVALID_INPUT', 'Неизвестный вид задания: ' + kind);
    const graph = view.graph(id);
    if (!graph) return undefined;
    return {
      digest: digestOf({
        kind,
        id,
        graph: graph.digest,
        policy: executionDigest(this.policy),
        approvalMode: this.policy.approvalMode,
      }),
    };
  }

  /** Digest входа задания; нет предмета — `undefined`. */
  input(kind: string, id: string, view: ExecutionView) {
    return this.bound(kind, id, view)?.digest;
  }

  /**
   * Продолжит ли задание работу: вход не изменился и либо стадию сейчас ведёт
   * действующий владелец (выданная попытка уже засчитана), либо следующая
   * выдача ещё разрешена — те же условия, что у `claim`, но без записи.
   * Им пользуется диагностика.
   */
  continues(job: WorkflowJob, view: ExecutionView, options: { reconfigureApplies?: boolean } = {}) {
    // Пока применяется политика, стадии не начинаются (как в `claim`) — если
    // только этот процесс не применит запрос сам до выдачи стадии.
    const control = view.control();
    if (
      !options.reconfigureApplies &&
      (control.pauseReason === 'reconfigure' ||
        (control.reconfigure && !control.reconfigure.appliedAt))
    )
      return false;
    const held = job.status === 'running' && job.leaseUntil! > this.now();
    const claimable =
      (job.status === 'queued' || job.status === 'running') && job.attempts < job.maxAttempts;
    return (held || claimable) && this.current(job, view);
  }

  private current(job: WorkflowJob, view: ExecutionView) {
    try {
      const bound = this.bound(job.kind, job.id, view);
      return bound?.digest === job.inputDigest && bound.owner === job.owner;
    } catch (error) {
      // Удалённый или ставший недопустимым предмет — устаревшее задание, а не
      // повод блокировать все следующие.
      if (error instanceof HarnessError) return false;
      throw error;
    }
  }

  private static owner(owner?: string) {
    return owner ?? WORKSPACE_OWNER;
  }

  /** Задания владельца (по умолчанию — общие), от старых к новым (`compareWorkflowJobs`). */
  list(owner?: string) {
    return this.store.read((v) =>
      v
        .locals('workflow-jobs', WorkflowQueue.owner(owner))
        .map((r) => r.value)
        .sort(compareWorkflowJobs),
    );
  }

  get(key: string, owner?: string) {
    const job = this.store.read((v) => v.local('workflow-jobs', WorkflowQueue.owner(owner), key));
    if (!job) throw new HarnessError('NOT_FOUND', 'Задание не найдено: ' + key);
    return job;
  }

  /** Безопасное представление задания: без токена и срока владения. */
  view(key: string, owner?: string) {
    const job = this.get(key, owner);
    return {
      key: job.key,
      kind: job.kind,
      id: job.id,
      stage: job.stage,
      status: job.status,
      attempts: job.attempts,
      repairs: job.repairs ?? 0,
      repairBudget: this.policy.repairBudget,
      ...(job.error ? { error: job.error } : {}),
      history: job.history.slice(-20),
    };
  }

  /** Поставить задание; повтор того же входа возвращает прежнее, другой автор — отказ. */
  start(input: {
    kind: string;
    id: string;
    authorRuntime: WorkflowJob['authorRuntime'];
    maxAttempts?: number;
  }) {
    return this.store.transact('workflow.updated', (tx) => {
      const bound = this.bound(input.kind, input.id, tx);
      if (!bound) throw new HarnessError('NOT_FOUND', 'Предмет задания не найден: ' + input.id);
      const digest = bound.digest;
      const key = digestOf({ kind: input.kind, id: input.id, input: digest });
      const old = tx.local('workflow-jobs', WorkflowQueue.owner(bound.owner), key);
      if (old) {
        if (old.authorRuntime !== input.authorRuntime)
          throw new HarnessError(
            'INVALID_INPUT',
            'Runtime автора уже закреплён за этим входом: ' + old.authorRuntime,
          );
        return old;
      }
      const job: WorkflowJob = {
        kind: input.kind,
        id: input.id,
        authorRuntime: input.authorRuntime,
        maxAttempts: input.maxAttempts ?? 3,
        key,
        ...(bound.owner ? { owner: bound.owner } : {}),
        inputDigest: digest,
        stage: 0,
        attempts: 0,
        status: 'queued',
        startedAt: iso(this.now()),
        // Номер постановки — следующий за наибольшим в хранилище (все
        // владельцы): задания не удаляются, номер растёт и переживает рестарт.
        seq: 1 + tx.locals('workflow-jobs').reduce((max, r) => Math.max(max, r.value.seq ?? 0), 0),
        history: [],
      };
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), key, job);
      return job;
    });
  }

  /**
   * Взять стадию задания. Пока применяется политика, стадии не начинаются:
   * они читали бы прежний контекст. Изменившийся вход — `stale`; исчерпанные
   * попытки стадии — `failed`. Чужое действующее владение не перехватывается.
   */
  claim(key: string, owner?: string) {
    return this.store.transact('workflow.updated', (tx) => {
      // Пока политика применяется — и до паузы операции, по самому запросу, — стадии не начинаются.
      const control = tx.control();
      if (
        control.pauseReason === 'reconfigure' ||
        (control.reconfigure && !control.reconfigure.appliedAt)
      )
        return undefined;
      const job = tx.local('workflow-jobs', WorkflowQueue.owner(owner), key);
      if (!job) throw new HarnessError('NOT_FOUND', 'Задание не найдено: ' + key);
      if (
        !['queued', 'running'].includes(job.status) ||
        (job.status === 'running' && job.leaseUntil! > this.now())
      )
        return undefined;
      const next: WorkflowJob = { ...job, history: [...job.history] };
      if (!this.current(job, tx)) {
        next.status = 'stale';
        next.error = 'Вход задания изменился или удалён';
        delete next.token;
        delete next.leaseUntil;
      } else if (job.attempts >= job.maxAttempts) {
        next.status = 'failed';
        next.error = 'Исчерпаны попытки стадии';
        delete next.token;
        delete next.leaseUntil;
      } else {
        next.status = 'running';
        next.token = randomUUID();
        next.leaseUntil = this.now() + this.policy.leaseMs;
        next.attempts = job.attempts + 1;
      }
      if (next.status !== 'running') next.finishedAt = iso(this.now());
      next.history.push({ at: iso(this.now()), stage: job.stage, event: next.status });
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(owner), key, next);
      return next.status === 'running' ? next : undefined;
    });
  }

  /** Владение заданием и актуальность входа; иначе — отказ. */
  guard(job: WorkflowJob, view?: ExecutionView) {
    const check = (v: ExecutionView) => {
      const current = v.local('workflow-jobs', WorkflowQueue.owner(job.owner), job.key);
      if (
        current?.status !== 'running' ||
        current.token !== job.token ||
        current.leaseUntil! <= this.now()
      )
        throw new HarnessError('LEASE_STALE', 'Владение заданием утрачено');
      if (!this.current(job, v)) throw new HarnessError('APPROVAL_STALE', 'Вход задания изменился');
      return current;
    };
    return view ? check(view) : this.store.read(check);
  }

  /** Запись в истории задания без смены стадии (отказ, отложенный до следующего цикла). */
  note(job: WorkflowJob, event: string) {
    this.store.transact('workflow.updated', (tx) => {
      const current = this.guard(job, tx);
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), job.key, {
        ...current,
        history: [
          ...current.history,
          { at: iso(this.now()), stage: job.stage, event: event.slice(0, 500) },
        ],
      });
    });
  }

  heartbeat(job: WorkflowJob) {
    this.store.transact('workflow.updated', (tx) => {
      const current = this.guard(job, tx);
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), job.key, {
        ...current,
        leaseUntil: this.now() + this.policy.leaseMs,
      });
    });
  }

  /**
   * Завершить стадию. `wait` — стадия ждёт доменного состояния (повтор,
   * пауза) и внешнего действия не выполняла: попытка стадии возвращается, а
   * её запись о захвате снимается. Именно запись о захвате: последним в
   * истории может стоять решение о восстановлении, и оно должно остаться.
   */
  finish(job: WorkflowJob, wait = false, stages = GRAPH_STAGES) {
    return this.store.transact('workflow.updated', (tx) => {
      const current = this.guard(job, tx);
      const next: WorkflowJob = { ...current, history: [...current.history] };
      if (!wait) {
        next.stage = current.stage + 1;
        next.attempts = 0;
      } else {
        next.attempts = current.attempts - 1;
        const claimed = next.history.map((h) => h.event).lastIndexOf('running');
        if (claimed >= 0) next.history.splice(claimed, 1);
      }
      next.status = next.stage >= stages ? 'completed' : 'queued';
      if (next.status === 'completed') next.finishedAt = iso(this.now());
      // Счётчик попыток — бюджет текущей стадии, и следующая стадия начинает
      // его с нуля. У завершённого задания следующей стадии нет: счётчик
      // показывает, сколько попыток стадий задание израсходовало всего (захваты
      // `running` в истории; захват стадии, ответившей «жду», из неё снят).
      if (next.status === 'completed')
        next.attempts = next.history.filter((h) => h.event === 'running').length;
      delete next.token;
      delete next.leaseUntil;
      delete next.error;
      if (!wait) next.history.push({ at: iso(this.now()), stage: job.stage, event: 'completed' });
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), job.key, next);
      return next;
    });
  }

  /**
   * Отказ стадии: прерванная — снова в очереди, изменившийся вход — `stale`,
   * иначе `failed`. Новый статус — событие истории; остановленное задание
   * (`failed`, `stale`) получает время окончания.
   */
  fail(job: WorkflowJob, message: string, interrupted = false) {
    this.store.transact('workflow.updated', (tx) => {
      const current = tx.local('workflow-jobs', WorkflowQueue.owner(job.owner), job.key);
      if (!current || current.token !== job.token || current.status !== 'running') return;
      const at = iso(this.now());
      const status = !this.current(job, tx) ? 'stale' : interrupted ? 'queued' : 'failed';
      const next: WorkflowJob = {
        ...current,
        status,
        error: message.slice(0, 1000),
        history: [...current.history, { at, stage: current.stage, event: status }],
        ...(status === 'queued' ? {} : { finishedAt: at }),
      };
      delete next.token;
      delete next.leaseUntil;
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), job.key, next);
    });
  }

  /**
   * Записать восстановление и выполнить его одной транзакцией. Счётчик и само
   * действие неразделимы: прерывание между ними дало бы либо повтор без учёта
   * (цикл крутился бы мимо бюджета), либо учёт без повтора.
   */
  repair<T>(
    job: WorkflowJob,
    event: string,
    apply: () => NotPromise<T>,
    /** Повтор не тратит бюджет восстановлений (alpha.81: недоступный провайдер). */
    free = false,
  ) {
    return this.store.transact('task.retry', (tx) => {
      const current = this.guard(job, tx);
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(job.owner), job.key, {
        ...current,
        repairs: (current.repairs ?? 0) + (free ? 0 : 1),
        history: [...current.history, { at: iso(this.now()), stage: job.stage, event }],
      });
      return apply();
    });
  }

  /** Повтор остановленного задания — решение человека, в пределах попыток стадии. */
  retry(key: string, owner?: string) {
    return this.store.transact('workflow.updated', (tx) => {
      const job = tx.local('workflow-jobs', WorkflowQueue.owner(owner), key);
      if (!job) throw new HarnessError('NOT_FOUND', 'Задание не найдено: ' + key);
      if (job.status !== 'failed' || job.attempts >= job.maxAttempts)
        throw new HarnessError(
          'NOT_READY',
          'Повтор задания недоступен; проверьте статус и попытки',
        );
      if (!this.current(job, tx))
        throw new HarnessError('APPROVAL_STALE', 'Вход задания изменился: нужно новое задание');
      const next: WorkflowJob = {
        ...job,
        status: 'queued',
        history: [...job.history, { at: iso(this.now()), stage: job.stage, event: 'queued' }],
      };
      delete next.error;
      delete next.finishedAt;
      tx.putLocal('workflow-jobs', WorkflowQueue.owner(owner), key, next);
      return next;
    });
  }
}
