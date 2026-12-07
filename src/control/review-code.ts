import {
  FAILURE_PATHS_RELEASE_TEXT,
  PLAIN_CHECKOUT_RELEASE_TEXT,
  RELEASE_REVIEW_COMPLETENESS_TEXT,
} from '../engine/prompt.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  HarnessError,
  REVIEW_ITEMS_LIMIT,
  WORKSPACE_OWNER,
  codeReview,
  codeReviewRecordSchema,
  digestOf,
  findingId,
  gatesDataSchema,
  issuePath,
  mcpEnvironment,
  reviewIssues,
  reviewResultSchema,
  roleBinding,
  selectReviewer,
  type Author,
  type CodeReviewGates,
  type CodeReviewRecord,
  type ExecutionPolicy,
  type RuntimeAdapter,
  type RuntimeName,
  type ReviewPassesRecord,
  blockingOf,
  mergePasses,
  rejectSummary,
  needsSecondPass,
  refutePromptText,
  refuteResultSchema,
  reviewPassModeOf,
  reviewPassesRecordSchema,
  releaseFirstPassesOf,
  type ReviewResult,
} from '../contracts/index.ts';
import { refuteOutputSchema, reviewOutputSchema } from '../agents/schemas.ts';
import { redactInspection } from '../agents/inspect.ts';
import { chooseCheckoutRoot, checkoutPath } from '../environment/checkout-root.ts';
import { credentialPaths } from '../environment/isolation.ts';
import { executionEnvironment, type SetupRetry } from '../environment/lifecycle.ts';
import { git, hostGitArgs } from '../environment/process.ts';
import { redactDeep, redactThenClip } from '../environment/redaction.ts';
import type { Engine } from '../engine/engine.ts';
import { TaskFailure } from '../engine/failure.ts';
import { measuredInvoke } from '../engine/measured.ts';
import { HARNESS_VERSION } from '../package.ts';
import { GATES_RESULT_FILE } from './gates-check.ts';
import { findingIdentifiers, introducedIdentifiers, rootCauseGroups } from './root-cause.ts';
import { SAFE_DEFAULT_TEXT } from './safe-default.ts';
import {
  PROTECTED_SETTING_TEXT,
  SETTING_RULE_PREFIX,
  settingMissMessage,
  settingMissEnvironment,
  settingMissOpen,
  settingMissSource,
  releaseSettingKeys,
  settingMisses,
  withGatesPassed,
} from './setting-check.ts';

/** Git без обрезки вывода: stdout целиком (Buffer), предел — `maxBuffer`. */
export const rawGit = (cwd: string, args: string[], options: { maxBuffer?: number } = {}) =>
  new Promise<Buffer>((resolveOut, reject) => {
    execFile(
      'git',
      hostGitArgs(cwd, args),
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        timeout: REVIEW_CODE_GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
      },
      (error, stdout) => {
        if (error) reject(error instanceof Error ? error : new Error('git: отказ'));
        else resolveOut(stdout);
      },
    );
  });

/** Прерванный обзор (сигнал, предел времени) — отказ CANCELLED; раунд не записывается. */
const cancelled = (signal: AbortSignal) =>
  new HarnessError(
    'CANCELLED',
    'Обзор кода прерван: ' +
      (signal.reason instanceof Error ? signal.reason.message : 'предел времени'),
  );

/** Предел одного вызова git подготовки обзора (diff, имена). */
const REVIEW_CODE_GIT_TIMEOUT_MS = 120_000;

/** Предел diff обзора: больший — отказ до вызова (сузьте диапазон). */
export const REVIEW_CODE_DIFF_LIMIT = 4 * 1024 * 1024;

export interface CodeReviewInput {
  /** Репозиторий политики; нет — единственный. */
  repositoryId?: string;
  /** Роль, правило ревью кода которой выбирает reviewer; нет — единственная роль репозитория. */
  role?: string;
  /** Автор кода; нет — writer роли. */
  author?: Author;
  /** База (SHA или ref): diff — от merge-base(base, head). */
  base: string;
  /** Проверяемый коммит (SHA, ref или `HEAD`). */
  head: string;
  signal?: AbortSignal;
}

export interface CodeReviewContext {
  engine: Engine;
  policy: ExecutionPolicy;
  adapters: Partial<Record<RuntimeName, RuntimeAdapter>>;
  stateDir: string;
  repoPath(path: string): string;
  checkoutRoot?: string;
  environment?: NodeJS.ProcessEnv;
  /** Пауза перед повтором упавшего шага setup/ready в gates ревью выпуска (alpha.86, A2; тесты). */
  setupRetryBackoffMs?: number;
}

const rev = async (path: string, ref: string, flag: string, repositoryId: string) => {
  try {
    return await git(path, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  } catch {
    throw new HarnessError('NOT_FOUND', `Коммит ${ref} не найден в ${repositoryId}`, [
      { path: [flag], message: ref },
    ]);
  }
};

/** Репозиторий обзора: названный или единственный в политике; иначе отказ. */
export function reviewRepository(policy: ExecutionPolicy, repositoryId: string | undefined) {
  const repo = repositoryId
    ? policy.repositories.find((r) => r.id === repositoryId)
    : policy.repositories.length === 1
      ? policy.repositories[0]
      : undefined;
  if (!repo)
    throw new HarnessError(
      repositoryId ? 'NOT_FOUND' : 'INVALID_INPUT',
      repositoryId
        ? 'Репозиторий не объявлен в политике: ' + repositoryId
        : `В политике несколько репозиториев (${policy.repositories.map((r) => r.id).join(', ')}): назовите --repository`,
    );
  return repo;
}

/**
 * Ревью выпуска поверх обзора ветки (`harness review-release`): договор
 * выпуска, прочитанный на проверяемом head, — разделы запроса reviewer.
 */
export interface ReleaseContract {
  /**
   * Договор выпуска на head: текст для запроса (обрезан пределами запроса) и
   * digest ПОЛНОГО текста — основание раунда (правка за пределом обрезки —
   * тоже другой договор).
   */
  contract(at: { path: string; head: string }): Promise<{
    prompt: string;
    digest: string;
    /** Договор из файлов (alpha.85, поток agent): что записать в `inputs` раунда. */
    inputs?: CodeReviewRecord['inputs'];
  }>;
  /**
   * Свой ключ предмета ревью выпуска (alpha.85, поток agent): у каждого цикла
   * agent свои раунды, даже от той же базы.
   */
  subject?: string;
  /**
   * Поток pair (alpha.84): сдачи шли без gates и ревью — раздел запроса
   * (`PAIR_RELEASE_TEXT`) вместо «каждая работа прошла свои gates и ревью».
   */
  pair?: {
    /** Второй проход строгий, как у ревью сдачи (в pair — всегда). */
    strict: boolean;
    /** Предел раундов ревью выпуска вместо `maxAttempts * 2` (`pairReleaseReviewCap`). */
    maxRounds?: number;
  };
  /**
   * Полный прогон gates на head, начатый вместе с проходами (alpha.84, A4):
   * обзор ждёт его после проходов; провалившийся gate — блокирующая находка
   * этого же раунда, а не отказ до ревью. Отказ обещания (прогон прерван) —
   * отказ раунда.
   */
  gates?: Promise<ReleaseGatesOutcome>;
  /**
   * Проход в чистом окружении (alpha.85, R3): после полного прогона (или
   * сразу при годном прежнем; в потоке agent, alpha.86 — сразу, рядом с
   * полным прогоном), параллельно с проходами; его находки —
   * раунда. Обещание не отказывает (отказ прохода — в `cleanEnv.error`).
   * Запуск — функция: обзор начинает проход только после сверки с прежним
   * одобренным раундом (ревью R2-S1), возвращённый прежний раунд прохода
   * не оставляет.
   */
  clean?: () => Promise<CleanEnvOutcome>;
}

/** Ключ предмета ревью выпуска: репозиторий, роль, база (SHA) и, у цикла agent, его ID. */
export const releaseReviewSubject = (
  repositoryId: string,
  role: string,
  base: string,
  loop?: string,
) => digestOf({ kind: 'release-review', repositoryId, role, base, ...(loop ? { loop } : {}) });

/**
 * Предмет ревью выпуска, которое `review-release` откроет без `--role`
 * (единственная роль репозитория); ролей несколько — `undefined`.
 */
export function defaultReleaseSubject(
  policy: ExecutionPolicy,
  repositoryId: string,
  base: string,
  loop?: string,
): string | undefined {
  const roles = rolesOf(policy, repositoryId);
  return roles.length === 1 ? releaseReviewSubject(repositoryId, roles[0]!, base, loop) : undefined;
}

/**
 * Предметы ревью выпуска всех ролей репозитория: роль,
 * которую выбрало ревью, вызывающему неизвестна, а расход reviewer
 * записан под предметом этой роли.
 */
export function releaseReviewSubjects(
  policy: ExecutionPolicy,
  repositoryId: string,
  base: string,
  loop?: string,
): string[] {
  return rolesOf(policy, repositoryId).map((role) =>
    releaseReviewSubject(repositoryId, role, base, loop),
  );
}

/** Правило находки провалившегося gate раунда выпуска: `controller-gate:<id>`. */
export const GATE_RULE_PREFIX = 'controller-gate:';
/** Правило находки прохода в чистом окружении (alpha.85): `controller-clean-env:<id>`. */
export const CLEAN_ENV_RULE_PREFIX = 'controller-clean-env:';

/**
 * Начало текста находки gate, упавшего по окружению или инструменту, а не по
 * коду (alpha.84): такую находку исполнитель не исправит — поток pair отдаёт
 * раунд ведущему.
 */
export const GATE_ENVIRONMENT_TEXT = 'This is an environment or tool failure';

/** Находка controller этого раунда (провал gate, проход в чистом окружении, настройка). */
interface ControllerNow {
  message: string;
  rule: string;
  path: string;
  severity: 'blocking' | 'note';
  heldBack?: string[];
  /** Gate красный и в записанном полном прогоне на базе цикла (alpha.87, A2). */
  redAtBase?: { run: string; log: string };
}

/** ID находок controller: по gate и по переменной с местом, не по тексту. */
const gateFindingId = (subject: string, gate: string) =>
  digestOf({ subject, controller: 'gate', gate });
const cleanFindingId = (subject: string, gate: string) =>
  digestOf({ subject, controller: 'clean-env', gate });
const settingFindingId = (subject: string, key: string, path: string) =>
  digestOf({ subject, controller: 'setting', key, path });

/**
 * Находка controller без вызова модели (провал gate, пропуск настройки):
 * правило с префиксом controller и ID, который controller сам вычислил для
 * этого gate или этой переменной с местом (у gate — и путь `gate:<id>`).
 * Находка reviewer с таким текстом правила — обычная находка: её ID — по
 * тексту, и controller её не закрывает и не держит.
 */
export function controllerFinding(
  subject: string,
  f: { id: string; rule?: string | null | undefined; path?: string | null | undefined },
): boolean {
  const rule = f.rule ?? '';
  if (rule.startsWith(GATE_RULE_PREFIX)) {
    const gate = rule.slice(GATE_RULE_PREFIX.length);
    return f.path === 'gate:' + gate && f.id === gateFindingId(subject, gate);
  }
  if (rule.startsWith(CLEAN_ENV_RULE_PREFIX)) {
    const gate = rule.slice(CLEAN_ENV_RULE_PREFIX.length);
    return f.path === 'clean-env:' + gate && f.id === cleanFindingId(subject, gate);
  }
  if (rule.startsWith(SETTING_RULE_PREFIX))
    return (
      !!f.path && f.id === settingFindingId(subject, rule.slice(SETTING_RULE_PREFIX.length), f.path)
    );
  return false;
}

/** Находка controller о gate, упавшем по окружению (`GATE_ENVIRONMENT_TEXT`). */
export const environmentGateFinding = (
  subject: string,
  f: { id: string; rule?: string | null; path?: string | null; message: string },
) =>
  (!!f.rule?.startsWith(GATE_RULE_PREFIX) || !!f.rule?.startsWith(CLEAN_ENV_RULE_PREFIX)) &&
  controllerFinding(subject, f) &&
  f.message.includes(GATE_ENVIRONMENT_TEXT);

/**
 * Итог прохода в чистом окружении ревью выпуска (alpha.85, R3): находки
 * (`CLEAN_ENV_RULE_PREFIX`; блокирующая — дефект выпуска, заметка — красный
 * и на merge-base или окружение), набор gates этого раунда (прежняя находка
 * gate вне набора закрывается) и итог для записи.
 */
export interface CleanEnvOutcome {
  /** Нет — сбой прохода: набор неизвестен, прежние находки держатся. */
  set?: string[];
  findings: {
    gate: string;
    severity: 'blocking' | 'note';
    message: string;
    heldBack?: string[];
  }[];
  /** ID `release.cleanEnvGates`, которых нет среди gates репозитория. */
  unknown: string[];
  cleanEnv?: {
    gates: string[];
    passed: boolean;
    /** Собственное время прохода: его прогоны от начала setup до конца (alpha.87). */
    durationMs: number;
    /**
     * Ожидание полного прогона gates до начала своего setup (alpha.87): после
     * прогона — его конца, рядом с ним — подъёма его окружения.
     */
    waitMs?: number;
    error?: string;
    /** Gates, прошедшие в чистом окружении: их прежние находки закрываются. */
    passedGates: string[];
    /** Красные и на merge-base: заметки «existing, outside the release». */
    preexisting?: string[];
    /** Провалы окружения или инструмента: заметки. */
    environment?: string[];
    /** Повторы упавших шагов setup/ready прохода (alpha.86 A2). */
    setupRetries?: SetupRetry[];
  };
}

/** Итог полного прогона gates, исполненного параллельно с проходами ревью выпуска. */
export interface ReleaseGatesOutcome {
  /** Итог прогона в виде evidence раунда (`gates-at/<id>/result.json`). */
  evidence?: CodeReviewGates;
  /**
   * Блокирующие находки провалившихся gates (`GATE_RULE_PREFIX`);
   * `heldBack` — gates, которые удержал этот корень (пишется в находку).
   */
  findings: {
    gate: string;
    message: string;
    heldBack?: string[];
    /** Красный и в записанном полном прогоне на базе цикла (alpha.87, A2). */
    redAtBase?: { run: string; log: string };
  }[];
  /**
   * Имена (не значения) переменных окружения, которые прогон дал командам
   * gates (alpha.87): в записи раунда `gatesRun.envNames` и один раз в
   * сообщении исправлений, не в тексте находок.
   */
  envNames?: string[];
  /**
   * Gates, не исполненные из-за провала своей предпосылки (alpha.85): не
   * находки; их прежняя находка остаётся как была — прогон её не проверил.
   */
  heldBack?: string[];
  /** Gates, прошедшие в полном прогоне (и покрытые): база прохода в чистом окружении. */
  green: string[];
  run: { id: string; passed: boolean; durationMs: number };
  /** Начало прогона (мс эпохи): от него считается стена раунда. */
  startedAt: number;
  /** Повторы упавших шагов setup/ready этого прогона (alpha.86, A2). */
  setupRetries?: SetupRetry[];
}

/** Начало запроса ревью выпуска: в потоке pair (alpha.84) работы gates и ревью сдачи не проходили. */
const RELEASE_HEAD =
  'You independently review a release before it is declared done: the accepted target of all works of this release. Do not edit files. Every work already passed its own gates and per-attempt review; your job is';
const PAIR_RELEASE_HEAD =
  'You independently review a release before it is declared done: the accepted target of all works of this release. Do not edit files. Your job is';

/**
 * Ревью выпуска потока pair (alpha.84): у работ не было ни gates, ни ревью
 * сдачи — раунд выпуска единственная проверка; классы дефектов, которые в
 * других потоках ловит ревью сдачи, — пунктами чек-листа.
 */
export const PAIR_RELEASE_TEXT =
  'Pair flow: the works of this release had no gates and no review at their handovers; the writer ran the gates itself, and this round (with the full gates run on head) is the only independent check of the code. Apply the defect classes of the release round with that in mind: nothing earlier has looked for them.';

/** Роли, применимые к репозиторию: общие и свои роли репозитория. */
const rolesOf = (policy: ExecutionPolicy, repositoryId: string) => [
  ...new Set([
    ...Object.keys(policy.roles),
    ...Object.keys(policy.repositories.find((r) => r.id === repositoryId)?.roles ?? {}),
  ]),
];

/**
 * Последний итог `harness gates --sha` на этом коммите в каталоге состояния
 * (`gates-at/<id>/result.json`): самый поздний по времени записи. Файлы вне
 * схемы и чужих SHA пропускаются.
 */
export async function gatesEvidenceFor(
  stateDir: string,
  repositoryId: string,
  sha: string,
): Promise<CodeReviewGates | undefined> {
  const root = join(stateDir, 'gates-at');
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return undefined;
  }
  let best: CodeReviewGates | undefined;
  for (const name of names) {
    const file = join(root, name, GATES_RESULT_FILE);
    let raw: unknown;
    try {
      if (!(await stat(file)).isFile()) continue;
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      continue;
    }
    const at = (raw as { at?: unknown } | null)?.at;
    const parsed = gatesDataSchema.safeParse((raw as { data?: unknown } | null)?.data);
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at)) || !parsed.success) continue;
    const d = parsed.data;
    if (d.repositoryId !== repositoryId || d.sha !== sha) continue;
    const candidate: CodeReviewGates = {
      id: d.id,
      sha: d.sha,
      passed: d.passed,
      at: new Date(Date.parse(at)).toISOString(),
      gates: d.gates.slice(0, 200).map((g) => ({ gate: g.gate, status: g.status })),
      logs: d.logs.slice(0, 1000),
    };
    if (!best || Date.parse(candidate.at) > Date.parse(best.at)) best = candidate;
  }
  return best;
}

