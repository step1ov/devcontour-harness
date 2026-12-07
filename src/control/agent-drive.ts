// `harness agent drive` (0.1.0-alpha.85, поток agent, «вариант Z»): цикл
// «агент пишет → harness ревьюирует» без ведущего. Одна обычная сессия
// агента (writer роли политики, codex или claude) пишет весь выпуск по
// постановке в своей ветке `harness/agent-<id>` в отдельном рабочем дереве
// под каталогом состояния; после каждого хода harness запускает ревью
// выпуска (`review-release` с договором из файлов: полный прогон gates
// параллельно с проходами reviewer) на base..HEAD ветки, блокирующие находки
// уходят той же сессии одним сообщением (продолжение сессии), неблокирующие
// только записываются. Одобренный раунд с зелёными gates — выпуск готов сам
// (решение владельца Z-D3): цель (`harness/accepted`) продвигается на HEAD
// ветки (fast-forward с CAS), никого не будят. Предел раундов, «новых
// больше, чем закрытых», вопрос агента владельцу и цель, ушедшая вбок, —
// выход owner (код 20); повтор драйвера продолжает с записанного места.
//
// Ни работ, ни графов, ни попыток, ни gates и ревью сдачи, ни отказов
// protectedPaths: рамки постановки держит ревью выпуска (решение Z-D5).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  AGENT_LOOP_VERSION,
  HarnessError,
  agentReleaseRounds,
  roleBinding,
  sha256,
  type AgentDriveData,
  type AgentLoop,
  type AgentQuestion,
  type AgentRound,
  type AgentTokens,
  type AgentTurn,
  type CodeReviewRecord,
  type ExecutionPolicy,
  WORKSPACE_OWNER,
} from '../contracts/index.ts';
import { SESSION_NOT_FOUND } from '../agents/cli-adapter.ts';
import { usageStream } from '../agents/usage.ts';
import { git } from '../environment/process.ts';
import { sweepStateControllerTemp } from '../environment/controller-temp.ts';
import {
  acquireDriveLock,
  agentBranch,
  agentLoopView,
  agentProjectName,
  agentWorktreeName,
  answersUpdateText,
  releaseDriveLock,
  agentRoot,
  agentRoundDecision,
  agentTimings,
  agentTurnArgv,
  argvModel,
  answerMessage,
  addTokens,
  addUsage,
  defaultAgentArgv,
  emptyTokens,
  driveLockFile,
  firstPrompt,
  fixMessage,
  loopDir,
  loopFile,
  loopIdOf,
  parseQuestion,
  readLoop,
  refusedRounds,
  restartPrompt,
  turnLogDir,
  turnUsageIncrements,
  within,
  writeLoop,
} from './agent.ts';
import { activeReleaseReview } from './detach.ts';
import { pairDoctor, readState, type PairCheck } from './drive.ts';
import { commitWork } from '../thin/tree.ts';
import { gateOutputPaths } from '../verification/gate-outputs.ts';
import {
  policyRepositoryPaths,
  stackTeardownDisabled,
  stateStackScope,
  teardownStateStacks,
  type StackTeardownScope,
} from './stack-teardown.ts';
import type { DockerRun } from '../environment/compose-env.ts';
import { briefSetupProblem, openBlocking, pairRole, roundBalance } from './pair.ts';
import { pruneStoredPasses, releaseReviewSubjects } from './review-code.ts';
import { redAtBase, redAtBaseLine, redAtBasePrompt, type RedAtBase } from './base-gates-note.ts';
import type { ReleaseInputs, ReleaseReviewInput } from './review-release.ts';
import type { Engine } from '../engine/engine.ts';
import { callRecords } from '../engine/usage.ts';

/** Исходы `agent drive` и коды выхода (как у `lead drive`). */
export const AGENT_DRIVE_EXIT_CODES = {
  'release-done': 0,
  aborted: 16,
  owner: 20,
  'no-progress': 21,
  'agent-error': 23,
} as const;
export type AgentDriveOutcome = keyof typeof AGENT_DRIVE_EXIT_CODES;

/** Предел одного хода агента по умолчанию. */
export const AGENT_TURN_TIMEOUT_MS = 4 * 3_600_000;

/** Ревью выпуска для цикла: запуск раунда, записи предмета и расход reviewer. */
export interface AgentReviewPort {
  review(input: {
    base: string;
    head: string;
    inputs: ReleaseInputs;
    subject: string;
    maxRounds: number;
    signal?: AbortSignal;
  }): Promise<CodeReviewRecord>;
  /** Раунды предмета (`code-reviews` с этим `subject`). */
  rounds(subject: string): CodeReviewRecord[];
  /** Расход вызовов reviewer предмета, начатых не раньше `since`. */
  reviewerUsage(subject: string, since: string): AgentTokens | undefined;
}

export interface AgentDriveInput {
  stateDir: string;
  policy: ExecutionPolicy;
  policyPath: string;
  baseDir: string;
  /** Постановка (`--brief`): путь как назван и текст. */
  brief: { path: string; text: string };
  /** Ответы владельца (`--owner-answers`). */
  answers?: { path: string; text: string };
  /** База выпуска (`--base`); нет — target ref репозитория, а без него — текущая ветка репозитория. Только при создании цикла. */
  base?: string;
  /** Решение владельца продолжить после остановки (`--continue-round`). */
  continueRound?: boolean;
  /** Ответ владельца на вопрос агента (`--answer`). */
  answer?: string;
  /** Шаблон команды агента (`--agent`); нет — writer роли политики. */
  agent?: string[];
  /** Исполняемые файлы runtime по умолчанию (HARNESS_CODEX_BIN, HARNESS_CLAUDE_BIN). */
  executables?: { codex?: string; claude?: string };
  /** Предел одного хода агента (`--session-timeout`). */
  sessionTimeoutMs?: number;
  killGraceMs?: number;
  /** Вызов CLI harness (doctor по умолчанию). */
  harness: string[];
  review: AgentReviewPort;
  /** Doctor без problems; по умолчанию — `H doctor --policy`. */
  doctor?: () => Promise<PairCheck>;
  /** Запуск docker для уборки стеков (тесты подменяют; тогда уборка идёт и при HARNESS_STACK_TEARDOWN=off). */
  docker?: DockerRun;
  /** Каталог корней controller для уборки корней этого состояния (тесты); нет — `/tmp`. */
  tempBase?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
  now?: () => number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Окружение агента: без переменных harness (проверки «Готово, когда» — без
 * них); `project` — имя проекта compose цикла (`COMPOSE_PROJECT_NAME`,
 * `agentProjectName`): стек, поднятый агентом, не делит имя с чужим.
 */
export function agentEnv(env: NodeJS.ProcessEnv, project?: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('HARNESS_'))),
    ...(project ? { COMPOSE_PROJECT_NAME: project } : {}),
  };
}

/** Итог процесса хода. */
interface TurnRun {
  exitCode: number | null;
  error?: string;
  timedOut?: true;
  aborted?: true;
  ms: number;
  sessionId?: string;
  final?: string;
  usage: ReturnType<ReturnType<typeof usageStream>['usage']>;
  model: string | null;
  stderrTail: string;
  stdoutTail: string;
}

