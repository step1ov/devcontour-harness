import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  HarnessError,
  stallSweepOf,
  type EnvironmentCause,
  type EvidenceRecord,
  type ExecutionPolicy,
  type RunEventPayload,
  strictSandbox,
  hostEnvironment,
} from '../contracts/index.ts';
import { livenessPayload, superviseStalls } from '../engine/stall-sweep.ts';
import { TaskFailure } from '../engine/failure.ts';
import { git } from '../environment/process.ts';
import { composeProjectDown } from '../environment/compose-env.ts';
import {
  allocateAttemptPorts,
  attemptEnvFile,
  attemptSecrets,
  attemptVariables,
  composeProjectName,
  type AttemptPorts,
} from '../environment/attempt-ports.ts';
import {
  executionEnvironment,
  preparation,
  preparesTree,
  runSteps,
  withEnvironment,
  type SetupRetryOptions,
  type StepOutcome,
} from '../environment/lifecycle.ts';
import { defaultResourceDatabase, withResources } from '../environment/resources.ts';
import { removeSnapshots, snapshotDependencies, type DependencySnapshot } from './dependencies.ts';
import { GATE_SILENT_FAILURE, reapedFailure, runGate, type Boundary } from './gates.ts';
import { checkoutPath, chooseCheckoutRoot } from '../environment/checkout-root.ts';
import { RUN_END_MARKER, RUN_PID_MARKER } from '../environment/controller-temp.ts';
import {
  dependencyStoreRoot,
  materializeStore,
  seedSourcesText,
  type StoreContext,
} from './dependency-store.ts';
import { credentialPaths } from '../environment/isolation.ts';
import { explicitPrerequisites, orderedScope, standaloneScope } from './gate-scope.ts';

type Repo = ExecutionPolicy['repositories'][number];

/** Что нужно проверке на SHA от controller (как у эксперимента выполнимости). */
export interface GatesAtContext {
  policy: ExecutionPolicy;
  /** Каталог состояния: здесь логи, а при прежнем размещении — и рабочее дерево со снимками. */
  stateDir: string;
  /**
   * Корень рабочего дерева и снимков зависимостей проверки
   * (`<checkoutRoot>/<repositoryId>/gates-at/<id>`). Без него —
   * `chooseCheckoutRoot` по каталогу состояния и репозиториям политики.
   */
  checkoutRoot?: string;
  repoPath(repo: Repo): string;
  /** Закрытое проверке и открытое внутри него — та же граница, что у gates попыток. */
  boundary(): Boundary;
  environment?: NodeJS.ProcessEnv;
  resourceDatabase?: string;
  /**
   * Явная команда оператора (`harness smoke`, `harness gates`): сборка seed,
   * недавно упавшая из-за сети реестра, повторяется сразу (alpha.64).
   */
  retryStoreNetworkFailure?: boolean;
}