/**
 * Технический обзор уже написанной ветки (`harness review-code`). Reviewer
 * выбирается правилом ревью кода роли по вендору автора (отказ до вызова),
 * читает diff `merge-base(base, head)..head` в отдельном рабочем дереве на
 * `head` (только чтение) и отвечает по схеме ревью. Раунд записывается в
 * `code-reviews` каталога состояния; поручения, попытки и target ref не
 * меняются: это не приёмка.
 */
export function reviewCode(
  ctx: CodeReviewContext,
  input: CodeReviewInput,
): Promise<CodeReviewRecord> {
  return reviewBranch(ctx, input);
}

/**
 * Общий ход обзора ветки и ревью выпуска (`release`): выбор reviewer,
 * diff, раунды предмета с переходами прежних находок, запись в `code-reviews`.
 * Ревью выпуска отличается предметом (репозиторий, роль, SHA базы — head
 * выпуска движется с каждой принятой работой), вступлением запроса и
 * договором выпуска в нём.
 */
export async function reviewBranch(
  ctx: CodeReviewContext,
  input: CodeReviewInput,
  release?: ReleaseContract,
): Promise<CodeReviewRecord> {
  const reviewStarted = Date.now();
  const { engine, policy } = ctx;
  const label = release ? 'review-release' : 'review-code';
  const repo = reviewRepository(policy, input.repositoryId);
  const roles = rolesOf(policy, repo.id);
  const role = input.role ?? (roles.length === 1 ? roles[0] : undefined);
  if (!role)
    throw new HarnessError(
      'INVALID_INPUT',
      `${label}: у репозитория ${repo.id} несколько ролей (${roles.join(', ')}): назовите --role`,
      [{ path: ['--role'], message: roles.join(', ') }],
    );
  const binding = roleBinding(policy, role, repo.id);
  if (!binding)
    throw new HarnessError('NOT_FOUND', `Роль ${role} не описана в политике`, [
      { path: ['--role'], message: role },
    ]);
  const author: Author = input.author ?? binding.writer.runtime;
  const choice = selectReviewer(policy, 'code', { runtime: author }, role, repo.id);
  if (!choice.ok) throw new HarnessError(choice.code, choice.message);
  const rule = codeReview(policy, role, repo.id);
  const profile = choice.reviewer.toolProfile;
  const reviewerBinding = digestOf({
    reviewer: choice.reviewer,
    vendor: rule.vendor,
    ...(profile ? { tools: policy.toolProfiles[profile] ?? null } : {}),
  });

  const path = ctx.repoPath(repo.path);
  const base = await rev(path, input.base, '--base', repo.id);
  const head = await rev(path, input.head, '--head', repo.id);
  let mergeBase: string;
  try {
    mergeBase = await git(path, 'merge-base', base, head);
  } catch {
    throw new HarnessError('INVALID_INPUT', `У ${input.base} и ${input.head} нет общего предка`, [
      { path: ['--base'], message: input.base },
    ]);
  }
  // Полный вывод git без обрезки (`git()` хранит только хвост stdout) и имена
  // без C-кавычек и обрезки пробелов (`-z`).
  const names = (await rawGit(path, ['diff', '--name-only', '-z', '--no-renames', mergeBase, head]))
    .toString('utf8')
    .split('\0')
    .filter((n) => n.length > 0);
  // Выпуск без изменений в репозитории (все работы уже выполнены — alpha.69):
  // ревью выпуска идёт против текущего дерева, diff пуст и назван так.
  if (!names.length && !release)
    throw new HarnessError(
      'INVALID_INPUT',
      `${label}: между merge-base(${input.base}, ${input.head}) и ${input.head} нет изменений`,
      [{ path: ['--head'], message: input.head }],
    );
  let diff: string;
  try {
    diff = (
      await rawGit(path, ['diff', '--no-ext-diff', '--no-textconv', mergeBase, head], {
        maxBuffer: REVIEW_CODE_DIFF_LIMIT,
      })
    ).toString('utf8');
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    throw new HarnessError(
      'INVALID_INPUT',
      `${label}: diff больше предела ${REVIEW_CODE_DIFF_LIMIT} байт; сузьте диапазон`,
      [{ path: ['--base'], message: input.base }],
    );
  }
  const commits = Number(await git(path, 'rev-list', '--count', `${mergeBase}..${head}`));
  const subject = release
    ? releaseReviewSubject(repo.id, role, base, release.subject)
    : digestOf({
        kind: 'code-review',
        repositoryId: repo.id,
        role,
        base: input.base,
        head: input.head,
      });
  const contract = release ? await release.contract({ path, head }) : undefined;
  const contextDigest = contract?.digest;

  const rounds = engine.read((v) =>
    v
      .locals('code-reviews', WORKSPACE_OWNER)
      .map((r) => r.value)
      .filter((r) => r.subject === subject)
      .sort((a, b) => a.round - b.round),
  );
  const last = rounds.at(-1);
  // Итог gates на head — часть основания раунда: новый итог (в том числе
  // провал после прежнего PASS) — новый раунд, а не прежнее одобрение.
  const gates = await gatesEvidenceFor(ctx.stateDir, repo.id, head);
  // Прежний одобренный раунд не возвращается, пока идёт новый полный прогон
  // gates (alpha.84): его итог — часть основания раунда.
  if (
    !release?.gates &&
    last &&
    last.approved &&
    last.head === head &&
    last.mergeBase === mergeBase &&
    last.authorRuntime === author &&
    last.reviewerBinding === reviewerBinding &&
    last.gates?.id === gates?.id &&
    last.contextDigest === contextDigest
  )
    return last;
  const before = last?.round ?? 0;
  const maxRounds = release?.pair?.maxRounds ?? policy.maxAttempts * 2;
  if (before >= maxRounds)
    throw new HarnessError(
      'ATTEMPTS_EXHAUSTED',
      `Исчерпаны раунды обзора ${repo.id} ${input.base}..${input.head} (${maxRounds})`,
    );
  const adapter = ctx.adapters[choice.reviewer.runtime];
  if (!adapter)
    throw new HarnessError(
      'RUNTIME_UNAVAILABLE',
      'Runtime не подключён: ' + choice.reviewer.runtime,
    );
  const lastFindings = last?.findings ?? [];
  // Находки controller (alpha.84: провал gate, пропуск настройки) закрывает и
  // держит сам controller — reviewer их переходов не называет.
  const open = lastFindings.filter((f) => f.status === 'open' && !controllerFinding(subject, f));
  if (new Set(open.map((f) => f.id)).size > REVIEW_ITEMS_LIMIT)
    throw new HarnessError(
      'REVIEW_PROTOCOL_INVALID',
      `Обзор ${repo.id}: открытых находок больше предела ${REVIEW_ITEMS_LIMIT}; нового вызова нет`,
    );
  const round = before + 1;
  // Проход в чистом окружении (ревью R2-S1): только для нового раунда.
  const cleanStarted = release?.clean?.();
  // Раунд 2+ ревью выпуска (alpha.82, P16a-1): изменения с head прошлого
  // раунда — исправления его находок — отдельным разделом. В пилоте первая
  // правка ввела новую настройку и не дописала её в пример окружения,
  // генератор и документ установки: три раунда ушли на её следы.
  const delta = release && last ? await releaseDelta(path, last.head, head) : undefined;
  // Сверка настроек (alpha.84, B4): переменная, добавленная изменениями с
  // прошлого раунда в пример окружения или compose, должна быть во всех местах
  // своего семейства — находка без вызова модели. Прежние такие находки
  // пересверяются на head: закрывает их controller.
  const settings = new Map<string, { message: string; rule: string; path: string }>();
  if (delta)
    for (const m of await settingMisses(path, delta.from, head, {
      protectedPaths: repo.protectedPaths,
      releaseFiles: names,
    }).catch(() => []))
      settings.set(settingFindingId(subject, m.key, m.place), {
        message: settingMissMessage(m),
        rule: SETTING_RULE_PREFIX + m.key,
        path: m.place,
      });
  const settingsClosed = new Map<string, string>();
  if (release)
    for (const f of lastFindings)
      if (
        f.status === 'open' &&
        f.rule?.startsWith(SETTING_RULE_PREFIX) &&
        f.path &&
        controllerFinding(subject, f)
      ) {
        const key = f.rule.slice(SETTING_RULE_PREFIX.length);
        if (settings.has(settingFindingId(subject, key, f.path))) continue;
        const environment = settingMissEnvironment(f.message);
        const state = await settingMissOpen(path, head, key, f.path, settingMissSource(f.message), {
          protectedPaths: repo.protectedPaths,
          ...(environment ? { environment } : {}),
        });
        if (!state.open) settingsClosed.set(f.id, 'controller: ' + state.basis);
      }

  const tools = profile ? policy.toolProfiles[profile] : undefined;
  let execution: ReturnType<typeof executionEnvironment>;
  try {
    execution = executionEnvironment(
      [
        policy.environment,
        repo.environment,
        tools?.environment,
        ...(tools ? [mcpEnvironment(tools)] : []),
      ],
      {},
      ctx.environment ?? process.env,
      policy.toolchain,
    );
  } catch (error) {
    throw new HarnessError(
      'RUNTIME_UNAVAILABLE',
      error instanceof Error ? error.message : String(error),
    );
  }

  const id = `${release ? 'RR' : 'RC'}-${randomUUID()}`;
  const stateDir = resolve(ctx.stateDir);
  const dir = join(stateDir, label, id);
  await mkdir(dir, { recursive: true });
  const repos = policy.repositories.map((r) => ctx.repoPath(r.path));
  const hidden = [...new Set([stateDir, ...repos])];
  // Рабочее дерево на head — вне дерева репозитория, как у `harness gates`.
  const placement = chooseCheckoutRoot({
    stateDirs: [stateDir],
    repositories: repos,
    hidden: [...hidden, ...credentialPaths()],
    ...(ctx.checkoutRoot ? { configured: ctx.checkoutRoot } : {}),
  });
  const trees = checkoutPath(placement, dir, repo.id, label, id);
  const cwd = join(trees, 'worktree');
  await mkdir(dirname(cwd), { recursive: true });

  // Запрос; `angle` — раздел второго независимого первого прохода (alpha.83)
  // перед diff: тот же договор, другой угол. Первый проход — без него.
  const assemble = (angle?: string) =>
    [
      release
        ? (release.pair ? PAIR_RELEASE_HEAD : RELEASE_HEAD) +
          ' the release as a whole against the RELEASE CONTRACT below: the orders and their acceptance criteria, the briefs, the owner answers and answer documents, and the deploy topology. Check that what the tests exercised is what production will run: production routing and environment (gateway/proxy configs, production env files, public URLs of media, uploads and API) must route every user-visible path the works added, not only the API port the tests called directly. A missing or inconsistent production route, env value or deploy step is a blocking finding. Report concrete findings with path, line, rule, consequence and evidence.'
        : 'You independently review an already written branch: code written outside the harness. Do not edit files. This is a technical review, not acceptance. Reject missing tests, weakened tests or checks, policy changes and unsafe changes. Report concrete findings with path, line, rule, consequence and evidence.',
      `Role: ${role}. Repository: ${repo.id}. Author: ${author}. Review subject round ${round}.`,
      `Base ${input.base} (${base}); merge base ${mergeBase}; head ${input.head} (${head}); ${commits} commits, ${names.length} files. The working directory is a detached checkout of head.`,
      release?.gates
        ? "The controller runs the full gates of this repository on head in parallel with this review (harness gates), and the project's own checks once more in a clean environment (no harness variables, no .env files); a failing gate is added to this round by the controller as a blocking finding. Do not report gate results yourself."
        : gates
          ? `Gates run by the controller on head (harness gates ${gates.id}, ${gates.at}): ` +
            JSON.stringify({ passed: gates.passed, gates: gates.gates })
          : 'No controller gate results are recorded for head; gates were not run by the harness for this review.',
      open.length
        ? 'Previous open findings. For each, report its state in `previous` (closed, open or withdrawn) with a concrete basis' +
          (release ? RELEASE_PREVIOUS_TEXT : '') +
          ': ' +
          JSON.stringify(open.map((f) => ({ id: f.id, severity: f.severity, message: f.message })))
        : '',
      delta ? releaseDeltaText(delta, last!.round) : '',
      settings.size
        ? 'Mechanical setting check by the controller (already recorded as findings of this round; do not report them again): ' +
          JSON.stringify([...settings.values()].map((x) => ({ path: x.path, message: x.message })))
        : '',
      contract?.prompt ?? '',
      release?.pair ? PAIR_RELEASE_TEXT : '',
      release ? FAILURE_PATHS_RELEASE_TEXT : '',
      release ? RELEASE_REVIEW_COMPLETENESS_TEXT : '',
      release ? PLAIN_CHECKOUT_RELEASE_TEXT : '',
      release ? RELEASE_SCOPE_TEXT : '',
      release ? RELEASE_DEFECT_CLASSES_TEXT : '',
      release ? reviewerProtectedPathsText(repo.protectedPaths) : '',
      angle ?? '',
      'Report execution.commands or an empty list with execution.noCommandsReason. Findings need a message; use null where a field does not apply.',
      names.length
        ? 'Exact diff to review:\n' + diff
        : 'There are no changes between the release base and head in this repository (the release changed nothing here): review the accepted tree at head against the release contract and approve only if it already satisfies every criterion.',
      'No secrets in output. Explain actions and evidence, not private reasoning.',
    ]
      .filter(Boolean)
      .join('\n\n');
  const prompt = assemble();
  await writeFile(join(dir, 'prompt.txt'), prompt);

  const signal = input.signal ?? AbortSignal.timeout(policy.runTimeoutMs + 5000);
  /** Деревья первых проходов, созданные этим вызовом: убираются в `finally`. */
  const trees_: string[] = [];
  let response: Awaited<ReturnType<typeof measuredInvoke>>;
  // Reviewer только читает: изменённое им дерево (файлы, HEAD) — отказ раунда,
  // проверяется до уборки дерева.
  let mutated: string | undefined;
  let passes: ReviewPassesRecord | undefined;
  let independent: CodeReviewRecord['independent'];
  /**
   * Проход этого вызова закончился не итогом `ok`: вернулся отменённым, по
   * таймауту или с отказом, бросил ошибку или закончился уже после отмены
   * вызова. Адаптер отмену не бросает, а возвращает (`cancelled`), так что
   * неполный набор проходов выглядел бы как итог `ok`; такой набор не
   * хранится — повтор исполняет проходы снова (сбой мог быть временным).
   */
  let cutShort = false;
  const passEnded = (status: string) => {
    if (signal.aborted || status !== 'ok') cutShort = true;
  };
  /** Первый проход в своём detached-дереве head; изменённое дерево — `mutated`. */
  const firstPass = async (
    treeCwd: string,
    artifactDir: string,
    stage: string,
    request: string = prompt,
  ) => {
    await git(path, 'worktree', 'add', '--detach', treeCwd, head);
    trees_.push(treeCwd);
    const out = await measuredInvoke(
      engine,
      adapter,
      {
        callId: randomUUID(),
        task: 'review-code',
        binding: choice.reviewer,
        cwd: treeCwd,
        prompt: request,
        outputSchema: reviewOutputSchema,
        session: { kind: 'fresh' },
        sandbox: {
          mode: policy.isolation.mode,
          writable: [],
          denied: hidden,
          ...(placement.root ? { checkouts: [placement.root] } : {}),
          readable: [treeCwd, ...repos.map((r) => join(r, '.git'))],
          network: { domains: policy.isolation.domains },
        },
        timeoutMs: policy.runTimeoutMs,
        env: Object.fromEntries(
          Object.entries(execution.env).filter((e): e is [string, string] => e[1] !== undefined),
        ),
        artifactDir,
        secrets: [...(execution.redact.secrets ?? [])],
      },
      signal,
      { repositoryId: repo.id, subjectId: subject, subjectKind: 'other', stage },
    ).catch((error: unknown) => {
      if (signal.aborted) throw cancelled(signal);
      if (error instanceof TaskFailure && error.kind === 'budget')
        throw new HarnessError('BUDGET_EXHAUSTED', error.message);
      throw error;
    });
    passEnded(out.status);
    const dirty = await git(
      treeCwd,
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
    ).catch(() => '(git status не ответил)');
    const now = await git(treeCwd, 'rev-parse', 'HEAD').catch(() => '');
    return {
      response: out,
      mutated:
        dirty || now !== head
          ? `reviewer изменил рабочее дерево обзора${now !== head ? ' (HEAD сдвинут)' : ''}`
          : undefined,
    };
  };
  // Первый раунд ревью выпуска (alpha.82, P16a-3): два независимых первых
  // прохода на одном запросе — пропуски одного reviewer не решают выпуск.
  // Находки объединяются, одобрение — только у обоих; второй без валидного
  // ответа — итог по первому с записанной причиной. Изменённое дерево любого
  // — отказ раунда.
  const count = release && round === 1 ? releaseFirstPassesOf(policy.review.passes) : 1;
  // Итог проходов ревью выпуска на том же запросе (alpha.86, A3): попытка,
  // отказанная после проходов (провал setup прогона gates), оставляет их
  // итог; повтор с тем же head, договором, раундом и reviewer проходы не
  // исполняет снова. Ключ — digest запроса (head, договор, раунд, прежние
  // находки, diff) и назначения reviewer.
  // Только договор из файлов (поток agent): pair и lead заморожены.
  const passKey = contract?.inputs?.length
    ? digestOf({
        // Версия harness: итог, записанный другой версией, не
        // берётся — форма записи и запроса могла измениться.
        harness: HARNESS_VERSION,
        subject,
        head,
        mergeBase,
        contextDigest: contextDigest ?? null,
        reviewerBinding,
        author,
        count,
        mode: reviewPassModeOf(policy.review.passes, { kind: 'release' }).mode,
        strict: !!release?.pair?.strict,
        prompt: digestOf(prompt),
      })
    : undefined;
  const stored = passKey ? await readStoredPasses(stateDir, passKey) : undefined;
  try {
    if (stored) {
      response = stored.response;
      passes = stored.passes;
      independent = stored.independent;
    } else if (count === 2) {
      // Второй первый проход (alpha.83) — с другим углом: чек-лист по
      // договору выпуска и известные классы дефектов; запрос — в артефактах.
      const second = assemble(SECOND_FIRST_PASS_TEXT);
      await mkdir(join(dir, 'second'), { recursive: true });
      await writeFile(join(dir, 'second', 'prompt.txt'), second);
      const settled = await Promise.allSettled([
        firstPass(cwd, dir, 'code-review'),
        firstPass(cwd + '-second', join(dir, 'second'), 'code-review-second', second),
      ]);
      // Отмена — отказ всего вызова, как у одного прохода. Исчерпанный бюджет
      // одного из двух (ревью a82 L1) — итог по другому с причиной; обоих —
      // отказ BUDGET_EXHAUSTED.
      for (const s of settled)
        if (
          s.status === 'rejected' &&
          s.reason instanceof HarnessError &&
          s.reason.code === 'CANCELLED'
        )
          throw s.reason;
      if (settled.some((s) => s.status === 'rejected')) cutShort = true;
      const [a, b] = settled;
      if (a.status === 'rejected' && b.status === 'rejected') throw a.reason;
      const ok = (s: (typeof settled)[number]) =>
        s.status === 'fulfilled' && s.value.response.status === 'ok' && !s.value.mutated
          ? reviewResultSchema.safeParse(s.value.response.output)
          : undefined;
      const pa = ok(a);
      const pb = ok(b);
      mutated = [a, b]
        .map((s) => (s.status === 'fulfilled' ? s.value.mutated : undefined))
        .find(Boolean);
      const valid = [pa, pb].flatMap((p) => (p?.success ? [p.data] : []));
      const primary = (pa?.success ? a : pb?.success ? b : a.status === 'fulfilled' ? a : b) as
        PromiseFulfilledResult<Awaited<ReturnType<typeof firstPass>>> | PromiseRejectedResult;
      if (primary.status === 'rejected') throw primary.reason;
      response = primary.value.response;
      const why = (s: (typeof settled)[number], p: typeof pa) =>
        s.status === 'rejected'
          ? 'вызов не выполнен: ' +
            (s.reason instanceof Error ? s.reason.message : String(s.reason))
          : s.value.mutated
            ? s.value.mutated
            : s.value.response.status !== 'ok'
              ? 'вызов: ' + s.value.response.status
              : p && !p.success
                ? 'ответ вне схемы'
                : undefined;
      if (valid.length === 2) {
        const [x, y] = valid as [ReviewResult, ReviewResult];
        const { all, added } = mergeFirstPassFindings(subject, x.findings, y.findings);
        const kept =
          all.length > REVIEW_ITEMS_LIMIT
            ? [
                ...all.filter((f) => f.severity === 'blocking'),
                ...all.filter((f) => f.severity !== 'blocking'),
              ].slice(0, REVIEW_ITEMS_LIMIT)
            : all;
        response = {
          ...response,
          output: {
            ...x,
            approved: x.approved && y.approved,
            summary: (x.summary + ' / второй независимый проход: ' + y.summary).slice(0, 12000),
            findings: kept,
          },
        };
        independent = {
          count: 2,
          used: 2,
          approved: [x.approved, y.approved],
          blocking: [blockingOf(x.findings).length, blockingOf(y.findings).length],
          added,
        };
      } else {
        const reason = [why(a, pa), why(b, pb)].filter(Boolean).join('; ');
        independent = {
          count: 2,
          used: 1,
          approved: valid.map((v) => v.approved),
          blocking: valid.map((v) => blockingOf(v.findings).length),
          added: 0,
          ...(reason ? { reason: execution.redact(reason).slice(0, 1000) } : {}),
        };
      }
    } else ({ response, mutated } = await firstPass(cwd, dir, 'code-review'));
    // Второй проход приёмки выпуска (alpha.70, умолчание `always`): свежий
    // вызов reviewer опровергает блокирующие находки и ищет пропущенные —
    // в своём detached-дереве head: его изменения не трогают первый проход.
    if (release && !stored && response.status === 'ok' && !mutated) {
      const first = reviewResultSchema.safeParse(response.output);
      const choice2 = reviewPassModeOf(policy.review.passes, { kind: 'release' });
      if (first.success && !reviewIssues(first.data, open).length) {
        const blocking = blockingOf(first.data.findings);
        const record0 = {
          mode: choice2.mode,
          source: choice2.source,
          first: blocking.length,
          confirmed: blocking.length,
          refuted: [],
          missed: 0,
          overturned: false,
        } satisfies Omit<ReviewPassesRecord, 'status'>;
        if (
          !needsSecondPass(choice2.mode, {
            approved: first.data.approved,
            blocking: blocking.length,
          })
        )
          passes = choice2.mode === 'off' ? undefined : { ...record0, status: 'skipped' };
        else {
          const refuteCwd = cwd + '-refute';
          let refute: Awaited<ReturnType<typeof measuredInvoke>> | undefined;
          let refuteDirty = false;
          // Уборка дерева второго прохода — на любом исходе, и при отмене или
          // исчерпанном бюджете (ревью 3).
          try {
            refute = await git(path, 'worktree', 'add', '--detach', refuteCwd, head)
              .then(() =>
                measuredInvoke(
                  engine,
                  adapter,
                  {
                    callId: randomUUID(),
                    task: 'review-refute',
                    binding: choice.reviewer,
                    cwd: refuteCwd,
                    prompt: prompt + '\n\n' + refutePromptText(blocking, choice2.mode),
                    outputSchema: refuteOutputSchema,
                    session: { kind: 'fresh' },
                    sandbox: {
                      mode: policy.isolation.mode,
                      writable: [],
                      denied: hidden,
                      ...(placement.root ? { checkouts: [placement.root] } : {}),
                      readable: [refuteCwd, ...repos.map((r) => join(r, '.git'))],
                      network: { domains: policy.isolation.domains },
                    },
                    timeoutMs: policy.runTimeoutMs,
                    env: Object.fromEntries(
                      Object.entries(execution.env).filter(
                        (e): e is [string, string] => e[1] !== undefined,
                      ),
                    ),
                    artifactDir: join(dir, 'refute'),
                    secrets: [...(execution.redact.secrets ?? [])],
                  },
                  signal,
                  {
                    repositoryId: repo.id,
                    subjectId: subject,
                    subjectKind: 'other',
                    stage: 'code-review-refute',
                  },
                ),
              )
              .then((out) => {
                passEnded(out.status);
                return out;
              })
              .catch((error: unknown) => {
                if (signal.aborted) throw cancelled(signal);
                if (error instanceof TaskFailure && error.kind === 'budget')
                  throw new HarnessError('BUDGET_EXHAUSTED', error.message);
                // Второй вызов не выполнен — набор проходов неполный.
                cutShort = true;
                return undefined;
              });
            // Дерево второго прохода проверяется до уборки (ревью 2) — с index
            // controller, так что флаги index дерева изменений не прячут; то же
            // правило, что у ревью попытки: без игнорируемых файлов (ревью 3).
            refuteDirty =
              !!refute &&
              (!!(await git(refuteCwd, 'status', '--porcelain', '--untracked-files=all').catch(
                () => 'unknown',
              )) ||
                (await git(refuteCwd, 'rev-parse', 'HEAD').catch(() => '')) !== head);
          } finally {
            await git(path, 'worktree', 'remove', '--force', refuteCwd).catch(() => undefined);
            // Дерево создано выше этим вызовом.
            await rm(refuteCwd, { recursive: true, force: true }).catch(() => undefined);
          }
          const parsed2 =
            refute?.status === 'ok' && !refuteDirty
              ? refuteResultSchema.safeParse(refute.output)
              : undefined;
          if (!parsed2?.success)
            passes = {
              ...record0,
              status: 'failed',
              reason: refuteDirty
                ? 'reviewer изменил своё дерево'
                : refute
                  ? refute.status !== 'ok'
                    ? 'второй вызов: ' + refute.status
                    : 'ответ второго прохода вне схемы'
                  : 'второй вызов не выполнен',
            };
          else {
            const reopened = first.data.previous.some(
              (t) =>
                t.status === 'open' &&
                lastFindings.find((f) => f.id === t.id)?.severity === 'blocking',
            );
            // Ревью выпуска не строгое (ревью alpha.83 S3): статическая
            // пропущенная находка против одобрения — заметка. Поток pair
            // (alpha.84) — строгое всегда, как у ревью сдачи: другого ревью
            // у работ pair нет.
            const merged = mergePasses(
              { approved: first.data.approved, findings: first.data.findings, reopened },
              parsed2.data,
              choice2.mode,
              release?.pair?.strict ? { strict: true } : {},
            );
            response = {
              ...response,
              output: {
                ...first.data,
                approved: merged.approved,
                findings: merged.findings,
                // Отказ после одобрения (alpha.83) — своя причина, не сводка одобрения.
                ...(first.data.approved && !merged.approved
                  ? { summary: rejectSummary(merged.findings) }
                  : {}),
              },
            };
            passes = {
              ...record0,
              status: 'ran',
              confirmed: merged.confirmed,
              refuted: merged.refuted.map((r) => ({
                message: execution.redact(r.message).slice(0, 4000),
                basis: execution.redact(r.basis).slice(0, 4000),
              })),
              missed: merged.missed,
              ...(merged.advisory ? { advisory: merged.advisory } : {}),
              overturned: !first.data.approved && merged.approved,
            };
          }
        }
      }
    }
  } finally {
    for (const t of trees_)
      await git(path, 'worktree', 'remove', '--force', t).catch(() => undefined);
    for (const t of [cwd, cwd + '-second'])
      await rm(t, { recursive: true, force: true }).catch(() => undefined);
    if (trees !== dir) await rmdir(trees).catch(() => undefined);
  }
  // Проходы закончены: итог — до проверки отмены, её мог вызвать отказ
  // прогона gates уже после проходов. Хранится только полный набор: каждый
  // проход закончился итогом `ok` (`cutShort`), второй проход не `failed`,
  // оба независимых первых прохода дали ответ.
  if (
    passKey &&
    !stored &&
    !cutShort &&
    response.status === 'ok' &&
    !mutated &&
    passes?.status !== 'failed' &&
    (!independent || independent.used === independent.count)
  )
    await storePasses(stateDir, passKey, {
      id,
      response,
      passes,
      independent,
      ...(release?.subject ? { loop: release.subject } : {}),
      head,
      repositoryPath: path,
    });
  if (signal.aborted) throw cancelled(signal);
  if (response.status !== 'ok')
    throw new HarnessError(
      'RUNTIME_UNAVAILABLE',
      `Обзор кода: ${response.status}${response.diagnostics.reason ? ': ' + response.diagnostics.reason : ''}`,
    );
  const reviewMs = Date.now() - reviewStarted;
  // Полный прогон gates, шедший параллельно с проходами (alpha.84, A4).
  const gatesRun = release?.gates ? await release.gates : undefined;
  const cleanRun = cleanStarted ? await cleanStarted : undefined;
  // Полный прогон gates на head прошёл (alpha.86): этот, или
  // годный записанный — без него review-release прогона не начинает
  // (`fullGatesProblem`), будь то `harness gates --sha` или прежняя попытка.
  const fullGatesPassed = gatesRun ? gatesRun.run.passed : !!release;
  // Находка защищённой конфигурации (alpha.86): прошли
  // gates — заметка (подтвердить необязательность), иначе — блокирующая.
  const protectedSetting = <T extends { message: string }>(x: T) =>
    ({
      ...x,
      message: withGatesPassed(x.message, fullGatesPassed),
      severity: fullGatesPassed ? ('note' as const) : ('blocking' as const),
    }) as T & { severity: 'note' | 'blocking' };
  // Находки controller этого раунда: явный ID (провал gate — по gate, пропуск
  // настройки — по переменной и месту), не по тексту: тот же провал с другим
  // выводом — та же находка.
  const controllerNow = new Map<string, ControllerNow>([
    ...(gatesRun?.findings ?? []).map(
      (g) =>
        [
          gateFindingId(subject, g.gate),
          {
            message: g.message,
            rule: GATE_RULE_PREFIX + g.gate,
            path: 'gate:' + g.gate,
            severity: 'blocking',
            ...(g.heldBack?.length ? { heldBack: g.heldBack } : {}),
            ...(g.redAtBase ? { redAtBase: g.redAtBase } : {}),
          },
        ] as const,
    ),
    ...(cleanRun?.findings ?? []).map(
      (g) =>
        [
          cleanFindingId(subject, g.gate),
          {
            message: g.message,
            rule: CLEAN_ENV_RULE_PREFIX + g.gate,
            path: 'clean-env:' + g.gate,
            severity: g.severity,
            ...(g.heldBack?.length ? { heldBack: g.heldBack } : {}),
          },
        ] as const,
    ),
    // Защищённая конфигурация без настройки (alpha.86): прошли полные
    // gates — заметка, не блокирующая.
    ...[...settings].map(
      ([k, v]) =>
        [
          k,
          v.message.startsWith(PROTECTED_SETTING_TEXT)
            ? protectedSetting(v)
            : { ...v, severity: 'blocking' as const },
        ] as const,
    ),
  ]);
  const parsed = reviewResultSchema.safeParse(response.output);
  const issue = parsed.error?.issues[0];
  const issues = [
    ...(parsed.success
      ? reviewIssues(parsed.data, open)
      : [
          execution
            .redact(`Ответ ревью вне схемы: ${issuePath(issue?.path ?? [])}: ${issue?.message}`)
            .slice(0, 500),
        ]),
    ...(mutated ? [mutated] : []),
  ];
  // Как ревью плана (docs/review-protocol.md, §8): ответ применяется только
  // целиком валидным; иначе раунд неодобрен, прежние находки не меняются.
  const applied = parsed.success && !issues.length ? parsed.data : undefined;
  const transitions = new Map((applied?.previous ?? []).map((t) => [t.id, t]));
  // Страховка «только дефекты выпуска» (alpha.85, R1): блокирующая находка
  // reviewer о файле вне diff выпуска без связи с выпуском — заметка вне
  // выпуска. ID — по исходному тексту: та же находка в следующем раунде —
  // та же запись.
  const outside = new Set<string>();
  // Пути, которые были до выпуска (на merge-base), кроме файлов топологии:
  // их проверку договор выпуска требует, даже если выпуск их не менял.
  const topologyFiles = new Set(policy.release?.topology ?? []);
  const preexisting = new Set<string>();
  // Путь в стиле diff (`a/…`, `b/…`): `a/` и `b/` снимаются, только если
  // такого пути в дереве нет, а без префикса — есть (N7).
  const inTree = (p: string) =>
    Promise.all(
      [head, mergeBase].map((rev) =>
        rawGit(path, ['cat-file', '-e', `${rev}:${p}`]).then(
          () => true,
          () => false,
        ),
      ),
    ).then((r) => r.some(Boolean));
  const diffStyle = new Set<string>();
  if (release)
    for (const p of new Set(
      (applied?.findings ?? []).flatMap((f) => findingPaths(f.path, () => false)),
    ))
      if (/^[ab]\//.test(p) && !(await inTree(p)) && (await inTree(p.slice(2)))) diffStyle.add(p);
  const backstop = {
    stripDiffPrefix: (p: string) => diffStyle.has(p),
    added: release ? addedTokens(diff) : new Set<string>(),
  };
  if (release)
    for (const p of new Set(
      (applied?.findings ?? [])
        .filter((f) => outsideReleaseFinding(f, names, undefined, backstop))
        .flatMap((f) => findingPaths(f.path, backstop.stripDiffPrefix)),
    ))
      if (
        !topologyFiles.has(p) &&
        !p.startsWith('/') &&
        (await rawGit(path, ['cat-file', '-e', `${mergeBase}:${p}`]).then(
          () => true,
          () => false,
        ))
      )
        preexisting.add(p);
  const reportedRaw = (applied?.findings ?? []).map((f) => {
    const id = findingId(subject, f);
    if (!release || !outsideReleaseFinding(f, names, (p) => preexisting.has(p), backstop))
      return { ...f, id };
    outside.add(id);
    return {
      ...f,
      id,
      severity: 'note' as const,
      message: `${OUTSIDE_RELEASE_NOTE}: ${f.message}`,
    };
  });
  // Устойчивые ID заметок (alpha.85, R5): заметка, выданная снова другими
  // словами в том же месте (`sameDefect`, как у блокирующих), получает ID
  // прежней заметки — не новая и не закрыта.
  const reissued = new Set<string>();
  const reported = reportedRaw.map((f) => {
    if (f.severity === 'blocking' || lastFindings.some((p) => p.id === f.id)) return f;
    const prev = lastFindings.find(
      (p) =>
        p.severity !== 'blocking' &&
        !reissued.has(p.id) &&
        !reportedRaw.some((r) => r.id === p.id) &&
        !controllerFinding(subject, p) &&
        // Заметка — та же, только при том же правиле или двух общих
        // содержательных словах (N6): соседняя другая заметка не поглощается.
        sameNote(f, p) &&
        sameDefect(
          subject,
          { ...f, line: f.line ?? null },
          {
            severity: p.severity,
            message: p.message,
            path: p.path ?? null,
            line: p.line ?? null,
            rule: p.rule ?? null,
            consequence: null,
            evidence: null,
            reproduction: null,
          },
        ),
    );
    if (!prev) return f;
    reissued.add(prev.id);
    if (outside.delete(f.id)) outside.add(prev.id);
    return { ...f, id: prev.id };
  });
  const clipped = (x: ControllerNow) => ({
    severity: x.severity,
    message: execution.redact(x.message).slice(0, 12000),
    rule: execution.redact(x.rule).slice(0, 200),
    path: execution.redact(x.path).slice(0, 500),
    ...(x.heldBack?.length ? { heldBack: x.heldBack.slice(0, 50) } : {}),
    ...(x.redAtBase
      ? { redAtBase: true as const, baseLog: execution.redact(x.redAtBase.log).slice(0, 1000) }
      : {}),
  });
  const listed: CodeReviewRecord['findings'] = [
    ...lastFindings.map((f) => {
      // Находки controller (alpha.84) — по его же проверке этого раунда, при
      // любом ответе reviewer: снова найдена — открыта с новым текстом; провал
      // gate без находки — gate прошёл; пропуск настройки — по пересверке.
      if (release && controllerFinding(subject, f)) {
        const now = controllerNow.get(f.id);
        if (now) {
          // Удержанные gates — этого раунда (прежний список не тянется).
          const rest = { ...f };
          delete rest.heldBack;
          // Пометка базы — тоже этого раунда (alpha.87, A2).
          delete rest.redAtBase;
          delete rest.baseLog;
          return { ...rest, ...clipped(now), status: 'open' as const, changedIn: round };
        }
        if (f.status !== 'open') return f;
        // Gate удержан провалом предпосылки (alpha.85): исхода нет — прежняя
        // находка остаётся как была, не закрыта и не новая.
        if (
          f.rule!.startsWith(GATE_RULE_PREFIX) &&
          gatesRun?.heldBack?.includes(f.rule!.slice(GATE_RULE_PREFIX.length))
        )
          return f;
        // Проход в чистом окружении (alpha.85): закрыта, если gate в нём
        // прошёл или больше не входит в набор прохода (набор политики
        // изменился, запасного сценария нет); отказ прохода — держится.
        if (f.rule!.startsWith(CLEAN_ENV_RULE_PREFIX)) {
          const gate = f.rule!.slice(CLEAN_ENV_RULE_PREFIX.length);
          if (!cleanRun?.set) return f;
          if (!cleanRun.set.includes(gate))
            return {
              ...f,
              status: 'closed' as const,
              changedIn: round,
              basis: `controller: gate ${gate} is no longer checked in the clean-environment pass`,
            };
          return cleanRun.cleanEnv?.passedGates.includes(gate)
            ? {
                ...f,
                status: 'closed' as const,
                changedIn: round,
                basis: `controller: gate passed in a clean environment on ${head.slice(0, 12)}`,
              }
            : f;
        }
        const basis = f.rule!.startsWith(GATE_RULE_PREFIX)
          ? `controller: gate passed in the full gates run on ${head.slice(0, 12)}`
          : settingsClosed.get(f.id);
        if (basis) return { ...f, status: 'closed' as const, changedIn: round, basis };
        // Находка защищённой конфигурации держится; её вес — по полному
        // прогону gates этого head: прошёл — заметка, нет — блокирующая.
        if (f.message.startsWith(PROTECTED_SETTING_TEXT)) {
          const now = protectedSetting(f);
          return now.severity === f.severity && now.message === f.message
            ? f
            : { ...now, changedIn: round };
        }
        return f;
      }
      const t = transitions.get(f.id);
      // Заметка, выданная снова (R5), открыта, что бы ни сказал переход.
      if (f.status === 'open' && reissued.has(f.id)) return f;
      if (f.status === 'open' && t)
        return {
          ...f,
          status: t.status,
          changedIn: round,
          basis: execution.redact(t.basis).slice(0, 4000),
        };
      if (f.status !== 'open' && reported.some((r) => r.id === f.id))
        return {
          ...f,
          ...(outside.has(f.id) ? { severity: 'note' as const } : {}),
          status: 'open' as const,
          changedIn: round,
          basis: 'найдена снова',
        };
      return f;
    }),
    ...reported
      .filter((f) => !lastFindings.some((p) => p.id === f.id))
      .map((f) => ({
        id: f.id,
        severity: f.severity,
        message: execution.redact(f.message).slice(0, 12000),
        ...(f.rule ? { rule: execution.redact(f.rule).slice(0, 200) } : {}),
        path: f.path ? execution.redact(f.path).slice(0, 500) : null,
        line: f.line ?? null,
        status: 'open' as const,
        openedIn: round,
        changedIn: round,
      })),
    ...[...controllerNow]
      .filter(([cid]) => !lastFindings.some((p) => p.id === cid))
      .map(([cid, x]) => ({
        id: cid,
        ...clipped(x),
        line: null,
        status: 'open' as const,
        openedIn: round,
        changedIn: round,
      })),
  ];
  // Одна причина — одна находка (alpha.86): только поток agent
  // (договор из файлов); pair и lead — как в alpha.85.
  const findings = contract?.inputs?.length
    ? await withRootCauses(path, mergeBase, head, names, diff, listed, lastFindings)
    : listed;
  /** Повторы шагов setup/ready — в запись раунда, в её пределах и с маской. */
  const retriesRecord = (list: readonly SetupRetry[]) =>
    list.slice(0, 20).map((r) => ({
      stage: r.stage.slice(0, 40),
      step: r.step.slice(0, 200),
      mode: r.mode,
      ...(r.services ? { services: r.services.slice(0, 50) } : {}),
      ok: r.ok,
      first: execution.redact(r.first).slice(0, 1000),
    }));
  const record: CodeReviewRecord = codeReviewRecordSchema.parse({
    id,
    kind: release ? 'release' : 'code',
    acceptance: false,
    subject,
    repositoryId: repo.id,
    role,
    // Свободный текст — маска до обрезки: обрезка до маски (`redactDeep` ниже)
    // оставляла бы префикс секрета.
    refs: {
      base: redactThenClip(input.base, 500, execution.redact),
      head: redactThenClip(input.head, 500, execution.redact),
    },
    base,
    head,
    mergeBase,
    files: names.slice(0, 500).map((n) => redactThenClip(n, 1000, execution.redact)),
    filesTotal: names.length,
    commits,
    diffDigest: digestOf(diff),
    ...(contextDigest ? { contextDigest } : {}),
    ...(contract?.inputs?.length ? { inputs: contract.inputs } : {}),
    round,
    at: new Date().toISOString(),
    // Одобрение — и по итоговым находкам: повторно открытая блокирующая
    // находка (тот же текст, сообщённый заметкой) раунд не одобряет.
    // Отказ reviewer только из-за находок вне выпуска (alpha.85) — не отказ:
    // решают итоговые открытые блокирующие находки.
    approved:
      parsed.success &&
      (parsed.data.approved ||
        (outside.size > 0 && !reported.some((f) => f.severity === 'blocking'))) &&
      !issues.length &&
      !findings.some((f) => f.status === 'open' && f.severity === 'blocking'),
    summary: redactThenClip(
      (parsed.success ? parsed.data.summary : 'Ответ ревью вне схемы') +
        (issues.length ? ' / ' + issues.join('; ') : '') +
        (controllerNow.size
          ? ` / controller: ${[...controllerNow.values()].map((x) => x.rule).join(', ')}`
          : '') +
        (outside.size
          ? ` / controller: ${outside.size} blocking finding${outside.size === 1 ? '' : 's'} about files outside the release diff recorded as notes (${OUTSIDE_RELEASE_NOTE})`
          : ''),
      12000,
      execution.redact,
    ),
    authorRuntime: author,
    reviewerRuntime: choice.reviewer.runtime,
    ...(response.model ? { reviewerModel: response.model } : {}),
    sameVendor: choice.sameVendor,
    reviewerBinding,
    ...(gatesRun?.evidence ? { gates: gatesRun.evidence } : gates ? { gates } : {}),
    ...(gatesRun
      ? {
          gatesRun: {
            id: gatesRun.run.id,
            passed: gatesRun.run.passed,
            durationMs: gatesRun.run.durationMs,
            reviewMs,
            wallMs: Date.now() - Math.min(gatesRun.startedAt, reviewStarted),
            ...(gatesRun.setupRetries?.length
              ? { setupRetries: retriesRecord(gatesRun.setupRetries) }
              : {}),
            ...(gatesRun.envNames?.length
              ? { envNames: gatesRun.envNames.map((n) => n.slice(0, 200)).slice(0, 80) }
              : {}),
            ...(gatesRun.findings.some((g) => g.redAtBase)
              ? {
                  redAtBase: gatesRun.findings
                    .flatMap((g) =>
                      g.redAtBase
                        ? [
                            {
                              gate: g.gate.slice(0, 200),
                              run: g.redAtBase.run.slice(0, 200),
                              log: execution.redact(g.redAtBase.log).slice(0, 1000),
                            },
                          ]
                        : [],
                    )
                    .slice(0, 50),
                }
              : {}),
          },
        }
      : {}),
    ...(cleanRun?.cleanEnv || cleanRun?.unknown.length
      ? {
          cleanEnv: {
            gates: (cleanRun.cleanEnv?.gates ?? []).slice(0, 50),
            passed: cleanRun.cleanEnv?.passed ?? true,
            durationMs: cleanRun.cleanEnv?.durationMs ?? 0,
            ...(cleanRun.cleanEnv?.waitMs !== undefined
              ? { waitMs: cleanRun.cleanEnv.waitMs }
              : {}),
            ...(cleanRun.cleanEnv?.error
              ? { error: execution.redact(cleanRun.cleanEnv.error).slice(0, 2000) }
              : {}),
            ...(cleanRun.cleanEnv?.preexisting?.length
              ? { preexisting: cleanRun.cleanEnv.preexisting.slice(0, 50) }
              : {}),
            ...(cleanRun.cleanEnv?.environment?.length
              ? { environment: cleanRun.cleanEnv.environment.slice(0, 50) }
              : {}),
            ...(cleanRun.unknown.length ? { unknown: cleanRun.unknown.slice(0, 50) } : {}),
            ...(cleanRun.cleanEnv?.setupRetries?.length
              ? { setupRetries: retriesRecord(cleanRun.cleanEnv.setupRetries) }
              : {}),
          },
        }
      : {}),
    ...(passes ? { passes } : {}),
    ...(independent ? { independent } : {}),
    ...(stored ? { passesFrom: stored.id } : {}),
    ...(delta ? { delta: { from: delta.from, files: delta.files, digest: delta.digest } } : {}),
    ...(outside.size
      ? { outsideRelease: { count: outside.size, ids: [...outside].slice(0, 200) } }
      : {}),
    findings,
    artifact: join(dir, 'review.json'),
  });
  const artifact = redactDeep(
    { response: parsed.success ? parsed.data : null, issues, inspection: null },
    execution.redact,
  );
  await writeFile(
    record.artifact,
    JSON.stringify(
      {
        ...artifact,
        inspection: response.inspection
          ? redactInspection(response.inspection, execution.redact)
          : null,
      },
      null,
      2,
    ),
  );
  // Сохраняемое представление — после маскировки, проверенное схемой: поля
  // уже замаскированы до обрезки, повторная маскировка их не удлиняет.
  const saved = codeReviewRecordSchema.parse(redactDeep(record, execution.redact));
  engine.host.store.transact('findings.recorded', (tx) => {
    // Нумерация раундов предмета — подряд: параллельный обзор того же предмета
    // не записывает второй раунд с тем же номером.
    const taken = tx
      .locals('code-reviews', WORKSPACE_OWNER)
      .some((r) => r.value.subject === subject && r.value.round === round);
    if (taken)
      throw new HarnessError(
        'REVISION_CONFLICT',
        `Раунд ${round} обзора уже записан параллельным вызовом`,
      );
    tx.putLocal('code-reviews', WORKSPACE_OWNER, saved.id, saved);
  });
  // Раунд записан: итог проходов этого запроса больше не нужен.
  if (passKey)
    await rm(storedPassesFile(stateDir, passKey), { force: true }).catch(() => undefined);
  return saved;
}

/** Файл итога проходов ревью выпуска по ключу запроса (alpha.86, A3). */
const storedPassesFile = (stateDir: string, key: string) =>
  join(stateDir, 'review-release', 'passes', `${key}.json`);

interface StoredPasses {
  /** Вызов ревью, исполнивший проходы. */
  id: string;
  /** Предмет вызова (ID цикла agent), head и репозиторий — для уборки. */
  loop?: string;
  head?: string;
  repositoryPath?: string;
  response: Awaited<ReturnType<typeof measuredInvoke>>;
  passes?: ReviewPassesRecord | undefined;
  independent?: CodeReviewRecord['independent'];
}

async function storePasses(stateDir: string, key: string, value: StoredPasses) {
  const file = storedPassesFile(stateDir, key);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, at: new Date().toISOString(), ...value }), {
    mode: 0o600,
  }).catch(() => undefined);
}