/**
 * Последнее сообщение агента из потока событий: codex — `item.completed` с
 * `agent_message`, claude — итоговое `result`.
 */
function finalMessageOf(event: Record<string, unknown>): string | undefined {
  if (event.type === 'item.completed') {
    const item = event.item as { type?: unknown; text?: unknown } | undefined;
    if (item?.type === 'agent_message' && typeof item.text === 'string') return item.text;
  }
  if (event.type === 'result' && typeof event.result === 'string') return event.result;
  return undefined;
}

/** Процесс хода: своя группа, prompt на stdin, stdout и stderr — в файлы журнала. */
function runTurn(
  runtime: 'codex' | 'claude',
  argv: string[],
  prompt: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    log: string;
    timeoutMs: number;
    killGraceMs: number;
    signal?: AbortSignal;
  },
): Promise<TurnRun> {
  const started = Date.now();
  mkdirSync(options.log, { recursive: true, mode: 0o700 });
  writeFileSync(join(options.log, 'prompt.md'), prompt, { mode: 0o600 });
  writeFileSync(join(options.log, 'argv.json'), JSON.stringify(argv) + '\n', { mode: 0o600 });
  const outFd = openSync(join(options.log, 'stdout.jsonl'), 'a', 0o600);
  const errFd = openSync(join(options.log, 'stderr.log'), 'a', 0o600);
  const stream = usageStream(runtime);
  let final: string | undefined;
  let partial = '';
  let stdoutTail = '';
  let stderrTail = '';
  const line = (text: string) => {
    if (!text.trim() || text.length > 8_000_000) return;
    try {
      const event = JSON.parse(text) as unknown;
      if (event && typeof event === 'object' && !Array.isArray(event)) {
        const message = finalMessageOf(event as Record<string, unknown>);
        if (message !== undefined) final = message;
      }
    } catch {
      /* не JSON: строка вывода, не событие */
    }
  };
  return new Promise((done) => {
    let settled = false;
    let timedOut = false;
    let hard: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      closeSync(outFd);
      closeSync(errFd);
      done({
        exitCode: null,
        error: (error as Error).message,
        ms: 0,
        usage: stream.usage(false),
        model: null,
        stderrTail: '',
        stdoutTail: '',
      });
      return;
    }
    const group = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* уже вышел */
        }
      }
    };
    const kill = () => {
      group('SIGTERM');
      hard ??= setTimeout(() => group('SIGKILL'), options.killGraceMs);
      hard.unref();
    };
    const soft = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', kill, { once: true });
    child.stdout!.on('data', (chunk: Buffer) => {
      writeSync(outFd, chunk);
      const text = chunk.toString('utf8');
      stream.push(text);
      stdoutTail = (stdoutTail + text).slice(-4000);
      partial += text;
      let nl = partial.indexOf('\n');
      while (nl >= 0) {
        line(partial.slice(0, nl));
        partial = partial.slice(nl + 1);
        nl = partial.indexOf('\n');
      }
      if (partial.length > 8_000_000) partial = '';
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      writeSync(errFd, chunk);
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
    });
    const finish = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(soft);
      options.signal?.removeEventListener('abort', kill);
      line(partial);
      closeSync(outFd);
      closeSync(errFd);
      const completed = exitCode === 0 && !timedOut;
      const sessionId = stream.sessionId();
      done({
        exitCode,
        ...(error ? { error } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
        ...(options.signal?.aborted ? { aborted: true as const } : {}),
        ms: Date.now() - started,
        ...(sessionId ? { sessionId } : {}),
        ...(final !== undefined ? { final } : {}),
        usage: stream.usage(completed),
        model: stream.model(),
        stderrTail,
        stdoutTail,
      });
    };
    child.stdin!.on('error', () => {});
    child.stdin!.end(prompt);
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code));
  });
}

/**
 * `harness agent drive`: цикл выпуска по одной постановке. Повтор с той же
 * постановкой продолжает записанный цикл (после вопроса, остановки,
 * прерывания); выпуск готов — повтор отвечает тем же итогом.
 */
export async function agentDrive(input: AgentDriveInput): Promise<AgentDriveData> {
  const now = input.now ?? Date.now;
  const log = (line: string) => input.onLog?.(line);
  const { policy } = input;
  const problem = briefSetupProblem(policy);
  if (problem) throw new HarnessError('NOT_READY', `agent drive: ${problem}`);
  const repo = policy.repositories[0]!;
  const repoPath = isAbsolute(repo.path) ? repo.path : resolve(input.baseDir, repo.path);
  const role = pairRole(policy, repo.id)!;
  const binding = roleBinding(policy, role, repo.id)!.writer;
  if (binding.runtime !== 'codex' && binding.runtime !== 'claude')
    throw new HarnessError(
      'NOT_READY',
      `agent drive: writer роли ${role} — ${binding.runtime}; агент потока agent — codex или claude`,
    );
  const runtime = binding.runtime;
  const id = loopIdOf(repo.id, input.brief.text);
  const ref = (f: { path: string; text: string }) => ({
    path: resolve(f.path),
    sha256: sha256(f.text),
    bytes: Buffer.byteLength(f.text, 'utf8'),
  });
  const cap = agentReleaseRounds(policy);
  let loop = readLoop(input.stateDir, id);
  if (!loop) {
    if (!existsSync(join(resolve(input.stateDir), 'state.sqlite')))
      throw new HarnessError(
        'NOT_READY',
        `agent drive: каталог состояния ${input.stateDir} не настроен (нет state.sqlite) — сначала настройка проекта (setup)`,
      );
    if (input.continueRound)
      throw new HarnessError(
        'NOT_READY',
        'agent drive --continue-round: цикла этой постановки ещё нет — продолжать нечего',
        [{ path: ['--continue-round'], message: 'no loop' }],
      );
    const doctor = await (input.doctor ?? (() => pairDoctor(input)))().catch(
      (error: unknown): PairCheck => ({
        ok: false,
        detail: (error as Error)?.message ?? String(error),
      }),
    );
    if (!doctor.ok)
      throw new HarnessError(
        'NOT_READY',
        `agent drive: doctor не прошёл — репозиторий не настроен: ${doctor.detail}`.slice(0, 2000),
      );
    loop = await createLoop(input, { id, repoPath, runtime, ref });
    log(
      `цикл ${id}: ветка ${loop.branch} от ${loop.base.slice(0, 12)} (${loop.baseRef}), дерево ${loop.worktree}`,
    );
    // Красные gates на базе (alpha.87, B1) — одна строка; запуск не отклоняется.
    const red = redAtBase(input.stateDir, loop.base, repo);
    if (red) log(redAtBaseLine(red));
  } else if (input.base && input.base !== loop.baseRef)
    log(`--base ${input.base} не применён: цикл ${id} уже идёт от ${loop.baseRef}`);
  if (!acquireDriveLock(input.stateDir, id))
    throw new HarnessError(
      'NOT_READY',
      `agent drive: драйвер цикла ${id} уже идёт (${driveLockFile(input.stateDir, id)})`,
    );
  // Корни controller этого состояния (alpha.86): остатки сессии настройки
  // убираются при старте и на выходе, как у lead drive.
  const sweepTemp = async (release: boolean) => {
    const swept = await sweepStateControllerTemp(input.stateDir, {
      ...(input.tempBase !== undefined ? { base: input.tempBase } : {}),
      release,
    }).catch(() => undefined);
    if (swept?.removed)
      log(`убраны корни controller этого состояния в ${swept.base}: ${swept.removed}`);
  };
  await sweepTemp(false);
  // Итоги проходов ревью выпуска, повтора которых не будет (давние, циклов,
  // которых нет, или head, которого нет), — при старте.
  const pruned = await pruneStoredPasses(input.stateDir, {
    loopExists: (loopId) => !!readLoop(input.stateDir, loopId),
  }).catch(() => 0);
  if (pruned) log(`убраны устаревшие итоги проходов ревью выпуска: ${pruned}`);
  let current: AgentLoop = loop;
  const save = (next: AgentLoop) => {
    current = { ...next, updatedAt: iso(now()) };
    writeLoop(input.stateDir, current);
    return current;
  };
  let data: AgentDriveData | undefined;
  try {
    data = await driveLoop(input, {
      get: () => current,
      save,
      repoPath,
      runtime,
      binding,
      cap,
      log,
      now,
      ref,
    });
  } finally {
    try {
      // Стеки docker состояния (в нём и дерево агента) — при каждом выходе
      // драйвера (R6): уборка stack-teardown.ts; сбой уборки выход не меняет.
      if (existsSync(current.worktree)) {
        const teardown = await agentTeardown(input, id, log);
        save({ ...current, teardown: { at: iso(now()), ...teardown } });
      }
      await sweepTemp(true);
    } finally {
      releaseDriveLock(input.stateDir, id);
    }
  }
  // Итог называет уборку этого выхода, а не прошлого.
  return current.teardown ? { ...data, teardown: current.teardown } : data;
}