export interface GatesAtInput {
  /** Идентификатор проверки: `runId` её evidence и `DEVCONTOUR_RUN_ID` gates. */
  id?: string;
  repositoryId: string;
  /** Проверяемый коммит; evidence привязано к нему. */
  sha: string;
  /** Gates профиля; их предпосылки (`dependsOn`) добавляются и идут первыми. */
  gates: string[];
  /**
   * Запись evidence под fencing хоста. Бросок прерывает проверку: хост,
   * утративший право записи, результата не получает.
   */
  record(evidence: EvidenceRecord): void;
  signal?: AbortSignal;
  /**
   * Остановиться на первом непрошедшем gate: следующие gates не исполняются
   * и названы в `skipped`, а не в `failures`. Нет — исполняются все (провал
   * не скрывает исход остальных).
   */
  failFast?: boolean;
  /**
   * Gates, покрытые другим gate этой же проверки (alpha.83,
   * `coveredSkips`): не исполняются и названы в `covered` результата —
   * их исход даёт покрывающий gate. Покрывающий gate сам в списке не стоит.
   */
  covered?: readonly { gate: string; by: string; reason: string }[];
  /**
   * Переход живости проверки по обходу зависших (`stallSweep`), в обоих
   * режимах: при `report` — единственный путь узнать о зависании до конца
   * проверки. Нагрузка — как у события `attempt.liveness`.
   */
  onLiveness?(report: LivenessReport): void;
  /**
   * Только окружение (`harness smoke`): снимки зависимостей, рабочее дерево,
   * lifecycle `setup`/`ready`, хранилище зависимостей, `prepare` и
   * `teardown` — без gates. `gates` тогда может быть пустым: он лишь сужает
   * ресурсы, которые держит проверка (нет — ресурсы всех gates репозитория).
   */
  lifecycleOnly?: boolean;
  /**
   * Исход каждого шага окружения по мере исполнения: шаги lifecycle и
   * `prepare` (`StepOutcome` из `runSteps`), а также стадии `dependencies`,
   * `worktree` и `dependency-store` (без кода выхода).
   */
  onStep?(step: StepOutcome): void;
  /**
   * Только окружение: вызов после `prepare` в подготовленном дереве, пока
   * службы lifecycle подняты (`harness smoke --writer-probe`). Граница —
   * та же, что у gates этой проверки.
   */
  afterPrepare?(ctx: {
    cwd: string;
    boundary: { hidden: string[]; readable: string[]; checkouts: string[] };
    signal: AbortSignal;
  }): Promise<void>;
  /**
   * Чистое окружение команд gates (alpha.85, проход ревью выпуска): PATH,
   * HOME, TMPDIR, USER, локаль, `CI=1`, toolchain политики и окружение,
   * объявленное политикой (`environment` политики и репозитория), — без
   * переменных harness (`HARNESS_*`, файл окружения попытки), DevContour
   * (`DEVCONTOUR_*`), попытки и портов; имя проекта compose — своё имя
   * прогона (стек снимается после прогона). Неотслеживаемые файлы `.env*`
   * дерева (кроме примеров, файлов игнорируемых каталогов и `env_file`
   * compose) убираются перед gates. Подготовка и lifecycle — как обычно.
   */
  cleanEnvironment?: boolean;
  /**
   * Повтор упавшего шага lifecycle `setup`/`ready` (alpha.86, A2; ревью
   * выпуска): один повтор после паузы, сборка compose — по одной службе.
   */
  setupRetry?: SetupRetryOptions;
  /**
   * Окружение прогона поднято: lifecycle `setup`/`ready`
   * прошёл, дальше — хранилище, prepare и gates. Проход в чистом окружении
   * ревью выпуска начинает свой setup только после этого.
   */
  onEnvironmentReady?: () => void;
}

/** Локаль хоста — и в чистом окружении gates (alpha.85). */
const CLEAN_ENV_LOCALE = ['LANG', 'LC_ALL', 'LC_CTYPE'];

/**
 * Переменные, которых нет в чистом окружении gates (alpha.85): harness
 * (`HARNESS_*`, в том числе файл окружения попытки), DevContour
 * (`DEVCONTOUR_*`); переменные попытки и порты убираются по именам.
 */
const harnessVariable = (key: string) => /^(?:HARNESS_|DEVCONTOUR_)/.test(key);

/** Файл окружения, который читает загрузчик `.env` (не пример). */
const dotenvFile = (path: string) => {
  const name = path.split('/').at(-1) ?? '';
  return /^\.env(?:\..+)?$/.test(name) && !/\.(?:example|sample|template|dist)$/i.test(name);
};

/** Файлы compose корня дерева: их `env_file` — часть стека, а не загрузчика `.env`. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/**
 * Пути `env_file` файлов compose корня (`env_file: .env`, список, длинная
 * форма `- path: …`) относительно корня дерева.
 */