/** Итог проходов старше этого срока убирается при старте `agent drive`. */
export const STORED_PASSES_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Уборка итогов проходов ревью выпуска (`<state>/review-release/passes`) при
 * старте `agent drive`: файл старше `STORED_PASSES_MAX_MS`, файл цикла,
 * которого больше нет (`loopExists`), и файл, чьего head нет в его
 * репозитории (ветку переписали, репозиторий убрали), — снимаются. Повтор
 * такого запроса не придёт; без уборки файлы копились бы. Возвращает число
 * снятых файлов.
 */
export async function pruneStoredPasses(
  stateDir: string,
  options: { loopExists: (id: string) => boolean; now?: number },
): Promise<number> {
  const dir = join(stateDir, 'review-release', 'passes');
  const now = options.now ?? Date.now();
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const file = join(dir, name);
    const stale = await (async () => {
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) return false;
      if (now - info.mtimeMs > STORED_PASSES_MAX_MS) return true;
      const value = await readFile(file, 'utf8')
        .then((t) => JSON.parse(t) as Partial<StoredPasses> | null)
        .catch(() => null);
      if (!value) return false;
      if (typeof value.loop === 'string' && !options.loopExists(value.loop)) return true;
      if (typeof value.head === 'string' && typeof value.repositoryPath === 'string')
        return !(await git(value.repositoryPath, 'cat-file', '-e', `${value.head}^{commit}`).then(
          () => true,
          () => false,
        ));
      return false;
    })();
    if (!stale) continue;
    // Ровно этот файл итога в каталоге итогов.
    await rm(file, { force: true }).then(
      () => removed++,
      () => undefined,
    );
  }
  return removed;
}