/**
 * Область уборки стеков цикла — область всего состояния (`stateStackScope`:
 * каталог состояния, кэш его деревьев, деревья и проекты попыток, проекты
 * циклов agent, проекты прогонов gates, чистого окружения и smoke с их
 * образами — alpha.86). Дерево агента лежит под каталогом состояния
 * (`<state>/agent/<id>/hx-agent-<id>`) и входит в неё корнем каталога
 * состояния; ничего вне этого состояния не трогается. Деревья циклов с
 * идущим драйвером (кроме этого) и каталоги репозиториев — не трогаются.
 */
export function agentStackScope(
  stateDir: string,
  loopId: string,
  repositories: readonly string[] = [],
  repositoryIds: readonly string[] = [],
): StackTeardownScope {
  const dir = resolve(stateDir);
  const options = { loop: loopId, repositories, repositoryIds };
  return (
    readState(dir, (view) => stateStackScope(view, dir, options)) ??
    stateStackScope({ attempts: () => [] }, dir, options)
  );
}

/** Снять стеки docker состояния для цикла: что снято и заметка для записи цикла. */
async function agentTeardown(
  input: AgentDriveInput,
  loopId: string,
  log: (line: string) => void,
): Promise<{ projects: string[]; note?: string }> {
  const env = input.env ?? process.env;
  if (!input.docker && stackTeardownDisabled(env))
    return { projects: [], note: 'уборка стеков docker выключена (HARNESS_STACK_TEARDOWN=off)' };
  // Сбой уборки (и разбора области) выход драйвера не меняет: заметка в записи цикла.
  const report = await Promise.resolve()
    .then(() =>
      teardownStateStacks(
        agentStackScope(
          input.stateDir,
          loopId,
          policyRepositoryPaths(input.policy, input.baseDir),
          input.policy.repositories.map((r) => r.id),
        ),
        {
          env,
          ...(input.docker ? { docker: input.docker } : {}),
          busy: !!activeReleaseReview(input.stateDir),
          log,
        },
      ),
    )
    .catch((error: unknown) => ({
      ok: false,
      removed: [],
      kept: [],
      errors: [error instanceof Error ? error.message : String(error)],
    }));
  if (!report)
    return {
      projects: [],
      note: 'уборка стеков docker отложена: идёт попытка или ревью выпуска этого состояния',
    };
  const note = [
    ...report.errors,
    ...(report.kept.length
      ? [`не тронуты (идёт попытка или цикл, каталог репозитория): ${report.kept.join(', ')}`]
      : []),
  ].join('; ');
  return {
    projects: report.removed.map((p) => p.project.slice(0, 200)).slice(0, 100),
    ...(note ? { note: note.slice(0, 500) } : {}),
  };
}

/**
 * База нового цикла (alpha.86, A1): явная `--base` — только она (нет —
 * `NOT_FOUND`); без неё — target ref репозитория, если он есть, иначе
 * текущая ветка репозитория (HEAD корня, ветка настройки): до первого
 * выпуска цели ещё нет. Выбор пишется в журнал драйвера.
 */
async function defaultBase(
  input: AgentDriveInput,
  repo: ExecutionPolicy['repositories'][number],
  repoPath: string,
): Promise<{ ref: string; sha: string }> {
  const commit = (ref: string) =>
    git(repoPath, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).catch(
      () => undefined,
    );
  const missing = (ref: string) =>
    new HarnessError('NOT_FOUND', `agent drive: база ${ref} не найдена в ${repo.id}`, [
      { path: ['--base'], message: ref },
    ]);
  if (input.base) {
    const sha = await commit(input.base);
    if (!sha) throw missing(input.base);
    return { ref: input.base, sha };
  }
  const target = await commit(repo.targetRef);
  if (target) {
    input.onLog?.(`база цикла: ${repo.targetRef} (цель репозитория)`);
    return { ref: repo.targetRef, sha: target };
  }
  const branch = await git(repoPath, 'symbolic-ref', '-q', 'HEAD').catch(() => '');
  const ref = branch || 'HEAD';
  const sha = await commit(ref);
  if (!sha) throw missing(repo.targetRef);
  input.onLog?.(
    `база цикла: ${ref} (текущая ветка репозитория ${repo.id}${branch ? '' : ', HEAD отсоединён'}) — цели ${repo.targetRef} ещё нет`,
  );
  // Отсоединённый HEAD записывается SHA: имя `HEAD` позже значило бы другое.
  return { ref: branch || sha, sha };
}