export function composeEnvFiles(cwd: string): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    const value = raw
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(/^\.\//, '');
    if (value && !value.startsWith('/') && !value.split('/').includes('..')) out.add(value);
  };
  for (const name of COMPOSE_FILES) {
    let text: string;
    try {
      text = readFileSync(join(cwd, name), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)(?:-\s+)?env_file:\s*(.*?)\s*(?:#.*)?$/.exec(lines[i]!);
      if (!m) continue;
      const value = m[2]!;
      if (value.startsWith('['))
        for (const part of value.replace(/^\[|\]$/g, '').split(',')) add(part);
      else if (value) add(value);
      else
        for (let j = i + 1; j < lines.length; j++) {
          const item = /^(\s*)-\s+(?:path:\s*)?(.+?)\s*(?:#.*)?$/.exec(lines[j]!);
          const more = /^(\s*)(?:path|required):\s*(.+?)\s*$/.exec(lines[j]!);
          if (item && item[1]!.length >= m[1]!.length) add(item[2]!);
          else if (more && more[1]!.length > m[1]!.length) {
            if (lines[j]!.trim().startsWith('path:')) add(more[2]!);
          } else if (lines[j]!.trim()) break;
        }
    }
  }
  return out;
}

/**
 * Убрать неотслеживаемые и игнорируемые файлы `.env*` дерева проверки
 * (alpha.85): только внутри `cwd`, только файлы, которых нет в git, — не
 * внутри игнорируемых каталогов (`node_modules`, vendor: их файлы — чужие
 * пакеты) и не те, что называет `env_file` файла compose корня (стек
 * проекта и его `compose down` их читают).
 */
async function removeDotenvFiles(cwd: string): Promise<string[]> {
  // Неотслеживаемые не игнорируемые — по маске; игнорируемые — с
  // `--directory`: игнорируемый каталог одной строкой, без обхода.
  const untracked = await git(
    cwd,
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
    '--',
    '.env*',
    '*/.env*',
  ).catch(() => '');
  const ignored = await git(
    cwd,
    'ls-files',
    '-z',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ).catch(() => '');
  const keep = composeEnvFiles(cwd);
  const removed: string[] = [];
  for (const rel of new Set([...untracked.split('\0'), ...ignored.split('\0')])) {
    if (!rel || rel.endsWith('/') || !dotenvFile(rel) || keep.has(rel)) continue;
    if (rel.startsWith('/') || rel.split('/').some((p) => p === '..' || p === 'node_modules'))
      continue;
    const file = join(cwd, rel);
    if (!file.startsWith(cwd + '/')) continue;
    await rm(file, { force: true }).then(
      () => removed.push(rel),
      () => undefined,
    );
  }
  return removed;
}

/** Переход живости проверки вне попытки (нагрузка `attempt.liveness`). */
export type LivenessReport = RunEventPayload<'attempt.liveness'>;

export interface GatesAtResult {
  id: string;
  sha: string;
  /** Gates проверки в порядке исполнения (с предпосылками; не исполненные при `failFast` — и в `skipped`). */
  gates: string[];
  evidence: EvidenceRecord[];
  /** Первый непрошедший gate и причина (то же, что `failures[0]`). */
  failure?: { gate: string; message: string };
  /**
   * Все непрошедшие gates. Провал не останавливает проверку: исполняются все
   * названные gates, кроме тех, чья предпосылка не прошла (они названы здесь
   * с этой причиной и evidence не получают).
   */
  failures: {
    gate: string;
    message: string;
    /** Причина отказа среды, названная gate (`TaskFailure.diagnosis`), например `sandbox-process-list`. */
    environment?: EnvironmentCause;
  }[];
  /**
   * Gates, не исполненные после первого провала (`failFast`): не провал,
   * исход неизвестен. Нет поля — исполнены все.
   */
  skipped?: string[];
  /** Gates, не исполненные как покрытые другим gate проверки (`covered` входа). */
  covered?: { gate: string; by: string; reason: string }[];
  /**
   * Проверка прервана сигналом вызывающего или своим пределом времени
   * (`runTimeoutMs`): `gate` — исполнявшийся в тот момент, следующие gates не
   * исполнены и названы в `skipped`. Для совместимости `failures` по-прежнему
   * называет их все (прерванный — причиной прерывания, следующие — «не
   * исполнен: проверка прервана»): прерванная проверка никогда не выглядит
   * прошедшей. Поле различает отмену и провал. Остановка обходом зависших —
   * провал gate, без этого поля.
   */
  interrupted?: { gate?: string; reason: string };
  /** Переходы живости за проверку (`onLiveness`); нет — проверка не замолкала. */
  liveness?: LivenessReport[];
  /**
   * Предупреждения пробы портов ресурсов: порт на всех адресах держит чужой
   * процесс, loopback свободен (например, AirPlay Receiver на macOS).
   */
  warnings?: string[];
}

/**
 * Gates компонента на закреплённом SHA вне попытки — тем же исполнением, что
 * integration поручения: отдельное рабочее дерево на SHA, снимки зависимостей
 * компонента, ресурсы gates, lifecycle и prepare компонента, окружение фазы
 * `integration`, песочница проверок и `runGate`. Каждое evidence (вида `test`,
 * фазы `integration`, на этом SHA) записывается через `record` хоста до
 * следующего gate. После gates дерево обязано остаться на SHA без изменений.
 * Рабочее дерево и снимки убираются при любом исходе.
 *
 * Нужна приёмке набора поручений, когда часть gates профиля не исполнило ни
 * одно поручение: суженные области задач — законная декомпозиция, а полный
 * профиль проверяется один раз на итоговом SHA.
 */
export async function runGatesAt(ctx: GatesAtContext, input: GatesAtInput): Promise<GatesAtResult> {
  // Свой обход зависших: команды вне попытки, записать живость некуда; при
  // `stop` зависание прерывает проверку, и отказ называет его.
  const stall = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, stall.signal]) : stall.signal;
  const policy = stallSweepOf(ctx.policy);
  const liveness: LivenessReport[] = [];
  try {
    const result = await superviseStalls(
      policy,
      (reason) => stall.abort(reason),
      () => gatesAt(ctx, { ...input, signal }),
      (change) => {
        const report = livenessPayload(change, policy.action);
        liveness.push(report);
        input.onLiveness?.(report);
      },
    );
    return liveness.length ? { ...result, liveness } : result;
  } catch (error) {
    if (stall.signal.aborted && !(error instanceof TaskFailure && error.kind === 'stalled'))
      throw new TaskFailure('stalled', (stall.signal.reason as Error).message);
    throw error;
  }
}