/**
 * Итог проходов того же запроса; нет — `undefined` (проходы исполняются).
 * Файл проверяется по схемам записи раунда: не читается или
 * не проходит проверку — убирается и не берётся, иначе каждый повтор того
 * же head падал бы на нём при записи раунда.
 */
async function readStoredPasses(stateDir: string, key: string): Promise<StoredPasses | undefined> {
  const file = storedPassesFile(stateDir, key);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  const value = (() => {
    try {
      return JSON.parse(text) as (StoredPasses & { version?: unknown }) | null;
    } catch {
      return null;
    }
  })();
  const valid =
    !!value &&
    value.version === 1 &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.response?.status === 'ok' &&
    !!value.response.diagnostics &&
    reviewResultSchema.safeParse(value.response.output).success &&
    (value.passes === undefined || reviewPassesRecordSchema.safeParse(value.passes).success) &&
    (value.independent === undefined ||
      codeReviewRecordSchema.shape.independent.safeParse(value.independent).success);
  if (!valid) {
    // Ровно этот файл ключа.
    await rm(file, { force: true }).catch(() => undefined);
    return undefined;
  }
  return value;
}

/** Предел раздела «изменения с прошлого раунда» в запросе ревью выпуска. */
export const RELEASE_DELTA_LIMIT = 256 * 1024;