/** Создать цикл: ветка от базы в отдельном дереве под каталогом состояния. */
async function createLoop(
  input: AgentDriveInput,
  c: {
    id: string;
    repoPath: string;
    runtime: 'codex' | 'claude';
    ref: (f: { path: string; text: string }) => AgentLoop['brief'];
  },
): Promise<AgentLoop> {
  const repo = input.policy.repositories[0]!;
  const { ref: baseRef, sha: base } = await defaultBase(input, repo, c.repoPath);
  const branch = agentBranch(c.id);
  const exists = await git(c.repoPath, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)
    .then(() => true)
    .catch(() => false);
  if (exists)
    throw new HarnessError(
      'NOT_READY',
      `agent drive: ветка ${branch} уже есть, а записи цикла нет (${loopFile(input.stateDir, c.id)}) — уберите ветку (git branch -D ${branch}) или восстановите запись`,
    );
  const dir = loopDir(input.stateDir, c.id);
  const worktree = join(dir, agentWorktreeName(c.id));
  if (existsSync(worktree))
    throw new HarnessError(
      'NOT_READY',
      `agent drive: дерево ${worktree} уже есть, а записи цикла нет — уберите его (git worktree remove)`,
    );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await git(c.repoPath, 'worktree', 'add', '-b', branch, worktree, base);
  const at = iso((input.now ?? Date.now)());
  const loop: AgentLoop = {
    version: AGENT_LOOP_VERSION,
    id: c.id,
    repositoryId: repo.id,
    runtime: c.runtime,
    brief: c.ref(input.brief),
    ...(input.answers ? { answers: c.ref(input.answers) } : {}),
    base,
    baseRef,
    branch,
    worktree,
    phase: 'agent',
    turns: [],
    rounds: [],
    questions: [],
    continued: [],
    waits: [],
    createdAt: at,
    updatedAt: at,
  };
  writeLoop(input.stateDir, loop);
  return loop;
}

interface LoopCtx {
  get(): AgentLoop;
  save(next: AgentLoop): AgentLoop;
  repoPath: string;
  runtime: 'codex' | 'claude';
  binding: NonNullable<ReturnType<typeof roleBinding>>['writer'];
  cap: number;
  log: (line: string) => void;
  now: () => number;
  ref: (f: { path: string; text: string }) => AgentLoop['brief'];
}

async function driveLoop(input: AgentDriveInput, c: LoopCtx): Promise<AgentDriveData> {
  const result = (
    outcome: AgentDriveData['outcome'],
    message: string,
    extra: { record?: CodeReviewRecord } = {},
  ): AgentDriveData => {
    const loop = c.get();
    c.log(message);
    const question = loop.phase === 'owner' ? loop.questions.findLast((q) => !q.answer) : undefined;
    const findings = extra.record ? openBlocking(extra.record) : [];
    return {
      outcome,
      message: message.slice(0, 4000),
      loop: agentLoopView(loop, input.policy, false),
      record: loopFile(input.stateDir, loop.id),
      ...(question && loop.stop?.kind === 'question' ? { question } : {}),
      ...(findings.length
        ? {
            findings: findings.slice(0, 50).map((f) => ({
              id: f.id.slice(0, 200),
              ...(f.rule ? { rule: f.rule.slice(0, 300) } : {}),
              ...(f.path ? { path: `${f.path}${f.line ? `:${f.line}` : ''}`.slice(0, 1000) } : {}),
              message: f.message.slice(0, 2000),
            })),
          }
        : {}),
      ...(loop.done ? { done: loop.done } : {}),
      timings: agentTimings(loop, c.now()),
      ...(loop.teardown ? { teardown: loop.teardown } : {}),
    };
  };
  const lastRecord = (id?: string) => {
    const last = c.get().rounds.at(-1);
    return last
      ? input.review.rounds(last.subject).find((r) => r.id === (id ?? last.recordId))
      : undefined;
  };
  // Файл ответов владельца изменился с прошлого запуска: запомнить (для
  // ответа на вопрос — сравнение с digest в момент вопроса).
  if (input.answers) {
    const answers = c.ref(input.answers);
    if (answers.sha256 !== c.get().answers?.sha256) c.save({ ...c.get(), answers });
  }
  let loop = c.get();
  if (loop.phase === 'done')
    return result(
      'release-done',
      `выпуск цикла ${loop.id} уже готов: ${loop.done?.targetRef} на ${loop.done?.head.slice(0, 12)}`,
    );
  // Повтор после остановки: ответ владельца, продолжение или прежний ответ.
  if (loop.phase === 'owner') {
    const stop = loop.stop;
    if (stop?.kind === 'question') {
      const q = loop.questions.findLast((x) => !x.answer);
      const fromFile =
        input.answers && q?.answersSha !== undefined && c.ref(input.answers).sha256 !== q.answersSha
          ? input.answers.text
          : undefined;
      const text = input.answer?.trim() || fromFile?.trim();
      if (!q || !text)
        return result(
          'owner',
          `ждёт ответа владельца на вопрос агента ${q?.id ?? ''}: ${q?.question ?? stop.reason} — ответ: тот же harness agent drive с --answer "<текст>" (или правка файла --owner-answers)`.trim(),
        );
      const answered: AgentQuestion = {
        ...q,
        answer: {
          text: text.slice(0, 20000),
          at: iso(c.now()),
          via: input.answer?.trim() ? 'answer-flag' : 'owner-answers-file',
        },
      };
      loop = c.save({
        ...loop,
        phase: 'agent',
        stop: undefined,
        // Ответ из файла несёт его текст целиком: сессия его увидит.
        ...(!input.answer?.trim() && input.answers
          ? { answersSent: c.ref(input.answers).sha256 }
          : {}),
        questions: loop.questions.map((x) => (x.id === q.id ? answered : x)),
        waits: closeWait(loop.waits, c.now()),
        pending: {
          kind: 'answer',
          message: answerMessage(
            q.question,
            text,
            input.brief.text,
            input.policy.repositories[0]!.protectedPaths,
          ),
        },
      });
      c.log(`ответ владельца на вопрос ${q.id} записан — продолжаю ту же сессию агента`);
    } else if (stop?.kind === 'target-moved') {
      // Повтор: владелец мог свести цель с веткой (или освободить её). HEAD
      // ветки — тот же, что одобрен: повторяется только итог (одобренный
      // раунд уже есть, новое ревью не нужно и упёрлось бы в предел раундов);
      // HEAD новый — ревью нового HEAD.
      const record = stop.recordId ? lastRecord(stop.recordId) : undefined;
      const head = await git(
        c.repoPath,
        'rev-parse',
        '--verify',
        `refs/heads/${loop.branch}^{commit}`,
      ).catch(() => undefined);
      loop = c.save({
        ...loop,
        phase: 'review',
        stop: undefined,
        waits: closeWait(loop.waits, c.now()),
      });
      if (record?.approved && !openBlocking(record).length && head === record.head) {
        c.log(
          `повтор итога выпуска: HEAD ${head.slice(0, 12)} уже одобрен в раунде ${record.round}`,
        );
        const done = await finishRelease(input, c, record);
        return result(done.kind === 'owner' ? 'owner' : 'release-done', done.message);
      }
    } else if (input.continueRound && stop?.recordId) {
      const record = input.review
        .rounds(loop.rounds.at(-1)!.subject)
        .find((r) => r.id === stop.recordId);
      if (!record)
        throw new HarnessError(
          'NOT_FOUND',
          `agent drive --continue-round: запись раунда ${stop.recordId} не найдена`,
        );
      // Предел упёрся в ревью нового HEAD после одобренного раунда (цель
      // ушла вбок, владелец свёл ветку): исправлять нечего — ещё одно ревью.
      const approved = record.approved && !openBlocking(record).length;
      loop = c.save({
        ...loop,
        phase: approved ? 'review' : 'agent',
        stop: undefined,
        continued: [...new Set([...loop.continued, record.id])],
        waits: closeWait(loop.waits, c.now()),
        ...(approved
          ? {}
          : {
              pending: {
                kind: 'continue' as const,
                message: fixMessage(record, input.brief.text, {
                  continued: true,
                  protectedPaths: input.policy.repositories[0]!.protectedPaths,
                }),
              },
            }),
      });
      c.log(
        approved
          ? `записано решение владельца: ещё один раунд ревью после раунда ${record.round}`
          : `записано решение владельца: ещё один раунд исправлений после раунда ${record.round}`,
      );
    } else {
      return result('owner', `ждёт решения владельца: ${stop?.reason ?? 'остановка'}`, {
        ...((r) => (r ? { record: r } : {}))(lastRecord()),
      });
    }
  } else if (input.continueRound)
    c.log('--continue-round не применён: цикл не остановлен на решении владельца');
  if (input.answer && loop.pending?.kind !== 'answer')
    c.log('--answer не применён: вопроса агента, ждущего ответа, нет');

  for (;;) {
    if (input.signal?.aborted) return result('aborted', 'драйвер прерван сигналом');
    loop = c.get();
    if (loop.phase === 'agent') {
      const turn = await agentTurn(input, c);
      if (turn.kind === 'aborted')
        return result('aborted', 'драйвер прерван сигналом во время хода агента');
      if (turn.kind === 'error') return result('agent-error', turn.message);
      if (turn.kind === 'question') return result('owner', turn.message);
      loop = c.get();
      const head = loop.turns.at(-1)!.head!;
      const last = loop.rounds.at(-1);
      if (head === loop.base)
        return result(
          'no-progress',
          `агент закончил ход без коммитов в ветке ${loop.branch} — ревью нечего проверять; повтор драйвера отправит тот же запрос`,
        );
      if (last && last.head === head && last.decision === 'fix')
        return result(
          'no-progress',
          `агент закончил ход исправлений раунда ${last.round} без новых коммитов (HEAD ${head.slice(0, 12)}) — повтор драйвера отправит те же находки`,
        );
      c.save({ ...loop, phase: 'review', pending: undefined });
      continue;
    }
    if (loop.phase === 'review') {
      const round = await reviewRound(input, c);
      if (round.kind === 'aborted')
        return result('aborted', 'драйвер прерван сигналом во время ревью выпуска');
      if (round.kind === 'refused') return result('no-progress', round.message);
      if (round.kind === 'owner') return result('owner', round.message);
      const { record, decision } = round;
      if (decision.kind === 'done') {
        const done = await finishRelease(input, c, record);
        if (done.kind === 'owner') return result('owner', done.message);
        return result('release-done', done.message);
      }
      if (decision.kind === 'owner') return result('owner', decision.reason, { record });
      if (decision.kind === 'refused') return result('no-progress', decision.reason, { record });
      continue;
    }
    return result('owner', `ждёт владельца: ${loop.stop?.reason ?? loop.phase}`);
  }
}