/** Причина остановки обходом зависших, если сигнал прерван им. */
const stalledBy = (signal?: AbortSignal) =>
  signal?.aborted && (signal.reason as Error | undefined)?.name === 'StalledError'
    ? (signal.reason as Error).message
    : undefined;

async function gatesAt(ctx: GatesAtContext, input: GatesAtInput): Promise<GatesAtResult> {
  const repo = ctx.policy.repositories.find((r) => r.id === input.repositoryId);
  if (!repo) throw new HarnessError('NOT_FOUND', 'Репозиторий не объявлен: ' + input.repositoryId);
  if (!input.gates.length && !input.lifecycleOnly)
    throw new HarnessError('INVALID_INPUT', 'Не названы gates проверки');
  for (const gid of input.gates)
    if (!repo.gates.some((g) => g.id === gid))
      throw new HarnessError('NOT_FOUND', `Gate ${gid} не объявлен в ${repo.id}`);
  // Та же область и тот же порядок, что исполнила бы попытка с областью из
  // этих gates и их предпосылок (`standaloneScope`, `orderedScope`).
  const scope = input.gates.length
    ? orderedScope(repo.gates, standaloneScope(repo.gates, input.gates))
    : repo.gates;
  // Только окружение: gates не исполняются, но их ресурсы проверка держит —
  // службы lifecycle поднимаются для них (порт, устройство).
  const gates = input.lifecycleOnly ? [] : scope;
  /** Замер стадии окружения без команды (снимки, дерево, хранилище). */
  const staged = async <T>(
    stage: string,
    action: () => Promise<T>,
    detail?: (result: T) => string | undefined,
    unused?: (result: T) => boolean,
  ) => {
    const started = Date.now();
    const outcome = (ok: boolean, note?: string, idle?: boolean) =>
      input.onStep?.({
        stage,
        id: stage,
        durationMs: Date.now() - started,
        ok,
        timedOut: false,
        aborted: signal.aborted,
        ...(note ? { detail: note } : {}),
        ...(idle ? { unused: true } : {}),
      });
    try {
      const result = await action();
      outcome(true, detail?.(result), unused?.(result));
      return result;
    } catch (error) {
      outcome(false);
      throw error;
    }
  };
  const id = input.id ?? 'GA-' + randomUUID();
  const path = ctx.repoPath(repo);
  await git(path, 'cat-file', '-e', `${input.sha}^{commit}`).catch(() => {
    throw new HarnessError('NOT_FOUND', `Commit ${input.sha} недоступен в ${repo.id}`);
  });
  const root = join(ctx.stateDir, 'gates-at', id);
  // Рабочее дерево и снимки — под корнем вне дерева, если каталог состояния
  // лежит внутри репозитория; логи остаются в каталоге состояния.
  const placement = chooseCheckoutRoot({
    stateDirs: [ctx.stateDir],
    repositories: ctx.policy.repositories.map((r) => ctx.repoPath(r)),
    hidden: [...ctx.boundary().hidden, ...credentialPaths()],
    ...(ctx.checkoutRoot ? { configured: ctx.checkoutRoot } : {}),
  });
  const trees = checkoutPath(placement, root, repo.id, 'gates-at', id);
  const cwd = join(trees, 'worktree');
  const artifacts = join(root, 'artifacts');
  const timeout = AbortSignal.timeout(ctx.policy.runTimeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const source = ctx.environment ?? process.env;
  const evidence: EvidenceRecord[] = [];
  const failures: GatesAtResult['failures'] = [];
  const warnings: string[] = [];
  const failed = new Set<string>();
  const skipped: string[] = [];
  const coveredBy = new Map((input.covered ?? []).map((c) => [c.gate, c]));
  const covered: NonNullable<GatesAtResult['covered']> = [];
  let interrupted: GatesAtResult['interrupted'];
  /** Прерывание сигналом или пределом проверки, не обходом зависших. */
  const interruption = () => {
    if (!signal.aborted || stalledBy(input.signal)) return undefined;
    const reason = signal.reason as Error | undefined;
    return timeout.aborted
      ? `исчерпан предел проверки runTimeoutMs (${Math.round(ctx.policy.runTimeoutMs / 1000)} с)`
      : (reason?.message ?? 'проверка прервана');
  };
  let snapshots: DependencySnapshot[] = [];
  let added = false;
  let ports: AttemptPorts | undefined;
  /** Проект compose прогона (облегчённый и тонкий режимы): снимается после прогона. */
  let compose: { project: string; env: NodeJS.ProcessEnv } | undefined;
  const boundaryOf = ctx.boundary();
  const store: StoreContext = {
    policy: ctx.policy,
    root: (rid) => dependencyStoreRoot(placement, ctx.stateDir, rid),
    repoPath: (r) => ctx.repoPath(r),
    boundary: {
      hidden: boundaryOf.hidden,
      checkouts: [
        ...new Set([...(boundaryOf.checkouts ?? []), ...(placement.root ? [placement.root] : [])]),
      ],
    },
    resourceDatabase: ctx.resourceDatabase ?? defaultResourceDatabase(),
    deadline: Date.now() + ctx.policy.runTimeoutMs,
    phaseMs: ctx.policy.runTimeoutMs,
    ...(ctx.retryStoreNetworkFailure ? { retryNetworkFailure: true } : {}),
  };
  await mkdir(root, { recursive: true });
  // Метка процесса прогона: pid и время начала; уборка стеков состояния не
  // снимает стек прогона, пока этот процесс жив (и метка не старше
  // `RUN_PID_MAX_MS`); снимается в конце.
  const pidMarker = join(root, RUN_PID_MARKER);
  try {
    await mkdir(dirname(cwd), { recursive: true });
    await writeFile(pidMarker, `${process.pid} ${Date.now()}\n`).catch(() => undefined);
    await withResources(
      {
        resources: ctx.policy.resources,
        leaseMs: ctx.policy.leaseMs,
        resourceDatabase: ctx.resourceDatabase ?? defaultResourceDatabase(),
      },
      [...new Set(scope.flatMap((g) => g.resources ?? []))],
      `${ctx.stateDir}:${id}`,
      signal,
      async (signal, resources) => {
        const repos = {
          repo: (rid: string) => {
            const found = ctx.policy.repositories.find((r) => r.id === rid);
            if (!found) throw new Error('Неизвестный репозиторий: ' + rid);
            return found;
          },
          path: (r: Repo) => ctx.repoPath(r),
        };
        if (repo.dependsOn.length)
          snapshots = await staged('dependencies', () =>
            snapshotDependencies({
              repos,
              repositoryId: repo.id,
              dir: join(trees, 'dependencies'),
              artifacts,
              runId: id,
              policy: ctx.policy,
              environment: source,
              signal,
              store,
              ...(input.onStep ? { onStep: (step: StepOutcome) => input.onStep!(step) } : {}),
            }),
          );
        await staged('worktree', () => git(path, 'worktree', 'add', '--detach', cwd, input.sha));
        added = true;
        // Облегчённый режим (alpha.69): свои порты, имя проекта compose и
        // шлюз — как у попытки, чтобы прогон не столкнулся с идущими.
        const light = hostEnvironment(ctx.policy);
        if (light && ctx.policy.attemptEnv?.ports?.length)
          ports = await allocateAttemptPorts(
            ctx.policy.attemptEnv,
            ctx.resourceDatabase ?? defaultResourceDatabase(),
            `${ctx.stateDir}:${id}`,
            {
              exclude: ctx.policy.resources
                .filter((r) => r.kind === 'port')
                .map((r) => Number(r.value)),
            },
          );
        // Файл окружения прогона — как у попытки (P10-6): тестовые помощники
        // продукта читают HARNESS_ATTEMPT_ENV_FILE, env-up дописывает в него
        // порты сервисов; без файла gates попытки и прогона расходились.
        const envFile = light ? join(artifacts, attemptEnvFile(repo.id, true)) : undefined;
        const variables = light
          ? attemptVariables(
              id,
              ports?.ports ?? {},
              repo.gateway,
              repo.id,
              envFile,
              attemptSecrets(ctx.policy.attemptEnv, [ctx.policy.environment, repo.environment]),
            )
          : {};
        if (envFile) {
          await mkdir(artifacts, { recursive: true });
          await writeFile(envFile, JSON.stringify(variables, null, 2) + '\n', { mode: 0o600 });
        }
        // Чистое окружение вне облегчённого режима (ревью R2-S2): одно имя
        // проекта compose на весь прогон — и lifecycle (env-up), и gates;
        // иначе стек lifecycle шёл под именем каталога дерева, а gates
        // искали его под своим.
        const cleanProject =
          input.cleanEnvironment && !variables.COMPOSE_PROJECT_NAME
            ? composeProjectName(id, repo.id)
            : undefined;
        const execution = executionEnvironment(
          [ctx.policy.environment, repo.environment],
          {
            DEVCONTOUR_REPOSITORY_ID: repo.id,
            DEVCONTOUR_RUN_ID: id,
            DEVCONTOUR_PHASE: 'integration',
            DEVCONTOUR_RESOURCES_JSON: JSON.stringify(resources),
            DEVCONTOUR_DEPENDENCIES_JSON: JSON.stringify(snapshots),
            DEVCONTOUR_COMPONENTS_JSON: JSON.stringify({
              ...Object.fromEntries(snapshots.map((d) => [d.repositoryId, d.path])),
              [repo.id]: cwd,
            }),
            ...variables,
            ...(cleanProject ? { COMPOSE_PROJECT_NAME: cleanProject } : {}),
          },
          source,
          ctx.policy.toolchain,
        );
        const project = variables.COMPOSE_PROJECT_NAME ?? cleanProject;
        if (project) compose = { project, env: execution.env };
        if (input.onStep) execution.onStep = (step) => input.onStep!(step);
        if (input.setupRetry) execution.setupRetry = input.setupRetry;
        const boundary = ctx.boundary();
        const prepared = preparation.guard(
          strictSandbox(ctx.policy),
          cwd,
          preparesTree(repo.lifecycle ?? ctx.policy.lifecycle, repo.prepare, repo.dependencyStore),
        );
        await withEnvironment(
          repo.lifecycle ?? ctx.policy.lifecycle,
          cwd,
          join(artifacts, 'environment'),
          execution,
          signal,
          async () => {
            input.onEnvironmentReady?.();
            if (repo.dependencyStore)
              // Промах хранилища — не отказ: установка идёт обычным путём
              // (`prepare`, gates); исход и причина видны в шаге.
              await staged(
                'dependency-store',
                () => materializeStore(store, { repo, cwd, execution, signal, dir: artifacts }),
                (r) => r && `${r.outcome}${seedSourcesText(r)}${r.reason ? ': ' + r.reason : ''}`,
                // Промах — хранилище не использовано: шаг не «пройден», как в замерах `run`.
                (r) => !r || r.outcome === 'miss',
              );
            else await materializeStore(store, { repo, cwd, execution, signal, dir: artifacts });
            await runSteps(repo.prepare, cwd, join(artifacts, 'prepare'), execution, signal);
            prepared(execution);
            if (input.lifecycleOnly && input.afterPrepare)
              await input.afterPrepare({
                cwd,
                boundary: {
                  hidden: boundary.hidden,
                  readable: [...boundary.readable, ...snapshots.map((d) => d.path)],
                  checkouts: [
                    ...new Set([
                      ...(boundary.checkouts ?? []),
                      ...(placement.root ? [placement.root] : []),
                    ]),
                  ],
                },
                signal,
              });
            let reapedBy: string | undefined;
            // Чистое окружение (alpha.85): команды gates — с окружением,
            // которое объявила политика (`environment` политики и
            // репозитория), но без переменных harness, DevContour, попытки
            // и портов и без файлов `.env`; маска — прежняя. Имя проекта
            // compose — своё имя прогона (переменная docker, не harness):
            // стек прохода не делит имя с другим и снимается после него.
            let gateExecution = execution;
            if (input.cleanEnvironment) {
              const clean = executionEnvironment(
                [ctx.policy.environment, repo.environment],
                {},
                source,
                ctx.policy.toolchain,
              );
              const attemptKeys = new Set([
                ...Object.keys(variables),
                ...(ctx.policy.attemptEnv?.ports ?? []),
              ]);
              for (const k of Object.keys(clean.env))
                if (harnessVariable(k) || attemptKeys.has(k)) delete clean.env[k];
              for (const k of CLEAN_ENV_LOCALE)
                if (source[k] !== undefined) clean.env[k] = source[k];
              // Имя проекта — то же, что у lifecycle этого прогона.
              clean.env.COMPOSE_PROJECT_NAME = project ?? composeProjectName(id, repo.id);
              gateExecution = { ...clean, redact: execution.redact };
              const removed = await removeDotenvFiles(cwd);
              if (removed.length)
                warnings.push(
                  `чистое окружение: убраны файлы .env дерева проверки: ${removed.join(', ')}`,
                );
            }
            for (const gate of gates) {
              if (interrupted) {
                skipped.push(gate.id);
                failed.add(gate.id);
                failures.push({ gate: gate.id, message: 'не исполнен: проверка прервана' });
                continue;
              }
              if (input.failFast && failures.length) {
                skipped.push(gate.id);
                continue;
              }
              // Пропускается только gate, чья явная предпосылка (`dependsOn`) не
              // прошла. Провал неявной (более ранний check gate в режиме
              // порядка массива) не скрывает исход тестов: исполняются и
              // названы оба.
              // Потомки прежнего gate не остановлены: следующие gates в этом
              // дереве не исполняются — их evidence записывалось бы рядом с
              // живым писателем.
              if (reapedBy) {
                failed.add(gate.id);
                failures.push({
                  gate: gate.id,
                  message: `не исполнен: потомки проверки ${reapedBy} не остановлены, дерево не используется`,
                });
                continue;
              }
              // Покрытый gate (alpha.83): его команду исполняет другой gate
              // этой проверки; исход — у покрывающего.
              const cover = coveredBy.get(gate.id);
              if (cover && gates.some((g) => g.id === cover.by) && !coveredBy.has(cover.by)) {
                covered.push({ ...cover });
                continue;
              }
              const blocked = explicitPrerequisites(repo.gates, gate.id).filter((g) =>
                failed.has(g),
              );
              if (blocked.length) {
                failed.add(gate.id);
                failures.push({
                  gate: gate.id,
                  message: 'не исполнен: не прошла предпосылка ' + blocked.join(', '),
                });
                continue;
              }
              try {
                await runGate({
                  policy: ctx.policy,
                  record: (e) => {
                    const full: EvidenceRecord = {
                      ...e,
                      id: randomUUID(),
                      runId: id,
                      createdAt: new Date().toISOString(),
                    };
                    input.record(full);
                    evidence.push(full);
                    return full;
                  },
                  cwd,
                  sha: input.sha,
                  phase: 'integration',
                  gate,
                  artifactDir: artifacts,
                  signal,
                  execution: gateExecution,
                  boundary: {
                    hidden: boundary.hidden,
                    readable: [...boundary.readable, ...snapshots.map((d) => d.path)],
                    // Корень вне дерева закрыт (свои деревья открыты), и тогда,
                    // когда хост его в своей границе не назвал.
                    checkouts: [
                      ...new Set([
                        ...(boundary.checkouts ?? []),
                        ...(placement.root ? [placement.root] : []),
                      ]),
                    ],
                  },
                  // Генеративный gate получает seed от этой проверки; договора
                  // поручения у неё нет — прежний уровень отчёта свойств.
                  ...(gate.property
                    ? { property: { runId: id, contracts: {}, artifacts: [] } }
                    : {}),
                });
              } catch (error) {
                // Провал gate записан (`record`); прочие ошибки — отказ проверки.
                if (!(error instanceof TaskFailure) || evidence.at(-1)?.gate !== gate.id)
                  throw error;
                const reason = interruption();
                if (reason) {
                  interrupted = { gate: gate.id, reason };
                  failed.add(gate.id);
                  failures.push({ gate: gate.id, message: 'прерван: ' + reason });
                  continue;
                }
                failed.add(gate.id);
                const stalled = stalledBy(input.signal);
                failures.push({
                  gate: gate.id,
                  message: stalled ?? error.message,
                  ...(!stalled && error.kind === 'environment' && error.diagnosis
                    ? { environment: error.diagnosis }
                    : {}),
                });
                if (reapedFailure(error)) reapedBy = gate.id;
              }
            }
          },
          undefined,
          (message) => warnings.push(message),
        );
        if (interrupted) return;
        // Только окружение: отмена или предел во время teardown (у него свой
        // срок) — не PASS.
        if (input.lifecycleOnly && signal.aborted) throw signal.reason;
        if (
          (await git(cwd, 'rev-parse', 'HEAD')) !== input.sha ||
          (await git(cwd, 'status', '--porcelain', '--untracked-files=no'))
        )
          throw new Error('Проверка изменила проверяемый код');
      },
    );
  } catch (error) {
    // Прерванная до gates или между ними проверка — отмена, а не отказ среды.
    // Прерванная во время gate — результат с `interrupted` (уборка окружения
    // после прерывания может отказать тем же сигналом).
    const reason = interruption();
    if (!reason) throw error;
    if (!interrupted) throw new HarnessError('CANCELLED', 'Проверка gates прервана: ' + reason);
  } finally {
    // Стек, который gate поднял под именем проекта прогона (P12-6), — на
    // любом исходе: успех, провал, прерывание.
    if (compose) {
      const down = await composeProjectDown(compose.project, { env: compose.env, cwd: path }).catch(
        (error: unknown) => ({ present: true, ok: false, error: String(error) }),
      );
      if (down.present)
        warnings.push(
          down.ok
            ? `снят стек docker compose ${compose.project}, который gates прогона оставили поднятым` +
                ('leftovers' in down && down.leftovers
                  ? ` (с ним — контейнеров вне compose: ${down.leftovers.containers}, сетей: ${down.leftovers.networks})`
                  : '')
            : `стек docker compose ${compose.project}, оставленный gates прогона, не снят: ${(down.error ?? '').slice(0, 300)}`,
        );
    }
    try {
      ports?.release();
    } catch {
      /* аренда умершего процесса снимется при следующем выделении */
    }
    if (added) await git(path, 'worktree', 'remove', '--force', cwd).catch(() => undefined);
    await removeSnapshots(
      {
        repo: (rid) => ctx.policy.repositories.find((r) => r.id === rid)!,
        path: (r) => ctx.repoPath(r),
      },
      snapshots,
    );
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    // Пустой каталог проверки вне дерева не копится; непустой (снимок, который
    // не удалось убрать) остаётся как есть.
    if (trees !== root)
      for (const dir of [join(trees, 'dependencies'), trees])
        await rmdir(dir).catch(() => undefined);
    // Прогон кончился (и без итога — отказ setup): метка конца до снятия
    // метки процесса, чтобы уборка не сочла его идущим (alpha.87).
    await writeFile(join(root, RUN_END_MARKER), `${Date.now()}\n`).catch(() => undefined);
    // Ровно файл метки этого прогона.
    await unlink(pidMarker).catch(() => undefined);
  }
  return {
    id,
    sha: input.sha,
    gates: gates.map((g) => g.id),
    evidence,
    ...(failures.length ? { failure: failures[0] } : {}),
    failures,
    ...(skipped.length ? { skipped } : {}),
    ...(covered.length ? { covered } : {}),
    ...(interrupted ? { interrupted } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * Молчал ли тот же gate на этом коммите в прогоне `harness gates --sha`
 * (alpha.69, ревью): берётся только самый поздний итог этого gate на этом
 * коммите, и только при том же определении gate (`definition`); его
 * провал с меткой молчаливого провала — основание удержания
 * `gate-definition`. Поздний успешный прогон снимает основание.
 */
export function silentGateOnSha(
  stateDir: string,
  repositoryId: string,
  sha: string,
  gateId: string,
  definition: string,
  /**
   * Какой провал ищется: по умолчанию молчаливый (по коду в итоге, как в
   * alpha.69); `git-write` — по структурной отметке `failureSummary.gitWrite`
   * (ревью 5), не по тексту.
   */
  kind: 'silent' | 'git-write' = 'silent',
): boolean {
  const root = join(stateDir, 'gates-at');
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return false;
  }
  let newest:
    | {
        at: number;
        gate: {
          status?: string;
          summary?: string;
          message?: string;
          definition?: string;
          failureSummary?: { gitWrite?: boolean };
        };
      }
    | undefined;
  for (const name of names) {
    try {
      const raw = JSON.parse(readFileSync(join(root, name, 'result.json'), 'utf8')) as {
        at?: string;
        data?: {
          repositoryId?: string;
          sha?: string;
          gates?: {
            gate?: string;
            status?: string;
            summary?: string;
            message?: string;
            definition?: string;
            failureSummary?: { gitWrite?: boolean };
          }[];
        };
      };
      const d = raw.data;
      const at = Date.parse(raw.at ?? '');
      if (d?.repositoryId !== repositoryId || d.sha !== sha || Number.isNaN(at)) continue;
      const gate = d.gates?.find(
        (g) => g.gate === gateId && (g.status === 'passed' || g.status === 'failed'),
      );
      if (gate && (!newest || at > newest.at)) newest = { at, gate };
    } catch {
      /* чужой или неполный итог */
    }
  }
  const g = newest?.gate;
  return (
    !!g &&
    g.status === 'failed' &&
    g.definition === definition &&
    (kind === 'git-write'
      ? g.failureSummary?.gitWrite === true
      : [g.summary, g.message].some(
          (t) =>
            typeof t === 'string' &&
            (t.includes(GATE_SILENT_FAILURE) || t.includes('GATE_DEFINITION_NO_CAUSE')),
        ))
  );
}