/** Изменения с head прошлого раунда ревью выпуска до нынешнего head. */
export interface ReleaseDelta {
  from: string;
  files: number;
  names: string[];
  digest: string;
  diff: string;
}

/**
 * Изменения `from..head` (alpha.82): только когда прошлый head — предок
 * нынешнего и между ними есть изменения; иначе (история переписана, тот же
 * head, diff больше предела) — undefined, раздела нет.
 */
export async function releaseDelta(
  path: string,
  from: string,
  head: string,
): Promise<ReleaseDelta | undefined> {
  if (from === head) return undefined;
  const ancestor = await rawGit(path, ['merge-base', '--is-ancestor', from, head]).then(
    () => true,
    () => false,
  );
  if (!ancestor) return undefined;
  try {
    const names = (await rawGit(path, ['diff', '--name-only', '-z', '--no-renames', from, head]))
      .toString('utf8')
      .split('\0')
      .filter((n) => n.length > 0);
    if (!names.length) return undefined;
    const diff = (
      await rawGit(path, ['diff', '--no-ext-diff', '--no-textconv', from, head], {
        maxBuffer: REVIEW_CODE_DIFF_LIMIT,
      })
    ).toString('utf8');
    return { from, files: names.length, names, digest: digestOf(diff), diff };
  } catch {
    return undefined;
  }
}