const closeWait = (waits: AgentLoop['waits'], at: number): AgentLoop['waits'] =>
  waits.map((w) => (w.to ? w : { ...w, to: iso(at) }));

type TurnOutcome =
  | { kind: 'ok' }
  | { kind: 'question'; message: string }
  | { kind: 'error'; message: string }
  | { kind: 'aborted' };

/** Первый ход: заметка о красных на базе gates (alpha.87, B1) после постановки. */
const withBaseNote = (prompt: string, red: RedAtBase | undefined) =>
  red ? `${prompt}\n\n${redAtBasePrompt(red)}` : prompt;

/** Один ход агента: новая сессия или продолжение, разбор вопроса, коммит остатка. */
async function agentTurn(input: AgentDriveInput, c: LoopCtx): Promise<TurnOutcome> {
  let loop = c.get();
  const template =
    input.agent ??
    defaultAgentArgv(
      c.binding,
      c.runtime === 'codex' ? input.executables?.codex : input.executables?.claude,
    );
  if (!existsSync(loop.worktree)) await restoreWorktree(input, c);
  const first = () =>
    firstPrompt({
      brief: input.brief.text,
      briefPath: resolve(input.brief.path),
      ...(input.answers ? { answers: input.answers.text } : {}),
      repo: input.policy.repositories[0]!,
      branch: loop.branch,
      base: loop.base,
      maxRounds: c.cap,
    });
  const attempt = async (fresh: boolean): Promise<{ turn: AgentTurn; run: TurnRun }> => {
    loop = c.get();
    const n = loop.turns.length + 1;
    const resume = !fresh && loop.session ? loop.session : undefined;
    const kind: AgentTurn['kind'] = resume
      ? (loop.pending?.kind ?? 'continue')
      : loop.turns.length
        ? 'restart'
        : 'start';
    // Новые ответы владельца — сессии, которая их ещё не видела (первый и
    // новый запрос несут их целиком).
    const answersSha = input.answers ? c.ref(input.answers).sha256 : undefined;
    const answersUpdate =
      resume && input.answers && answersSha !== loop.answersSent
        ? answersUpdateText(input.answers.text)
        : undefined;
    const prompt = resume
      ? [
          loop.pending?.message ??
            'Continue the release brief where you stopped; commit your work when you consider it done.',
          ...(answersUpdate ? [answersUpdate] : []),
        ].join('\n\n')
      : loop.turns.length
        ? restartPrompt(first(), loop.pending?.message)
        : withBaseNote(
            first(),
            redAtBase(
              input.stateDir,
              loop.base,
              input.policy.repositories.find((r) => r.id === loop.repositoryId) ??
                input.policy.repositories[0]!,
            ),
          );
    const freshId = !resume && c.runtime === 'claude' ? randomUUID() : undefined;
    const argv = agentTurnArgv(
      c.runtime,
      template,
      resume ? { resume } : freshId ? { fresh: freshId } : {},
    );
    const logDir = turnLogDir(input.stateDir, loop.id, n);
    const startedAt = c.now();
    const turn: AgentTurn = { n, kind, startedAt: iso(startedAt), resumed: !!resume, log: logDir };
    c.save({
      ...loop,
      turns: [...loop.turns, turn],
      ...(answersSha ? { answersSent: answersSha } : {}),
    });
    c.log(
      `ход ${n} агента (${kind}${resume ? `, продолжение сессии ${resume}` : ', новая сессия'}): ${argv[0]}`,
    );
    const run = await runTurn(c.runtime, argv, prompt, {
      cwd: loop.worktree,
      env: agentEnv(input.env ?? process.env, agentProjectName(input.stateDir, loop.id)),
      log: logDir,
      timeoutMs: input.sessionTimeoutMs ?? AGENT_TURN_TIMEOUT_MS,
      killGraceMs: input.killGraceMs ?? 10_000,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const sessionId = run.sessionId ?? resume ?? freshId;
    // Расход хода (alpha.87, A4): прирост — в `usage`, накопленный итог
    // сессии codex — в `sessionUsage`.
    const usage = turnUsageIncrements([
      ...c.get().turns.filter((t) => t.n !== n),
      { resumed: !!resume, ...(sessionId ? { sessionId } : {}), usage: run.usage },
    ]).at(-1);
    const ended: AgentTurn = {
      ...turn,
      endedAt: iso(startedAt + run.ms),
      ms: run.ms,
      exitCode: run.exitCode,
      ...(sessionId ? { sessionId } : {}),
      ...(run.timedOut ? { timedOut: true as const } : {}),
      ...(usage ? { usage } : {}),
      ...(run.usage.source === 'codex-turn-events' ? { sessionUsage: run.usage } : {}),
      // Поток codex модель не называет: тогда — из команды хода (A5).
      model: run.model ?? argvModel(argv),
      ...(run.error ? { error: run.error.slice(0, 2000) } : {}),
    };
    return { turn: ended, run };
  };
  const put = (turn: AgentTurn, patch: Partial<AgentLoop> = {}) => {
    const l = c.get();
    c.save({ ...l, ...patch, turns: l.turns.map((t) => (t.n === turn.n ? turn : t)) });
  };
  let { turn, run } = await attempt(false);
  // Продолжение не началось: у CLI нет этой сессии — одна новая сессия со
  // сводкой (ветка уже несёт коммиты прежней).
  if (
    turn.resumed &&
    run.exitCode !== 0 &&
    !run.aborted &&
    SESSION_NOT_FOUND[c.runtime].test(run.stderrTail + '\n' + run.stdoutTail)
  ) {
    put({ ...turn, error: 'сессия агента утрачена: новая сессия со сводкой' });
    c.log(`сессия ${c.get().session} утрачена — новая сессия со сводкой`);
    c.save({ ...c.get(), session: undefined });
    ({ turn, run } = await attempt(true));
  }
  if (run.aborted) {
    put(turn);
    return { kind: 'aborted' };
  }
  if (run.exitCode !== 0 || run.error) {
    put(turn, turn.sessionId ? { session: turn.sessionId } : {});
    const why = run.timedOut
      ? `ход агента превысил предел ${Math.round((input.sessionTimeoutMs ?? AGENT_TURN_TIMEOUT_MS) / 60000)} мин и снят`
      : run.error
        ? `команда агента не запустилась: ${run.error}`
        : `агент вышел с кодом ${run.exitCode ?? 'сигнал'}`;
    return {
      kind: 'error',
      message:
        `${why}; журнал хода — ${turn.log}${run.stderrTail.trim() ? `; stderr: ${run.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}. Повтор драйвера повторит этот ход`.slice(
          0,
          4000,
        ),
    };
  }
  // Ход закончен: итог хода и сессия записаны до шагов git (сбой коммита не
  // теряет сессию и расход хода; повтор продолжает ту же сессию).
  if (turn.sessionId) c.save({ ...c.get(), session: turn.sessionId });
  put(turn);
  const tree = c.get().worktree;
  const branchRef = `refs/heads/${c.get().branch}`;
  try {
    // Агент ушёл с ветки цикла (checkout другой ветки): ревью видит только ветку цикла.
    const on = await git(tree, 'symbolic-ref', '-q', 'HEAD').catch(() => '');
    if (on !== branchRef)
      return {
        kind: 'error',
        message:
          `после хода ${turn.n} дерево агента не на ветке ${c.get().branch} (HEAD: ${on || 'отсоединён'}) — коммиты вне ветки цикла ревью не увидит; верните дерево на ветку (git -C ${tree} checkout ${c.get().branch}) и повторите harness agent drive`.slice(
            0,
            4000,
          ),
      };
    // Незакоммиченное агентом — коммит harness до ревью (Z2), без подписи и
    // хуков; новые файлы под выходами gates в коммит не идут.
    const before = await git(tree, 'rev-parse', 'HEAD');
    const dirty = (await git(tree, 'status', '--porcelain', '--untracked-files=all')).trim();
    if (dirty) {
      const after = await commitWork(
        tree,
        `harness: commit the agent's uncommitted changes (turn ${turn.n})`,
        gateOutputPaths(input.policy.repositories[0]!.gates),
        (paths) => c.log(`выходы gates не закоммичены: ${paths.slice(0, 10).join(', ')}`),
      );
      if (after !== before) {
        turn = { ...turn, autoCommit: after };
        c.log(
          `агент оставил незакоммиченные изменения — harness закоммитил их (${after.slice(0, 12)})`,
        );
      }
    }
    turn = { ...turn, head: await git(tree, 'rev-parse', 'HEAD') };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    put({ ...turn, error: `после хода: ${why}`.slice(0, 2000) });
    return {
      kind: 'error',
      message:
        `ход ${turn.n} агента закончен, но шаг git после него не удался: ${why} — сессия записана; повтор драйвера продолжит её`.slice(
          0,
          4000,
        ),
    };
  }
  const parsed = parseQuestion(run.final);
  if (parsed) {
    const loop = c.get();
    const q: AgentQuestion = {
      id: `AQ-${sha256(`${loop.id}\0${turn.n}\0${parsed.question}`).slice(0, 12)}`,
      question: parsed.question,
      ...(parsed.options ? { options: parsed.options } : {}),
      ...(parsed.recommended ? { recommended: parsed.recommended } : {}),
      at: iso(c.now()),
      turn: turn.n,
      ...(input.answers ? { answersSha: c.ref(input.answers).sha256 } : { answersSha: sha256('') }),
    };
    const reason = `вопрос агента владельцу ${q.id}: ${q.question}`.slice(0, 4000);
    put(
      { ...turn, question: q.id },
      {
        phase: 'owner',
        pending: undefined,
        stop: { kind: 'question', reason, at: q.at },
        questions: [...loop.questions, q],
        waits: [...loop.waits, { kind: 'question', from: q.at }],
      },
    );
    return {
      kind: 'question',
      message:
        `${reason}${q.options?.length ? ` (варианты: ${q.options.map((o) => `${o.id} — ${o.label}`).join('; ')}${q.recommended ? `; рекомендует ${q.recommended}` : ''})` : ''} — ответ: тот же harness agent drive с --answer "<текст>" (или правка файла --owner-answers)`.slice(
          0,
          4000,
        ),
    };
  }
  put(turn);
  return { kind: 'ok' };
}

/** Дерево агента пропало (уборка), ветка цела: вернуть дерево на ветку. */
async function restoreWorktree(input: AgentDriveInput, c: LoopCtx) {
  const loop = c.get();
  if (!within(agentRoot(input.stateDir), loop.worktree))
    throw new HarnessError('NOT_READY', `agent drive: дерево ${loop.worktree} вне каталога циклов`);
  // `--force`: запись пропавшего дерева этого цикла ещё зарегистрирована —
  // без prune всего репозитория (чужие записи остаются как есть).
  await git(c.repoPath, 'worktree', 'add', '--force', loop.worktree, loop.branch);
  c.log(`дерево агента восстановлено на ветке ${loop.branch}`);
}

type RoundOutcome =
  | { kind: 'aborted' }
  | { kind: 'refused'; message: string }
  | { kind: 'owner'; message: string }
  | {
      kind: 'ok';
      record: CodeReviewRecord;
      decision: ReturnType<typeof agentRoundDecision>;
    };

/** Раунд ревью выпуска на HEAD ветки агента и решение по нему (Z4). */
async function reviewRound(input: AgentDriveInput, c: LoopCtx): Promise<RoundOutcome> {
  let loop = c.get();
  const head = await git(c.repoPath, 'rev-parse', '--verify', `refs/heads/${loop.branch}^{commit}`);
  const started = c.now();
  c.log(
    `ревью выпуска раунда ${loop.rounds.length + 1} на ${head.slice(0, 12)} (полный прогон gates параллельно)`,
  );
  // Раунды, отказанные только по окружению, предел не тратят (ревью R2-N7).
  const maxRounds = c.cap + loop.continued.length + refusedRounds(loop);
  let record: CodeReviewRecord;
  try {
    record = await input.review.review({
      base: loop.base,
      head,
      inputs: {
        brief: { path: resolve(input.brief.path), text: input.brief.text },
        ...(input.answers
          ? { answers: { path: resolve(input.answers.path), text: input.answers.text } }
          : {}),
      },
      subject: loop.id,
      maxRounds,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    /**
     * Попытка без раунда (A5): её расход reviewer — в итоге reviewer замеров.
     * Предмет — раунда цикла, иначе любой роли репозитория
     * (при нескольких ролях умолчания нет — берутся предметы всех ролей).
     */
    const recordRefused = (reason: string, onlySpent = false) => {
      loop = c.get();
      const subjects = loop.rounds[0]
        ? [loop.rounds[0].subject]
        : releaseReviewSubjects(input.policy, loop.repositoryId, loop.base, loop.id);
      const reviewer = [...new Set(subjects)]
        .map((s) => input.review.reviewerUsage(s, iso(started)))
        .reduce<AgentTokens | undefined>(
          (sum, u) => (!u ? sum : !sum ? u : addTokens(sum, u)),
          undefined,
        );
      if (onlySpent && !reviewer?.calls) return;
      const ended = c.now();
      c.save({
        ...loop,
        refused: [
          ...(loop.refused ?? []),
          {
            head,
            startedAt: iso(started),
            endedAt: iso(ended),
            ms: Math.max(0, ended - started),
            reason: reason.slice(0, 2000),
            ...(reviewer ? { reviewer } : {}),
          },
        ].slice(-200),
      });
    };
    // Прервано человеком: раунда нет, но вызовы reviewer до отмены оплачены
    // — попытка записывается, если расход есть.
    if (input.signal?.aborted) {
      try {
        recordRefused('прервано: ' + message, true);
      } catch {
        /* запись расхода не мешает выходу по отмене */
      }
      return { kind: 'aborted' };
    }
    // Предел раундов исчерпан (ревью нового HEAD после последнего раунда):
    // повтор не поможет — решение владельца (`--continue-round` по последнему раунду).
    if (error instanceof HarnessError && error.code === 'ATTEMPTS_EXHAUSTED') {
      loop = c.get();
      const at = iso(c.now());
      const last = loop.rounds.at(-1);
      const reason =
        `предел раундов ревью выпуска исчерпан (${maxRounds}, release.maxRounds): ревью HEAD ${head.slice(0, 12)} не начато — решите: ещё один раунд — тот же harness agent drive с флагом --continue-round; больше раундов — поднять release.maxRounds; или изменить постановку`.slice(
          0,
          4000,
        );
      c.save({
        ...loop,
        phase: 'owner',
        stop: { kind: 'round-cap', reason, at, ...(last ? { recordId: last.recordId } : {}) },
        waits: [...loop.waits, { kind: 'round-cap', from: at }],
      });
      return { kind: 'owner', message: reason };
    }
    recordRefused(message);
    return {
      kind: 'refused',
      message:
        `ревью выпуска не дало раунда: ${message}`.slice(0, 3000) +
        ' — повтор драйвера повторит ревью этого HEAD',
    };
  }
  loop = c.get();
  const previous = input.review.rounds(record.subject).find((r) => r.round === record.round - 1);
  // Продолжение владельца относится к раунду, после которого он решил:
  // новый раунд снова проверяет пределы.
  const decision = agentRoundDecision(
    record,
    previous,
    c.cap + refusedRounds(loop, record.id),
    loop.continued.includes(record.id),
  );
  const balance = roundBalance(record, previous, { rootCauses: true });
  const ended = c.now();
  const reviewer = input.review.reviewerUsage(record.subject, iso(started));
  const entry: AgentRound = {
    round: record.round,
    recordId: record.id,
    subject: record.subject,
    head: record.head,
    startedAt: iso(started),
    endedAt: iso(ended),
    ms: Math.max(0, ended - started),
    ...(record.gatesRun
      ? { reviewMs: record.gatesRun.reviewMs, gatesMs: record.gatesRun.durationMs }
      : {}),
    approved: record.approved,
    blocking: openBlocking(record).length,
    notes: record.findings.filter((f) => f.severity !== 'blocking' && f.status === 'open').length,
    added: balance.added,
    closed: balance.closed,
    decision: decision.kind,
    ...(reviewer ? { reviewer } : {}),
  };
  // Одобренный раунд из кэша (повтор после остановки): запись раунда уже есть.
  const rounds = loop.rounds.some((r) => r.recordId === record.id)
    ? loop.rounds
    : [...loop.rounds, entry];
  if (decision.kind === 'fix') {
    c.save({
      ...loop,
      rounds,
      phase: 'agent',
      pending: {
        kind: 'fix',
        message: fixMessage(record, input.brief.text, {
          protectedPaths: input.policy.repositories[0]!.protectedPaths,
        }),
      },
    });
    c.log(
      `раунд ${record.round}: ${entry.blocking} блокирующих находок (новых ${entry.added}, закрыто ${entry.closed}; замечаний ${entry.notes}) — уходят той же сессии агента`,
    );
  } else if (decision.kind === 'owner') {
    const at = iso(ended);
    c.save({
      ...loop,
      rounds,
      phase: 'owner',
      stop: { kind: decision.stop, reason: decision.reason, at, recordId: record.id },
      waits: [...loop.waits, { kind: decision.stop, from: at }],
    });
  } else c.save({ ...loop, rounds });
  return { kind: 'ok', record, decision };
}

/**
 * Выпуск готов (Z-D3): цель репозитория продвигается на HEAD ветки агента —
 * fast-forward с CAS прежнего значения (нет цели — создание только при её
 * отсутствии). Цель уже содержит HEAD (HEAD — её предок: владелец свёл
 * выпуск сам и пошёл дальше, ревью R2-N2) — выпуск готов без записи цели.
 * Цель ушла вбок (ни она не предок HEAD, ни HEAD не её предок), её
 * сдвинули между чтением и записью или она открыта в рабочем дереве
 * (индекс и файлы того дерева
 * остались бы на старом дереве, и следующий коммит там откатил бы выпуск) —
 * владельцу (`target-moved`). Стеки docker снимаются и дерево агента
 * убирается (ветка остаётся) до записи `done`: прерванный итог повтор
 * доделывает (цель уже на HEAD — повторной записи нет).
 */
async function finishRelease(
  input: AgentDriveInput,
  c: LoopCtx,
  record: CodeReviewRecord,
): Promise<{ kind: 'done' | 'owner'; message: string }> {
  const repo = input.policy.repositories[0]!;
  const loop = c.get();
  const head = record.head;
  const stop = (reason: string) => {
    const at = iso(c.now());
    c.save({
      ...c.get(),
      phase: 'owner',
      stop: { kind: 'target-moved', reason: reason.slice(0, 4000), at, recordId: record.id },
      waits: [...c.get().waits, { kind: 'target-moved', from: at }],
    });
    return { kind: 'owner' as const, message: reason.slice(0, 4000) };
  };
  const readTarget = () =>
    git(c.repoPath, 'rev-parse', '--verify', '--quiet', `${repo.targetRef}^{commit}`).catch(
      () => undefined,
    );
  const target = await readTarget();
  const sideways = () =>
    `раунд ${record.round} одобрен, но ${repo.targetRef} (${target?.slice(0, 12)}) ушла вбок от ветки ${loop.branch}: fast-forward невозможен — сведите цель с веткой (или ветку с целью) и повторите harness agent drive`;
  const isAncestor = (a: string, b: string) =>
    git(c.repoPath, 'merge-base', '--is-ancestor', a, b)
      .then(() => true)
      .catch(() => false);
  /** Цель уже содержит HEAD ветки агента: продвигать нечего. */
  let contains = false;
  if (target && target !== head && !(await isAncestor(target, head))) {
    contains = await isAncestor(head, target);
    if (!contains) return stop(sideways());
    c.log(
      `${repo.targetRef} (${target.slice(0, 12)}) уже содержит HEAD ${head.slice(0, 12)} ветки ${loop.branch}: цель не продвигается`,
    );
  }
  if (target !== head && !contains) {
    const worktrees = await git(c.repoPath, 'worktree', 'list', '--porcelain').catch(() => '');
    if (worktrees.split('\n').includes(`branch ${repo.targetRef}`))
      return stop(
        `раунд ${record.round} одобрен, но ${repo.targetRef} открыта в рабочем дереве репозитория: fast-forward оставил бы его индекс и файлы на прежнем дереве (следующий коммит там откатил бы выпуск) — переключите то дерево на другую ветку (или отсоедините HEAD) и повторите harness agent drive`,
      );
    c.log(`продвигаю ${repo.targetRef}: ${target?.slice(0, 12) ?? 'нет'} → ${head.slice(0, 12)}`);
    // CAS: нет цели — создание только при её отсутствии (пустое прежнее значение).
    const moved = await git(c.repoPath, 'update-ref', repo.targetRef, head, target ?? '')
      .then(() => false)
      .catch(() => true);
    if (moved) {
      const now = await readTarget();
      if (now !== head)
        return stop(
          `раунд ${record.round} одобрен, но ${repo.targetRef} сдвинули во время итога (была ${target?.slice(0, 12) ?? 'нет'}, теперь ${now?.slice(0, 12) ?? 'нет'}): цель не продвинута — сведите цель с веткой ${loop.branch} и повторите harness agent drive`,
        );
    }
  }
  const at = iso(c.now());
  // Стеки docker — до удаления дерева (их рабочий каталог в нём).
  const t = await agentTeardown(input, loop.id, c.log);
  if (existsSync(loop.worktree) && within(agentRoot(input.stateDir), loop.worktree))
    await git(c.repoPath, 'worktree', 'remove', '--force', loop.worktree).catch((e: unknown) =>
      c.log(`дерево агента не убрано: ${(e as Error).message}`.slice(0, 500)),
    );
  c.save({
    ...c.get(),
    phase: 'done',
    stop: undefined,
    pending: undefined,
    done: {
      at,
      head,
      targetRef: repo.targetRef,
      from: target ?? loop.base,
      recordId: record.id,
    },
    teardown: { at, ...t },
  });
  return {
    kind: 'done',
    message: contains
      ? `выпуск готов: раунд ${record.round} одобрен, gates зелёные — ${repo.targetRef} (${target!.slice(0, 12)}) уже содержит HEAD ${head.slice(0, 12)} ветки ${loop.branch}, цель не тронута; никого не будили`
      : `выпуск готов: раунд ${record.round} одобрен, gates зелёные — ${repo.targetRef} продвинута ${target && target !== head ? `с ${target.slice(0, 12)} ` : ''}до ${head.slice(0, 12)} (ветка ${loop.branch}); никого не будили`,
  };
}

/** Прочитать файл постановки или ответов для CLI: недоступный или пустой — `INVALID_INPUT`. */
export function readInputFile(path: string, flag: string): { path: string; text: string } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new HarnessError(
      'INVALID_INPUT',
      `${flag}: файл недоступен: ${(error as Error).message}`,
      [{ path: [flag], message: path }],
    );
  }
  if (!text.trim())
    throw new HarnessError('INVALID_INPUT', `${flag}: пустой файл`, [
      { path: [flag], message: path },
    ]);
  return { path: resolve(path), text };
}

/** Хост ревью для цикла: открыть состояние на время вызова и закрыть. */
export interface AgentReviewHost {
  engine: Pick<Engine, 'read'>;
  reviewRelease(input: ReleaseReviewInput): Promise<CodeReviewRecord>;
  close(): void;
}

/**
 * Порт ревью цикла над состоянием harness (`review-release` с договором из
 * файлов): каждое обращение открывает состояние и закрывает его — драйвер
 * идёт часами и базу между раундами не держит.
 */
export function harnessReviewPort(open: () => AgentReviewHost): AgentReviewPort {
  const using = <T>(fn: (h: AgentReviewHost) => T): T => {
    const h = open();
    try {
      return fn(h);
    } finally {
      h.close();
    }
  };
  return {
    async review(i) {
      const h = open();
      try {
        return await h.reviewRelease({
          base: i.base,
          head: i.head,
          inputs: i.inputs,
          subject: i.subject,
          maxRounds: i.maxRounds,
          ...(i.signal ? { signal: i.signal } : {}),
        });
      } finally {
        h.close();
      }
    },
    rounds: (subject) =>
      using((h) =>
        h.engine.read((v) =>
          v
            .locals('code-reviews', WORKSPACE_OWNER)
            .map((r) => r.value)
            .filter((r) => r.subject === subject)
            .sort((a, b) => a.round - b.round),
        ),
      ),
    reviewerUsage: (subject, since) =>
      using((h) =>
        h.engine.read((v) => {
          const calls = callRecords(v).filter(
            (r) => r.subjectId === subject && r.startedAt >= since,
          );
          if (!calls.length) return undefined;
          return calls.reduce(
            (s, r) => ({
              ...addUsage(s, r.usage),
              usd: r.costUsd === null ? addUsage(s, r.usage).usd : (s.usd ?? 0) + r.costUsd,
            }),
            emptyTokens(),
          );
        }),
      ),
  };
}