/**
 * Как ревью выпуска закрывает прежние находки (alpha.82, P16a-3): в пилоте
 * находку о устаревшем README закрыли по её строке, а та же ошибка осталась
 * в соседних строках файла.
 */
export const RELEASE_PREVIOUS_TEXT =
  ' (a release finding is closed only when the defect it describes is gone everywhere in the release it applies — every changed file, section and place of the same kind — not only at the cited path and line; check the whole class within the release, and keep it open otherwise)';

/** Раздел запроса раунда 2+: изменения с прошлого раунда и проверка «новое — везде». */
export function releaseDeltaText(delta: ReleaseDelta, previousRound: number): string {
  const diff =
    delta.diff.length > RELEASE_DELTA_LIMIT
      ? delta.diff.slice(0, RELEASE_DELTA_LIMIT) +
        `\n[обрезано: ${delta.diff.length - RELEASE_DELTA_LIMIT} символов; полный diff выпуска — ниже]`
      : delta.diff;
  return [
    `CHANGES SINCE THE PREVIOUS RELEASE REVIEW ROUND (round ${previousRound} reviewed ${delta.from}; ${delta.files} files changed since, usually the fixes of its findings). Fixes often introduce new defects: review this delta first and with extra care, then the whole release as usual.`,
    'New-setting check: for every setting, environment variable, config key, route, command, file path or public name that this delta adds, renames or removes and that product code reads, find every place that must know it and check it is updated there too: environment examples (.env.example and its sections), setup, run and deploy docs and READMEs, config schemas and environment checks, worktree or environment generators and scripts, deploy topology (compose files, gateway or proxy routes, production env files), and tests. Each place left out is a blocking finding caused by this release; name the file and the changed file that adds the setting.',
    'Fixed-class check: for every defect this delta fixes, find the same class of defect elsewhere in the release diff (other changed files, routes, settings, tables and places of the same kind that this release adds or changes), not only at the fixed line. Each remaining instance in the release is a blocking finding; name the file and line. The same class in code the release did not touch is a note that starts with "existing, outside the release", not a blocking finding.',
    'Files changed since the previous round: ' + JSON.stringify(delta.names.slice(0, 200)),
    'Diff since the previous round:\n' + diff,
  ].join('\n\n');
}

/**
 * Классы дефектов, которые ловило ревью сдачи работы (alpha.84): без него
 * (поток pair, исправления выпуска) их ищет каждый проход ревью выпуска.
 */
export const RELEASE_DEFECT_CLASSES_TEXT =
  'Defect classes to search in every release round, in all the code this release adds or changes (the diff base..head): tests weakened so that they pass without proving the behaviour — skipped, made conditional, or silently passing when the environment, a service or a setting is missing (a missing test environment must fail the run, not skip it); environment or config lookups that fall back to standard ports, default hosts or default services instead of failing when the setting is missing (the safe default defined below is not this class); untrusted input accepted without decoding or validating its content (for example an upload accepted by its container type or extension without a decodable image, a payload stored without validation). Each instance in the release diff is a blocking finding with path, line and evidence; the same class in code the release did not touch is a note that starts with "existing, outside the release".' +
  ' ' +
  SAFE_DEFAULT_TEXT;

/** Начало заметки о дефекте вне выпуска (alpha.85): в поручения исправлений не попадает. */
export const OUTSIDE_RELEASE_NOTE = 'existing, outside the release';

/**
 * Путь находки без `./`, `:строка[:колонка]` и конечного `/`; `a/`/`b/` diff
 * снимается, только если `stripDiffPrefix` признал путь путём в стиле diff
 * (без префикса он есть в дереве, с префиксом — нет).
 */
const findingPath = (path: string, stripDiffPrefix: (path: string) => boolean) => {
  const clean = path
    .trim()
    .replace(/^\.\//, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/\/+$/, '');
  return /^[ab]\//.test(clean) && stripDiffPrefix(clean) ? clean.slice(2) : clean;
};

/** Упоминание договора выпуска в правиле или тексте находки (alpha.85). */
const CONTRACT_REFERENCE =
  /\b(?:release-contract|acceptance criteri(?:on|a)|criteri(?:on|a)|brief|frame condition|regression)\b|критери|постановк|бриф|рамк|регресс/i;

/**
 * Отрицание и служебные обороты со словом договора (ревью B-S7): «not a
 * regression», «не регрессия», «в рамках», «the brief does not mention» —
 * не ссылка на договор.
 */
const CONTRACT_NEGATED =
  /\bnot (?:a |an )?regression\b|\bno regression\b|не регресс\p{L}*|в рамках|\bthe brief (?:does not|doesn't|did not) \p{L}+/giu;

/**
 * Пометка «было до выпуска» (ревью B-S7): с ней слово договора находку не
 * держит блокирующей.
 */
const PREEXISTING_MARKER =
  /\bpre-?existing\b|\bexisting before\b|\balready present (?:at|in|on) (?:the )?(?:base|merge[- ]base)\b|уже было|существовал[аио]? до|вне выпуска/iu;

/**
 * Lock-файл или сгенерированный файл (ревью R2-N4): имена пакетов и
 * сгенерированные символы — не то, что выпуск ввёл своим кодом.
 */
export const lockOrGeneratedFile = (path: string) =>
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|[^/]*\.lock|go\.sum|[^/]*\.(?:min\.(?:js|css)|map|snap|pb\.go)|[^/]*_pb2\.py|[^/]*\.generated\.[^/]+)$/i.test(
    path,
  ) || /(?:^|\/)(?:__generated__|__snapshots__|generated|dist|build)\//.test(path);

/**
 * Имена из добавленных строк diff выпуска (ревью B-S6): идентификаторы от 4
 * символов вида camelCase/snake_case/kebab-case, ключи UPPER_CASE и пути
 * `/…`. Находка, называющая такое имя, — о том, что выпуск ввёл. Строки
 * lock-файлов и сгенерированных файлов не берутся (`lockOrGeneratedFile`):
 * большое обновление зависимостей иначе заполняло бы набор именами пакетов.
 */
export function addedTokens(diff: string): Set<string> {
  const out = new Set<string>();
  let skip = false;
  let prev = '';
  for (const line of diff.split('\n')) {
    const header = prev.startsWith('--- ') && line.startsWith('+++ ');
    prev = line;
    if (line.startsWith('diff --git ')) {
      // `diff --git a/<путь> b/<путь>`: файл до его заголовка `+++`.
      const m = / b\/(.+)$/.exec(line);
      skip = !!m && lockOrGeneratedFile(m[1]!);
      continue;
    }
    if (header) {
      const path = line.slice(4).replace(/^b\//, '');
      if (path !== '/dev/null') skip = lockOrGeneratedFile(path);
      continue;
    }
    if (skip || !line.startsWith('+')) continue;
    for (const t of tokensOf(line.slice(1))) {
      out.add(t);
      if (out.size >= 20000) return out;
    }
  }
  return out;
}

/** Отличимые имена текста: см. `addedTokens`. */
function tokensOf(text: string): string[] {
  const out: string[] = [];
  const re =
    /(?<![\w/.-])\/[A-Za-z0-9_.{}:-]+(?:\/[A-Za-z0-9_.{}:-]+)*|[A-Za-z_$][\w$]*(?:-[A-Za-z0-9]+)*/g;
  for (const m of text.matchAll(re)) {
    const t = m[0].replace(/[.:]+$/, '');
    if (t.length < 4) continue;
    if (t.startsWith('/')) {
      if (/[A-Za-z]{2}/.test(t)) out.push(t);
      continue;
    }
    const camel = /[a-z0-9][A-Z]/.test(t);
    const snake = /^[A-Za-z0-9$]+(?:_[A-Za-z0-9]+)+$/.test(t);
    const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(t);
    const upper = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(t);
    if (camel || snake || kebab || upper) out.push(t);
  }
  return out;
}

/** Пути находки (через запятую или пробел) без `./`, `a/`/`b/` diff и `:строка`. */
export const findingPaths = (
  path: string | null | undefined,
  stripDiffPrefix: (path: string) => boolean = () => true,
) =>
  (path ?? '')
    .split(/[,;]\s*|\s+/)
    .map((p) => findingPath(p, stripDiffPrefix))
    .filter(Boolean);

/**
 * Страховка controller (alpha.85, R1): блокирующая находка reviewer о файле,
 * которого выпуск не менял (`changed` — файлы diff базы выпуска..head), —
 * дефект вне выпуска, если каждый её путь был до выпуска (`preexisting`:
 * файл или каталог на базе выпуска, не файл топологии) и ни её текст, ни
 * правило не называют изменённый файл выпуска (путь или отличимое имя
 * файла), не называют имя из добавленных строк diff (`added`: идентификатор,
 * маршрут, ключ) и не ссылаются на договор (критерий, постановку, рамки,
 * регрессию; отрицание и пометка «было до выпуска» — не ссылка). Находка без пути, о файле или каталоге выпуска, о файле,
 * которого нет на базе (выпуск должен его создать), — не трогается.
 */
export function outsideReleaseFinding(
  f: { severity: string; path?: string | null; message: string; rule?: string | null },
  changed: readonly string[],
  preexisting: (path: string) => boolean = () => true,
  options: { stripDiffPrefix?: (path: string) => boolean; added?: ReadonlySet<string> } = {},
): boolean {
  if (f.severity !== 'blocking' || !f.path?.trim()) return false;
  const names = changed.map((n) => n.replace(/^\.\//, ''));
  const parts = findingPaths(f.path, options.stripDiffPrefix);
  if (!parts.length || !parts.every(preexisting)) return false;
  const inRelease = (p: string) =>
    names.some((n) => n === p || p.endsWith('/' + n) || n.startsWith(p + '/'));
  if (parts.some((p) => p === '.' || inRelease(p))) return false;
  const text = `${f.rule ?? ''}\n${f.message}`;
  // Слово договора держит находку, если это не отрицание и находка сама не
  // называет дефект бывшим до выпуска (B-S7).
  if (
    CONTRACT_REFERENCE.test(text.replace(CONTRACT_NEGATED, ' ')) &&
    !PREEXISTING_MARKER.test(text)
  )
    return false;
  // Имя, которое выпуск ввёл (идентификатор, маршрут, ключ из добавленных
  // строк diff), — находка о выпуске (B-S6).
  if (options.added?.size && tokensOf(f.message).some((t) => options.added!.has(t))) return false;
  const word = (w: string) =>
    new RegExp(`(?<![\\w./-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);
  return !names.some((n) => {
    const base = n.split('/').at(-1) ?? n;
    return text.includes(n) || (base.length >= 5 && base.includes('.') && word(base));
  });
}

/**
 * Что блокирует ревью выпуска (alpha.85): дефект в diff выпуска или
 * поведение, которое выпуск ломает; тот же класс в нетронутом коде —
 * заметка «existing, outside the release». Рамки постановки (что не
 * трогать, что работает как раньше, «Готово, когда») reviewer выписывает
 * сам и проверяет их; чтение `HARNESS_*` продуктом, добавленное выпуском, —
 * блокирующая находка.
 */
export const RELEASE_SCOPE_TEXT = [
  'Release scope: block only on defects of this release. A blocking finding is (1) a defect in code that the release diff adds or changes, or (2) behaviour that the release breaks: a gate or test it turns red, or existing behaviour it changes although the RELEASE CONTRACT does not ask for that change. A defect of the same class in code that the release did not touch is a note whose message starts with "existing, outside the release"; it is never a blocking finding and nobody fixes it in this release.',
  `A blocking finding whose path is a file the release did not change must say why the release is responsible: name in its message the changed file of this release that causes or requires it (for example the new route in one file that an untouched gateway config does not serve), or the acceptance criterion, brief requirement or frame condition it fails (with that word: criterion, brief or frame condition). Otherwise the controller records it as a note "${OUTSIDE_RELEASE_NOTE}".`,
  'Frame conditions: before reading the diff, write down the frame conditions of the briefs and owner answers — the areas not to touch, the existing sections and behaviour that must keep working as before, and the done-when checks («Готово, когда», for example the project checks that must stay green). Every change of this release in a forbidden area and every change of existing behaviour that the contract does not ask for is a blocking finding that names the frame condition; a done-when check that fails at head is a blocking finding too.',
  'Harness independence: product code must not need the harness. A read of a HARNESS_* variable, or of the file HARNESS_ATTEMPT_ENV_FILE names, that this release adds to product code, its build or task configuration or its own documented check commands is a blocking finding; name the file and the variable.',
].join('\n');

/**
 * Угол второго независимого первого прохода раунда 1 ревью выпуска
 * (alpha.83): два прохода с одним запросом пропускали одни и те же дефекты.
 * Второй идёт по чек-листу договора выпуска и по известным классам дефектов.
 */
export const SECOND_FIRST_PASS_TEXT = [
  'Your angle in this independent pass: a checklist, not a read-through. Another reviewer reads the same release independently; do not repeat a general read.',
  '1. Contract checklist: before reading the diff, write down every item of the RELEASE CONTRACT above — each acceptance criterion of each order, each requirement of the briefs and each owner answer — and check each item against the code at head (where it is implemented, which path a user takes, what happens on its failure path). An item that is not met at head is a blocking finding that names the item.',
  '2. Known defect classes: search all the code this release adds or changes for each of these: web APIs available only in a secure context (for example crypto.randomUUID, navigator.clipboard, service workers) used on a page that can be served over plain HTTP (a LAN address, a local install); singleton rows and unique constraints that a second create, a concurrent request, a re-run of setup or a migration conflicts with; reachability or online checks (internet access, an external host) that block use on a LAN or offline although the brief allows it; expiry and cleanup jobs that race with a session, token or record still in use; a setting, environment variable or config key that is not updated in every place it lives that the release may change (environment examples, config schema and validation, docs, tests, and compose and deploy files where the briefs allow changing them) — a place the briefs forbid and a protected path such as the harness configuration (.harness/) are not places to update: there a new setting is a finding only if the release does not work without it (it must work without it or be optional with a safe default, as defined below), and the finding is anchored at the changed file that reads it; a defect fixed at one line but not by class — when you find one instance, look for the same class in every other changed file and place of the release (in code the release did not touch it is a note "existing, outside the release").',
  SAFE_DEFAULT_TEXT,
  'Report every instance as its own finding with path, line, rule and evidence.',
].join('\n');

/**
 * Защищённые пути политики в запросе reviewer ревью выпуска (alpha.86):
 * правило настроек и второй проход их исключают из мест обновления, но без
 * списка reviewer их не знал. Пусто — пустая строка.
 */
export function reviewerProtectedPathsText(paths: readonly string[] | undefined): string {
  const list = [...new Set(paths ?? [])].slice(0, 100);
  return list.length
    ? 'Protected paths of this repository (policy): the release never edits them, so they are not places to update for a setting; a setting such a path lacks is a finding only if the release does not work without it, anchored at the changed file that reads it:\n' +
        list.map((p) => `- ${p}`.slice(0, 500)).join('\n')
    : '';
}

/**
 * Одна причина — одна находка (alpha.86; только поток agent):
 * новые в этом раунде открытые блокирующие находки (не открытые
 * блокирующие в прежнем раунде), которые называют одну настройку,
 * введённую выпуском (`releaseSettingKeys`, и её нет в дереве merge-base),
 * получают общий `rootCause` (root-cause.ts); у прочих новых он снят.
 * Прежние открытые и закрытые находки свой `rootCause` хранят: оставшаяся
 * в группе одна находка — та же причина. Отказ git — без новых групп.
 */
export async function withRootCauses(
  repo: string,
  mergeBase: string,
  head: string,
  files: readonly string[],
  diff: string,
  findings: CodeReviewRecord['findings'],
  previous: CodeReviewRecord['findings'],
): Promise<CodeReviewRecord['findings']> {
  const before = new Set(
    previous.filter((f) => f.status === 'open' && f.severity === 'blocking').map((f) => f.id),
  );
  const fresh = findings.filter(
    (f) => f.status === 'open' && f.severity === 'blocking' && !before.has(f.id),
  );
  const freshIds = new Set(fresh.map((f) => f.id));
  const introduced = await releaseSettingKeys(repo, mergeBase, head, files)
    .then((settings) =>
      introducedIdentifiers(
        repo,
        mergeBase,
        fresh.flatMap((f) => [...findingIdentifiers(f)]).filter((k) => settings.has(k)),
        addedTokens(diff),
      ),
    )
    .catch(() => new Set<string>());
  const groups = rootCauseGroups(fresh, introduced);
  return findings.map((f) => {
    if (!freshIds.has(f.id)) return f;
    const cause = groups.get(f.id);
    if (cause) return { ...f, rootCause: cause };
    if (!f.rootCause) return f;
    const rest = { ...f };
    delete rest.rootCause;
    return rest;
  });
}

/** Слова сообщения находки для сравнения похожести (длиной от 3 символов). */
const words = (message: string) =>
  new Set(message.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);
const norm = (x: string | null | undefined) =>
  x?.trim().replace(/^\.\//, '').toLowerCase() || undefined;
/** Порог похожести сообщений (Жаккар по словам) у находок без строки. */
export const SAME_DEFECT_SIMILARITY = 0.5;
/** Близкие строки одного файла: разница не больше. */
export const SAME_DEFECT_LINES = 3;
/** Похожесть, ниже которой текст поглощённой находки дописывается к оставленной. */
const SAME_TEXT = 0.8;

/**
 * Служебные слова (en/ru), которые не говорят о дефекте: у находок в близких
 * строках общее «the» или «для» — не общий дефект (ревью alpha.84, раунд 2).
 */
const STOP_WORDS = new Set(
  (
    'the and for not but are was were has have had been can could will would should ' +
    'its this that these those with when then than from into onto over under also only ' +
    'any all does did doing done which while where what who how why there here their ' +
    'они она оно его её для что как это эта эти при или если нет без уже так там тут ' +
    'все всё был была были быть после перед когда чтобы только также ещё может'
  ).split(' '),
);
/** Содержательные слова сообщения: `words` без служебных. */
const contentWords = (message: string) =>
  new Set([...words(message)].filter((w) => !STOP_WORDS.has(w)));

/** Похожесть двух сообщений: Жаккар по словам (`content` — без служебных). */
function similarity(a: string, b: string, content = false): number {
  const x = content ? contentWords(a) : words(a);
  const y = content ? contentWords(b) : words(b);
  const common = [...x].filter((w) => y.has(w)).length;
  const union = x.size + y.size - common;
  return union > 0 ? common / union : a.trim() === b.trim() ? 1 : 0;
}

/**
 * Две заметки — одна (R5, ревью B-N6): то же правило или не меньше двух
 * общих содержательных слов (без пометки «existing, outside the release»).
 */
function sameNote(
  a: { message: string; rule?: string | null | undefined },
  b: { message: string; rule?: string | null | undefined },
): boolean {
  const rule = (r: string | null | undefined) => r?.trim().toLowerCase() || undefined;
  if (rule(a.rule) && rule(a.rule) === rule(b.rule)) return true;
  const strip = (m: string) =>
    m.startsWith(OUTSIDE_RELEASE_NOTE + ': ') ? m.slice(OUTSIDE_RELEASE_NOTE.length + 2) : m;
  const x = contentWords(strip(a.message));
  const y = contentWords(strip(b.message));
  return [...x].filter((w) => y.has(w)).length >= 2;
}

/** Порог похожести сообщений находок в близких строках (Жаккар по словам). */
export const SAME_PLACE_SIMILARITY = 0.05;
/** Порог похожести правил находок в близких строках (Жаккар по словам правила). */
export const SAME_PLACE_RULE_SIMILARITY = 0.5;

/** Похожесть правил двух находок: Жаккар по словам правила; нет правила — 0. */
function ruleSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const x = new Set(a?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const y = new Set(b?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const common = [...x].filter((w) => y.has(w)).length;
  const union = x.size + y.size - common;
  return union > 0 ? common / union : 0;
}

/**
 * Две находки в близких строках одного файла — один дефект (alpha.84): у
 * сообщений есть общие содержательные слова (не служебные), и либо похожесть не ниже
 * `SAME_PLACE_SIMILARITY` (второй проход пишет заголовок в одну фразу,
 * первый — абзац о том же), либо правила совпадают или похожи
 * (`SAME_PLACE_RULE_SIMILARITY`). Сообщения без единого общего слова — разные
 * дефекты и при одном правиле: общее правило вроде `security` называет
 * класс, а не дефект (ревью alpha.83 S2).
 */
function samePlaceDefect(a: ReviewResult['findings'][number], b: ReviewResult['findings'][number]) {
  // Общие слова — содержательные: служебные («the», «для») дефект не называют.
  const text = similarity(a.message, b.message, true);
  if (text <= 0) return false;
  return (
    text >= SAME_PLACE_SIMILARITY || ruleSimilarity(a.rule, b.rule) >= SAME_PLACE_RULE_SIMILARITY
  );
}

/**
 * Один дефект в двух первых проходах: тот же ID находки; или тот же путь,
 * строки не дальше `SAME_DEFECT_LINES` и похожий текст или правило
 * (`samePlaceDefect`); без строки у одной из находок — тот же путь, правило
 * и похожий текст (`SAME_DEFECT_SIMILARITY`). Другой путь и далёкие строки —
 * разные дефекты.
 */
export function sameDefect(
  subject: string,
  a: ReviewResult['findings'][number],
  b: ReviewResult['findings'][number],
): boolean {
  if (findingId(subject, a) === findingId(subject, b)) return true;
  const path = norm(a.path);
  if (!path || path !== norm(b.path)) return false;
  if (a.line != null && b.line != null)
    return Math.abs(a.line - b.line) <= SAME_DEFECT_LINES && samePlaceDefect(a, b);
  // Находка без строки с находкой со строкой (или обе без строки) сливается
  // только по правилу и тексту: правило «строки рядом» к ней неприменимо.
  const rule = norm(a.rule);
  return (
    rule !== undefined &&
    rule === norm(b.rule) &&
    similarity(a.message, b.message) >= SAME_DEFECT_SIMILARITY
  );
}

/**
 * Оставленная находка с текстом поглощённой, если тот заметно другой, и с
 * правилами обеих (alpha.84): исправляющий видит оба описания и оба правила.
 */
function absorb(
  kept: ReviewResult['findings'][number],
  other: ReviewResult['findings'][number],
): ReviewResult['findings'][number] {
  const rules = [kept.rule, other.rule].flatMap((r) => (r?.trim() ? [r.trim()] : []));
  const rule = rules
    .filter((r, i) => rules.findIndex((x) => norm(x) === norm(r)) === i)
    .join(' + ');
  const withRule = rule ? { ...kept, rule } : kept;
  if (
    kept.message.includes(other.message.trim()) ||
    similarity(kept.message, other.message) >= SAME_TEXT
  )
    return withRule;
  return {
    ...withRule,
    message: `${kept.message}\nAlso reported by the other pass: ${other.message}`,
  };
}

/**
 * Находки двух первых проходов (alpha.82/83): дефект, названный обоими
 * (`sameDefect`), — один раз, с более строгой оценкой: блокирующая второго
 * прохода не теряется за заметкой первого. Заметно другой текст поглощённой
 * находки дописывается к оставленной (ревью alpha.83 S2): исправляющий видит
 * оба описания. `added` — новые находки второго.
 */
export function mergeFirstPassFindings(
  subject: string,
  first: ReviewResult['findings'],
  second: ReviewResult['findings'],
): { all: ReviewResult['findings']; added: number } {
  const merged = first.map((f) => ({ ...f }));
  // Сравнение — с находкой без дописанных текстов.
  const basis = first.map((f) => ({ ...f }));
  const extra: ReviewResult['findings'] = [];
  for (const f of second) {
    const i = basis.findIndex((m) => sameDefect(subject, m, f));
    if (i < 0) extra.push(f);
    else if (f.severity === 'blocking' && basis[i]!.severity !== 'blocking') {
      merged[i] = absorb({ ...f }, merged[i]!);
      basis[i] = { ...f };
    } else merged[i] = absorb(merged[i]!, f);
  }
  return { all: [...merged, ...extra], added: extra.length };
}
