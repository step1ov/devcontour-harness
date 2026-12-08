// Ревью выпуска (0.1.0-alpha.69, P7-6): перед `release done` независимый
// reviewer проверяет принятую цель против договора выпуска — постановки и
// критериев приёмки всех работ зарегистрированных графов, ответов владельца и
// топологии развёртывания (`release.topology`: конфигурации шлюза/прокси и
// файлы окружения production). Ход обзора — общий с `review-code`
// (`reviewBranch`): reviewer по правилу ревью кода роли, diff base..head,
// раунды предмета с переходами прежних находок; запись — `code-reviews` с
// `kind: release`. Приёмки и поручений нет: находки исправляют обычные работы.

import {
  checkDocsWorks,
  RELEASE_DOCS_HINT,
  releaseDocsLine,
  releaseDocsMode,
  releaseDocsOpen,
  releaseDocsState,
} from './release-docs.ts';
import {
  HarnessError,
  type CodeReviewRecord,
  type ExecutionPolicy,
  type ExecutionView,
  type GraphState,
  type WorkState,
  WORKSPACE_OWNER,
  INPUT_SOURCE_KIND,
  digestOf,
  sha256,
  harnessModeOf,
  hostEnvironment,
  pairFlowOn,
} from '../contracts/index.ts';
import { requestsOf } from '../engine/input-requests.ts';
import { releaseBaseSha } from '../engine/runner.ts';
import { recordDocsWorks } from './lead.ts';
import { pairReleaseReviewCap } from './pair.ts';
import { failureSummaryLine } from '../verification/failure-summary.ts';
import { isAbsolute, relative, sep } from 'node:path';
import { git } from '../environment/process.ts';
import type { SetupRetry, SetupRetryOptions } from '../environment/lifecycle.ts';
import { checkGates, commitOf } from './gates-check.ts';
import {
  COMPOSE_DEFAULT_FILES,
  composeFilesOfCommand,
  composeFixedProject,
  composeSharedParts,
  harnessEnvCommand,
} from '../environment/compose-check.ts';
import { gateBasis } from '../verification/applicability.ts';
import {
  cleanEnvFallbackGates,
  cleanEnvGatesOf,
  conclusiveFailure,
  gateTimedOut,
  readCleanEnvCache,
  writeCleanEnvCache,
  type CleanGateResult,
  unknownCleanEnvGates,
  foldHeldBack,
  fullGatesProblem,
  gateLogPaths,
  gatesRunEnvNames,
  recordGatesRun,
} from './release-gates.ts';
import { baseGatesResult, redGates, sameFailuresAsBase } from './base-gates.ts';
import {
  GATE_ENVIRONMENT_TEXT,
  gatesEvidenceFor,
  rawGit,
  reviewBranch,
  reviewRepository,
  type CodeReviewContext,
  type CleanEnvOutcome,
  type CodeReviewInput,
  OUTSIDE_RELEASE_NOTE,
  type ReleaseGatesOutcome,
} from './review-code.ts';

export interface ReleaseReviewInput {
  /** Репозиторий политики; нет — единственный. */
  repositoryId?: string;
  /** Роль, правило ревью кода которой выбирает reviewer; нет — единственная роль. */
  role?: string;
  author?: CodeReviewInput['author'];
  /** База выпуска; нет — база первой попытки репозитория в состоянии. */
  base?: string;
  /** Принятая цель; нет — target ref репозитория. */
  head?: string;
  /** Отмена человеком (сигнал); пределы времени шагов review-release задаёт сам. */
  signal?: AbortSignal;
  /** Явные работы документации выпуска (`--docs-work`, alpha.72, P9-6). */
  docsWorks?: readonly string[];
  /**
   * Договор выпуска из файлов (alpha.85, `--brief`/`--owner-answers`, поток
   * agent): постановка и ответы владельца вместо работ и постановок графов
   * состояния; база — только явная (`base`).
   */
  inputs?: ReleaseInputs;
  /** Свой ключ предмета ревью (alpha.85, цикл agent): раунды цикла — свои. */
  subject?: string;
  /**
   * Предел раундов предмета вместо `maxAttempts * 2` (alpha.85, цикл agent:
   * `release.maxRounds` с продолжениями владельца); с `inputs` второй проход
   * строгий, как в pair: ревью сдачи не было.
   */
  maxRounds?: number;
}

/** Файл договора выпуска (alpha.85): путь, как назван, и текст. */
export interface ReleaseInputFile {
  path: string;
  text: string;
}
/** Договор выпуска из файлов: постановка и, если есть, ответы владельца. */
export interface ReleaseInputs {
  brief: ReleaseInputFile;
  answers?: ReleaseInputFile;
}

/**
 * Предел полного прогона gates в review-release (ревью final M3): свой, не
 * общий с reviewer — сумма пределов gates репозитория (не меньше предела
 * попытки) и минута на подготовку.
 */
export const fullGatesBudgetMs = (
  policy: ExecutionPolicy,
  repo: ExecutionPolicy['repositories'][number],
) =>
  Math.max(
    policy.runTimeoutMs,
    repo.gates.reduce((sum, g) => sum + g.timeoutMs, 0),
  ) + 60_000;

const withTimeout = (signal: AbortSignal | undefined, ms: number) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/** Предел одного файла топологии в запросе. */
export const RELEASE_TOPOLOGY_FILE_LIMIT = 64 * 1024;
/** Предел договора выпуска в запросе: больший обрезается с пометкой. */
export const RELEASE_CONTRACT_LIMIT = 512 * 1024;
/** Пределы разделов договора (ревью A1 M2): постановки и документы-ответы. */
export const RELEASE_BRIEFS_LIMIT = 128 * 1024;
export const RELEASE_ANSWERS_LIMIT = 96 * 1024;

const clip = (text: string, max: number) =>
  text.length > max ? text.slice(0, max) + `\n[обрезано: ${text.length - max} символов]` : text;

/**
 * База выпуска по состоянию: база самой ранней попытки репозитория — target
 * ref до первой работы выпуска. Нет попыток — `undefined` (нужен `--base`).
 */
export function releaseBaseOf(view: ExecutionView, repositoryId: string): string | undefined {
  // Одно правило с заметкой writer о базе выпуска (alpha.82): записанная
  // база выпуска, иначе база самой ранней попытки после прежнего итога.
  return releaseBaseSha(view, repositoryId);
}

/** Путь закреплённого документа Relay по его ID (`documents/<id>.md`, как в снимке коннектора). */
const docPath = (id: string) => `documents/${id.replace(/[^A-Za-z0-9_-]/g, '_')}.md`;

/**
 * Документы-постановки источника Relay по его `references/provenance.json`:
 * обязательные документы задачи (требования) и документы, чьё имя называет
 * постановку, бриф или требования.
 */
function provenanceBriefs(source: {
  references: { path: string; content: { encoding: string; data: string } }[];
}): string[] {
  const ref = source.references.find((r) => r.path === 'references/provenance.json');
  if (!ref || ref.content.encoding !== 'utf8') return [];
  try {
    const value = JSON.parse(ref.content.data) as {
      documents?: { id?: unknown; name?: unknown; key?: unknown; required?: unknown }[];
    };
    return (value.documents ?? [])
      .filter(
        (d) =>
          typeof d.id === 'string' &&
          (d.required === true ||
            /бриф|brief|постановк|требован|requirement/i.test(
              `${String(d.name)} ${String(d.key)}`,
            )),
      )
      .map((d) => docPath(d.id as string));
  } catch {
    return [];
  }
}

/** Постановок выпуска нет (`BRIEF_MISSING`): ни `.brief.md`, ни документа-постановки в контексте. */
export const BRIEF_MISSING = 'BRIEF_MISSING';
export const briefMissingLine = (view: ExecutionView) =>
  releaseBriefsAndAnswers(view).briefs.length
    ? undefined
    : `${BRIEF_MISSING}: у выпуска нет постановки — ни .harness/work/<граф>.brief.md рядом с графом при run --graph, ни документа-постановки в закреплённом контексте; ревью выпуска сверяет только критерии работ. Закрепите бриф (документ Relay задачи или .brief.md) и повторите review-release`;

/** Раздел `## Ответ`/`## Answer` документа Relay с непустым текстом (вопрос владельцу с ответом). */
const answered = (text: string) => /^##\s+(?:ответ|answer)\s*#*\s*$\n+(?!\s*(?:##|$))/im.test(text);

/**
 * Постановки графов выпуска (`release-brief`, alpha.71 A1) и документы-ответы
 * владельца из закреплённых контекстов графов и попыток: источники
 * `input-answer` целиком и документы Relay с разделом «Ответ». Только записи
 * нынешнего выпуска — после итога прежнего (`release done`): постановки,
 * попытки и согласования графов. У документа — только последняя редакция
 * (по источнику и пути; у `input-answer` источник — запрос): решает время
 * снимка (начало попытки, согласование графа). С `repositoryId` — только
 * материалы этого репозитория (граф с его работами, попытка в нём); граф
 * без работ — общий. Порядок вывода — по источнику и пути.
 */
export function releaseBriefsAndAnswers(view: ExecutionView, repositoryId?: string) {
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  const current = (at: string) => !done || at > done;
  const graphRepos = (graphId: string) =>
    new Set(view.works(graphId).map((w) => w.order.repositoryId));
  const forRepo = (repos: Set<string>) => !repositoryId || !repos.size || repos.has(repositoryId);
  const briefs = (view.local('release-brief', WORKSPACE_OWNER, 'briefs')?.items ?? [])
    .filter((b) => (!done || b.at >= done) && forRepo(graphRepos(b.graphId)))
    .map((b) => ({ graph: b.graphId, digest: b.digest, text: b.text }));
  // Снимок → время, когда его закрепили впервые в этом выпуске: прежний
  // снимок, закреплённый позже ещё раз, новее новой редакции не становится.
  const snapshots = new Map<string, string>();
  const pinned = (digest: string, at: string) => {
    const prev = snapshots.get(digest);
    if (!prev || at < prev) snapshots.set(digest, at);
  };
  for (const g of view.graphs())
    if (g.approval?.context?.digest && current(g.approval.at) && forRepo(graphRepos(g.id)))
      pinned(g.approval.context.digest, g.approval.at);
  for (const a of view.attempts())
    if (a.contextSnapshot && current(a.startedAt) && forRepo(new Set([a.repositoryId])))
      pinned(a.contextSnapshot, a.startedAt);
  // Ссылки критериев на постановку (`criteriaSources` kind brief, alpha.70).
  const briefRefs = new Set(
    view
      .works()
      .flatMap((w) => w.order.criteriaSources ?? [])
      .filter((c) => c.kind === 'brief')
      .map((c) => docPath(c.ref)),
  );
  type Doc = { source: string; path: string; digest: string; text: string };
  // От раннего снимка к позднему: поздняя редакция документа (тот же
  // источник и путь) заменяет раннюю, даже если в ней ответа уже нет.
  const latest = new Map<string, Doc & { kind: 'answer' | 'brief' | 'other' }>();
  const ordered = [...snapshots].sort(
    (x, y) => x[1].localeCompare(y[1]) || x[0].localeCompare(y[0]),
  );
  for (const [digest] of ordered) {
    const snapshot = view.local('context-snapshots', WORKSPACE_OWNER, digest);
    for (const source of snapshot?.sources ?? []) {
      const briefPaths = new Set([...briefRefs, ...provenanceBriefs(source)]);
      for (const file of source.files) {
        if (file.content.encoding !== 'utf8') continue;
        const text = file.content.data;
        latest.set(`${source.id}\0${file.path}`, {
          source: source.id,
          path: file.path,
          digest: file.digest,
          text,
          kind:
            source.kind === INPUT_SOURCE_KIND || (/\.md$/i.test(file.path) && answered(text))
              ? 'answer'
              : // Постановка в документе Relay (alpha.71, A1): документ, на
                // который ссылаются критерии как на постановку, обязательный
                // документ задачи или документ с именем постановки/брифа.
                briefPaths.has(file.path)
                ? 'brief'
                : 'other',
        });
      }
    }
  }
  const answers = new Map<string, Doc>();
  const docs = new Map<string, Doc>();
  for (const [key, { kind, ...doc }] of latest)
    if (kind === 'answer') answers.set(key, doc);
    else if (kind === 'brief') docs.set(key, doc);
  const sorted = (m: Map<string, Doc>) =>
    [...m].sort(([a], [b]) => a.localeCompare(b)).map(([, d]) => d);
  return {
    briefs: [
      ...briefs,
      ...sorted(docs).map((d) => ({
        graph: `${d.source}/${d.path}`,
        digest: d.digest,
        text: d.text,
      })),
    ],
    answers: sorted(answers),
  };
}

/** Постановки и ответы владельца — разделы договора выпуска из состояния. */
function contractFromState(view: ExecutionView, repositoryId: string) {
  const graphs: GraphState[] = view.graphs();
  const orders = graphs.map((g) => ({
    graph: g.id,
    works: view
      .works(g.id)
      .filter((w: WorkState) => w.status !== 'cancelled')
      .map((w) => ({
        id: w.id,
        repository: w.order.repositoryId,
        status: w.status,
        title: w.order.title,
        goal: w.order.goal,
        acceptance: w.order.acceptance,
      })),
  }));
  const answers = requestsOf(view)
    .filter((r) => r.answers.length > 0)
    .map((r) => ({
      request: r.id,
      work: r.workId,
      question: r.question.question,
      options: r.question.options.map((o) => ({ id: o.id, label: o.label })),
      answers: r.answers.map((a) => ({
        text: a.text,
        option: a.optionId,
        kind: a.kind,
        actor: a.actor,
      })),
    }));
  return { orders, answers, repositoryId };
}

/**
 * `harness review-release`: ревью принятой цели против договора выпуска.
 * Отказы — как у `review-code`; нет базы и попыток в состоянии — `INVALID_INPUT`.
 */
export async function reviewRelease(
  ctx: CodeReviewContext,
  input: ReleaseReviewInput,
): Promise<CodeReviewRecord> {
  const repo = reviewRepository(ctx.policy, input.repositoryId);
  // Договор из файлов (alpha.85): база только явная — база попыток
  // состояния к постановке файла отношения не имеет.
  if (input.inputs && !input.base)
    throw new HarnessError(
      'INVALID_INPUT',
      'review-release --brief: назовите --base (база выпуска, от которой ветка постановки)',
      [{ path: ['--base'], message: 'required with --brief' }],
    );
  const base = input.base ?? ctx.engine.read((v) => releaseBaseOf(v, repo.id));
  if (!base)
    throw new HarnessError(
      'INVALID_INPUT',
      `review-release: в состоянии нет попыток ${repo.id}, базу выпуска не вывести: назовите --base`,
      [{ path: ['--base'], message: 'required' }],
    );
  const head = input.head ?? repo.targetRef;
  // Шаг документации (alpha.70): до приёмки выпуска принята работа docs
  // после корневых работ; `required` — отказ без неё.
  // Договор из файлов (alpha.85): работ нет — шага работ документации тоже;
  // документацию проверяет само ревью (раздел договора в тонком режиме).
  if (!input.inputs) {
    const docs = ctx.engine.read((v) => {
      checkDocsWorks(v, input.docsWorks, 'review-release');
      return releaseDocsState(v, ctx.policy, input.docsWorks ? { docsWorks: input.docsWorks } : {});
    });
    const docsLine = releaseDocsLine(docs);
    if (docs.mode === 'required' && releaseDocsOpen(docs) && docsLine)
      throw new HarnessError(
        'NOT_READY',
        `review-release: ${docsLine}; release.docs: required — сначала ${RELEASE_DOCS_HINT}`,
      );
    // Явно названная работа документации закрыла шаг — запись журнала ведущего.
    if (input.docsWorks?.length && docs.declared?.length)
      recordDocsWorks(ctx.engine, docs.declared, 'review-release');
  }
  // Полный прогон gates на цели выпуска (alpha.71, ревью B): нет годного —
  // review-release исполняет его сам. С alpha.84 (A4) — одновременно с
  // проходами reviewer на том же коммите, а не до них: провалившийся gate —
  // блокирующая находка этого же раунда (`controller-gate:<id>`), без
  // отдельного раунда ради красного gate.
  const path = ctx.repoPath(repo.path);
  const sha = await commitOf(path, head, repo.id);
  const problem = () =>
    ctx.engine.read((v) =>
      fullGatesProblem(v, ctx.stateDir, ctx.policy, repo, sha, ctx.engine.version),
    );
  // Прерванный прогон (отмена, предел времени) — не провал кода: он
  // останавливает и проходы, раунд не записывается.
  const stop = new AbortController();
  // Механика раунда alpha.86 (A2–A4: повтор setup, проход в чистом
  // окружении рядом с прогоном, итог проходов отказанной попытки) — только
  // у договора из файлов (поток agent); pair и lead заморожены.
  const agentFlow = !!input.inputs;
  // Окружение полного прогона поднято (setup/ready прошли) или прогон
  // закончен: раньше проход в чистом окружении свой setup не начинает,
  // иначе две сборки образов и два подъёма стека шли бы разом.
  let fullReadyResolve: () => void = () => undefined;
  const fullReady = new Promise<void>((r) => (fullReadyResolve = r));
  // База цикла agent (alpha.87, A2): gate, красный в записанном полном
  // прогоне на базе, помечается в находке; новый прогон на базе не начинается.
  const loopBase = agentFlow
    ? await commitOf(path, base, repo.id).catch(() => undefined)
    : undefined;
  const gates = problem()
    ? releaseGates(
        ctx,
        repo,
        sha,
        input.signal,
        stop,
        agentFlow,
        () => fullReadyResolve(),
        loopBase,
      )
    : undefined;
  // Обещание ждёт обзор; отказ до ожидания — не «необработанный».
  gates?.catch(() => undefined);
  void (gates ?? Promise.resolve()).finally(() => fullReadyResolve()).catch(() => undefined);
  // Проход в чистом окружении (alpha.85, R3): после полного прогона (или
  // сразу, если годный прогон уже есть), параллельно с проходами reviewer;
  // в потоке agent (alpha.86, A4) — сразу, рядом и с полным прогоном.
  // Начинает его обзор — только после сверки с прежним одобренным раундом
  // (ревью R2-S1): возвращённый прежний раунд прохода не запускает, и в
  // фоне после выхода ничего не остаётся.
  const cleanStop = new AbortController();
  let clean: Promise<CleanEnvOutcome> | undefined;
  const startClean = () =>
    (clean ??= (async () => {
      const mergeBase = await git(path, 'merge-base', base, sha).catch(() => undefined);
      return cleanPass(ctx, repo, {
        sha,
        ...(mergeBase ? { mergeBase } : {}),
        full: gates,
        fullReady,
        parallel: agentFlow,
        retry: agentFlow,
        signal: AbortSignal.any([
          ...(input.signal ? [input.signal] : []),
          stop.signal,
          cleanStop.signal,
        ]),
      });
    })().catch(
      // Сбой прохода (не провал gate): без находок и без набора — прежние
      // находки прохода держатся как были.
      (e: unknown): CleanEnvOutcome => ({
        findings: [],
        unknown: [],
        cleanEnv: {
          gates: [],
          passed: false,
          durationMs: 0,
          error: (e instanceof Error ? e.message : String(e)).slice(0, 2000),
          passedGates: [],
        },
      }),
    ));
  try {
    return await reviewBranch(
      ctx,
      {
        base,
        head,
        ...(input.role ? { role: input.role } : {}),
        ...(input.author ? { author: input.author } : {}),
        repositoryId: repo.id,
        // Свой предел reviewer, не общий с прогоном gates (ревью final M3).
        signal: AbortSignal.any([
          withTimeout(input.signal, ctx.policy.runTimeoutMs + 5000),
          stop.signal,
        ]),
      },
      {
        contract: async ({ path, head: sha }) => {
          const c = await releaseContract(ctx, repo.id, path, sha, input.inputs);
          return {
            prompt: c.prompt,
            digest: c.digest,
            ...(c.inputs ? { inputs: c.inputs } : {}),
          };
        },
        ...(gates ? { gates } : {}),
        clean: startClean,
        ...(input.subject ? { subject: input.subject } : {}),
        // Поток pair (alpha.84, решение владельца): ревью сдачи не было, меток
        // у поручений драйвера нет — второй проход ревью выпуска строгий
        // всегда. Предел раундов — не ниже release.maxRounds (с продолжениями).
        ...(pairFlowOn(ctx.policy) && !input.inputs
          ? {
              pair: {
                strict: true,
                maxRounds:
                  input.maxRounds ?? ctx.engine.read((v) => pairReleaseReviewCap(v, ctx.policy)),
              },
            }
          : // Договор из файлов (alpha.85, поток agent): ни gates, ни ревью
            // сдачи не было — второй проход строгий, как в pair.
            input.inputs
            ? {
                pair: {
                  strict: true,
                  ...(input.maxRounds !== undefined ? { maxRounds: input.maxRounds } : {}),
                },
              }
            : {}),
      },
    );
  } catch (error) {
    // Обзор не дал раунда: прогон gates доживает до конца и записывается
    // (прошедший следующий вызов не повторяет, провалившийся исполняет
    // снова); отмена человеком прервала и его. Провал только по окружению
    // (D8) — тоже отказ прогона.
    // Прогон прерван — причина отказа его (`NOT_READY` с ходом повтора).
    const failed = await gates?.then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
    );
    // Проход в чистом окружении не нужен раунду, которого не будет: он
    // прерывается, и его дерево и стек убираются до выхода (N1).
    cleanStop.abort();
    await clean?.catch(() => undefined);
    if (failed && stop.signal.aborted) throw failed;
    throw error;
  } finally {
    // Ни один путь выхода не оставляет проход в фоне (ревью R2-S1): начатый
    // и не дождавшийся обзором — прерван и дождан (дерево и стек убраны).
    cleanStop.abort();
    await clean?.catch(() => undefined);
  }
}

/**
 * Полный прогон gates ревью выпуска (alpha.84, A4): исполняется и
 * записывается в состояние, провалы — находки раунда. Прерванный прогон или
 * несогласованная запись — отказ `NOT_READY` и остановка проходов (`stop`).
 */
async function releaseGates(
  ctx: CodeReviewContext,
  repo: ExecutionPolicy['repositories'][number],
  sha: string,
  signal: AbortSignal | undefined,
  stop: AbortController,
  /** Повтор упавшего шага setup/ready (alpha.86 A2, поток agent). */
  retry = false,
  /** Окружение прогона поднято. */
  onEnvironmentReady?: () => void,
  /** База цикла agent (alpha.87, A2): SHA, чей записанный полный прогон сравнивается. */
  base?: string,
): Promise<ReleaseGatesOutcome> {
  const startedAt = Date.now();
  const refuse = (message: string) => {
    const error = new HarnessError('NOT_READY', message);
    stop.abort(error);
    return error;
  };
  let run: Awaited<ReturnType<typeof checkGates>>;
  const setupRetries: SetupRetry[] = [];
  try {
    run = await checkGates({
      policy: ctx.policy,
      baseDir: '',
      repoPath: (r) => ctx.repoPath(r.path),
      stateDir: ctx.stateDir,
      repositoryId: repo.id,
      rev: sha,
      signal: withTimeout(signal, fullGatesBudgetMs(ctx.policy, repo)),
      ...(retry ? { setupRetry: setupRetryOf(ctx, 'полный прогон gates', sha, setupRetries) } : {}),
      ...(onEnvironmentReady ? { onEnvironmentReady } : {}),
    });
  } catch (error) {
    stop.abort(error);
    throw error;
  }
  // Прерванный прогон не записывается и не провал кода (ревью final M3).
  if (run.interrupted) {
    throw refuse(
      `review-release: полный прогон gates ${repo.id} на ${sha.slice(0, 12)} прерван (${run.interrupted}) — это не провал кода: повторите review-release (или harness gates --sha ${sha})`,
    );
  }
  recordGatesRun(ctx.engine, ctx.policy, run);
  const failed = run.gates.filter(
    (g) =>
      g.status !== 'passed' &&
      !(
        g.status === 'skipped-covered' &&
        g.coveredBy &&
        run.gates.some((x) => x.gate === g.coveredBy)
      ),
  );
  // Каскад `not-run` (alpha.85): gate, не исполненный из-за провала своей
  // предпосылки, — не находка; находка — у провалившегося корня, и она
  // называет удержанные им gates.
  const { roots, held } = foldHeldBack(repo, failed);
  const rootGates = failed.filter((g) => roots.includes(g.gate));
  // Каждый провал — окружение или инструмент (alpha.84, решение D8): код
  // ни при чём, исправлять в раунде нечего — отказ `NOT_READY` с причиной
  // окружения, раунд не записывается, проходы останавливаются. Провал кода
  // рядом с провалом окружения — находки раунда, как прежде.
  if (rootGates.length && rootGates.every((g) => g.environment))
    throw refuse(
      `review-release: полный прогон gates ${repo.id} на ${sha.slice(0, 12)} не прошёл только по окружению или инструменту (${rootGates.map((g) => `${g.gate}: ${g.environment}`).join('; ')}) — это не провал кода, раунд ревью не записан: исправьте окружение или определение gate и повторите review-release`,
    );
  // Прогон прошёл, а запись состояния его не принимает (итог не записан,
  // основание другое) — не провал кода: прежний отказ до приёмки.
  const problem = ctx.engine.read((v) =>
    fullGatesProblem(v, ctx.stateDir, ctx.policy, repo, sha, ctx.engine.version),
  );
  if (problem && !failed.length)
    throw refuse(
      `review-release: ${problem}. Приёмка выпуска опирается на полный прогон всех gates на цели (без неприменимости и переноса); после исправления повторите review-release`,
    );
  const evidence = await gatesEvidenceFor(ctx.stateDir, repo.id, sha);
  // Gate, красный и на базе цикла (alpha.87, A2; решение владельца): находка
  // по-прежнему блокирует, но помечена и называет журнал прогона на базе.
  // Прогон на базе — этого репозитория, gate — с тем же определением.
  const baseRun =
    base && base !== sha ? baseGatesResult(ctx.stateDir, base, { repositoryId: repo.id }) : null;
  const redAtBase = new Map(
    redGates(baseRun, repo.gates).map((g) => [
      g.id,
      { run: baseRun!.runId, log: g.logPath ?? baseRun!.logPath, gate: g },
    ]),
  );
  // Имена переменных окружения прогона — один раз в записи раунда и в
  // сообщении исправлений, не в каждой находке (их не читает поиск одной причины).
  const envNames = gatesRunEnvNames(ctx.policy, repo, run.logs);
  const baseOf = (g: (typeof rootGates)[number]) => {
    const b = redAtBase.get(g.gate);
    if (!b) return undefined;
    // Упавшие на голове тесты — все среди упавших на базе (полные отчёты
    // JUnit обеих сторон): тот же провал.
    const same = sameFailuresAsBase({ id: g.gate, logPath: g.log, exitCode: g.exitCode }, b.gate);
    return { sha: base!, run: b.run, log: b.log, same };
  };
  return {
    ...(evidence ? { evidence } : {}),
    envNames,
    findings: rootGates.map((g) => {
      const onBase = baseOf(g);
      return {
        gate: g.gate,
        message: gateFindingText(repo, run, g, held.get(g.gate) ?? [], {
          ...gateLogPaths(g),
          ...(onBase ? { base: onBase } : {}),
        }),
        ...(held.get(g.gate)?.length ? { heldBack: held.get(g.gate)! } : {}),
        ...(onBase ? { redAtBase: { run: onBase.run, log: onBase.log } } : {}),
      };
    }),
    heldBack: [...held.values()].flat(),
    green: run.gates
      .filter((g) => g.status === 'passed' || g.status === 'skipped-covered')
      .map((g) => g.gate),
    run: { id: run.id, passed: run.passed, durationMs: run.durationMs },
    startedAt,
    ...(setupRetries.length ? { setupRetries } : {}),
  };
}

/** Пауза перед повтором упавшего шага setup/ready в gates ревью выпуска (alpha.86, A2). */
export const SETUP_RETRY_BACKOFF_MS = 15_000;

/**
 * Повтор упавшего шага lifecycle setup/ready прогона ревью выпуска (A2):
 * один повтор после паузы, сборка compose — по одной службе; исход — в
 * журнал (stderr) и в `into` (запись раунда).
 */
function setupRetryOf(
  ctx: CodeReviewContext,
  what: string,
  sha: string,
  into: SetupRetry[],
): SetupRetryOptions {
  const backoffMs = ctx.setupRetryBackoffMs ?? SETUP_RETRY_BACKOFF_MS;
  return {
    backoffMs,
    onRetry: (r) => {
      into.push(r);
      process.stderr.write(
        `harness: review-release: ${what} на ${sha.slice(0, 12)}: шаг ${r.stage}/${r.step} упал (${r.first.split('\n')[0]!.slice(0, 300)}) — повтор после паузы ${Math.round(backoffMs / 1000)} с${r.mode === 'per-service' ? `, сборка по одной службе (${(r.services ?? []).join(', ')})` : ''}: ${r.ok ? 'прошёл' : 'не прошёл'}\n`,
      );
    },
  };
}

type GatesRun = Awaited<ReturnType<typeof checkGates>>;
/** Исход gate на merge-base выпуска (ревью R2-S3): `inconclusive` — сравнения нет. */
type BaseState = 'passes' | 'fails' | 'absent' | 'inconclusive';
/** Итог чистого набора на одном SHA: исполненные сейчас и взятые из кэша gates. */
type CleanRun = { sha: string; gates: CleanGateResult[] } | { error: string };

/**
 * Проход в чистом окружении ревью выпуска (alpha.85, R3, ревью B): gates
 * чистого набора (`release.cleanEnvGates`, умолчание или запасные сценарии
 * корневого package.json) ещё раз — без переменных harness, DevContour,
 * попытки и портов и без файлов `.env`, но с окружением, объявленным
 * политикой. Идёт после полного прогона (`full`; нет — годный прогон уже
 * есть, тогда сразу), а в потоке agent (`parallel`, alpha.86 A4) — сразу,
 * рядом с ним; под своим именем проекта compose, параллельно с проходами
 * reviewer. Судится после полного прогона — только gates, зелёные в нём
 * (или запасные). Красный в чистом окружении gate (зелёный в полном
 * прогоне или запасной) — блокирующая находка, только если тот же gate
 * проходит в чистом окружении на merge-base выпуска (или его там нет);
 * красный и там — заметка «existing, outside the release»; провал по
 * окружению или инструменту — заметка окружения. Отказ прохода — без
 * находок, с причиной в записи.
 */
async function cleanPass(
  ctx: CodeReviewContext,
  repo: ExecutionPolicy['repositories'][number],
  o: {
    sha: string;
    mergeBase?: string;
    full: Promise<ReleaseGatesOutcome> | undefined;
    /** Окружение полного прогона поднято или прогон закончен. */
    fullReady?: Promise<void>;
    signal: AbortSignal;
    /**
     * Поток agent (договор из файлов, alpha.86 A4): проход рядом с полным
     * прогоном — только когда это безопасно (`parallelCleanProblem`), и его
     * setup — после setup/ready полного прогона; иначе после прогона.
     */
    parallel: boolean;
    /** Повтор упавшего шага setup/ready (alpha.86 A2, поток agent). */
    retry: boolean;
  },
): Promise<CleanEnvOutcome> {
  // Время прохода (alpha.87, A3): `durationMs` — его собственные прогоны
  // (голова и merge-base) от начала setup до конца; `waitMs` — только
  // ожидание полного прогона перед своим setup: после полного прогона —
  // ожидание его конца, рядом с ним — ожидание подъёма его окружения.
  // Подготовка прохода (git, выбор gates) не входит ни в одно.
  let ownMs = 0;
  let waitMs = 0;
  const timed = async (run: () => Promise<CleanRun>): Promise<CleanRun> => {
    const t = Date.now();
    try {
      return await run();
    } finally {
      ownMs += Date.now() - t;
    }
  };
  const waited = async <T>(p: Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await p;
    } finally {
      waitMs += Date.now() - t;
    }
  };
  const times = () => ({ durationMs: ownMs, ...(o.full ? { waitMs } : {}) });
  const unknown = unknownCleanEnvGates(ctx.policy, repo);
  if (unknown.length)
    process.stderr.write(
      `harness: release.cleanEnvGates называет gates, которых нет в репозитории ${repo.id}: ${unknown.join(', ')} — проход в чистом окружении их не исполняет\n`,
    );
  const fallback = await cleanEnvFallbackAt(ctx, repo, o.sha);
  const ids = fallback.length ? fallback.map((g) => g.id) : cleanEnvGatesOf(ctx.policy, repo);
  if (!ids.length) {
    await o.full?.catch(() => undefined);
    return { set: [], findings: [], unknown };
  }
  // Рядом с полным прогоном — только безопасно (alpha.86, решение
  // владельца): иначе после него, как в alpha.85 и как в потоках pair и lead.
  const unsafe =
    o.parallel && o.full
      ? await parallelCleanProblem(ctx, repo, o.sha).catch(
          (e: unknown) =>
            'проверка не удалась: ' + (e instanceof Error ? e.message : String(e)).slice(0, 300),
        )
      : undefined;
  if (unsafe)
    process.stderr.write(
      `harness: review-release: проход в чистом окружении на ${o.sha.slice(0, 12)} — после полного прогона gates, не рядом с ним: ${unsafe}\n`,
    );
  const parallel = o.parallel && !!o.full && !unsafe;
  // Повторы упавших шагов setup/ready прохода: в запись раунда.
  const setupRetries: SetupRetry[] = [];
  const retryInto = o.retry ? setupRetries : undefined;
  const withRetries = (r: CleanEnvOutcome): CleanEnvOutcome =>
    r.cleanEnv && setupRetries.length
      ? { ...r, cleanEnv: { ...r.cleanEnv, setupRetries: [...setupRetries] } }
      : r;
  const serialFull = parallel ? undefined : o.full && (await waited(o.full.catch(() => undefined)));
  if (!parallel && o.full && !serialFull) return { set: [], findings: [], unknown };
  // Предел прохода — от его начала: голова и merge-base, по пределу полного
  // прогона на каждый; идущий рядом полный прогон может держать ресурсы
  // аренды — ещё один предел.
  const signal = withTimeout(o.signal, fullGatesBudgetMs(ctx.policy, repo) * (parallel ? 3 : 2));
  // Поток agent (alpha.86, A4): проход на голове идёт рядом с полным
  // прогоном, а не после него — его стена не на критическом пути; его setup
  // начинается, когда окружение полного прогона поднято.
  const pending = parallel
    ? waited(o.fullReady ?? Promise.resolve())
        .then((): Promise<CleanRun> | CleanRun =>
          signal.aborted
            ? { error: 'прерван до начала' }
            : timed(() => cleanRun(ctx, repo, fallback, o.sha, ids, signal, retryInto)),
        )
        .catch((e: unknown): CleanRun => ({
          error: e instanceof Error ? e.message : String(e),
        }))
    : undefined;
  // Полный прогон отказал — раунда не будет, итог прохода не нужен (его
  // сигнал уже снят остановкой проходов).
  const full = parallel ? o.full && (await o.full.catch(() => undefined)) : serialFull;
  if (o.full && !full) {
    await pending;
    return { set: [], findings: [], unknown };
  }
  // Полный прогон этого раунда — его зелёные; годный прежний — все gates.
  // Красный в полном прогоне gate — уже находка полного прогона: его итог в
  // чистом окружении не судится, прежняя находка прохода
  // остаётся как была.
  const green = new Set(full ? full.green : repo.gates.map((g) => g.id));
  const fallbackIds = new Set(fallback.map((g) => g.id));
  const runIds = ids.filter((id) => green.has(id) || fallbackIds.has(id));
  if (!runIds.length) {
    await pending;
    return { set: ids, findings: [], unknown };
  }
  const ran = pending
    ? await pending
    : await timed(() => cleanRun(ctx, repo, fallback, o.sha, runIds, signal, retryInto));
  // Итоги gates набора, красных в полном прогоне, — не этого прохода
  // (проход рядом с прогоном исполнил весь набор).
  const head: CleanRun =
    'error' in ran || !parallel
      ? ran
      : {
          sha: ran.sha,
          gates: ran.gates.filter((g) => runIds.includes(g.gate) || !ids.includes(g.gate)),
        };
  if ('error' in head)
    return withRetries({
      set: ids,
      findings: [],
      unknown,
      cleanEnv: {
        gates: runIds,
        passed: false,
        ...times(),
        error: head.error.slice(0, 2000),
        passedGates: [],
      },
    });
  const cleanRepo = { ...repo, gates: [...repo.gates, ...fallback] };
  const failed = head.gates.filter((g) => g.status !== 'passed');
  const { roots, held } = foldHeldBack(cleanRepo, failed);
  const candidates = failed.filter(
    (g) => roots.includes(g.gate) && (green.has(g.gate) || fallbackIds.has(g.gate)),
  );
  const environment = candidates.filter((g) => g.environment);
  const code = candidates.filter((g) => !g.environment);
  // Сравнение с merge-base: красный и там — не дефект выпуска. Только
  // настоящий провал на базе (gate исполнен и упал сам, ревью R2-S3); отказ
  // окружения или инструмента, предел времени, `not-run` и gate без итога —
  // сравнения нет: находка остаётся блокирующей, текст называет причину.
  let baseRun:
    { sha: string; state: Map<string, BaseState>; reason: Map<string, string> } | undefined;
  if (code.length && o.mergeBase && o.mergeBase !== o.sha) {
    const baseFallback = fallbackIds.size ? await cleanEnvFallbackAt(ctx, repo, o.mergeBase) : [];
    const present = code
      .map((g) => g.gate)
      .filter((id) => !fallbackIds.has(id) || baseFallback.some((b) => b.id === id));
    const r = present.length
      ? await timed(() =>
          cleanRun(ctx, repo, baseFallback, o.mergeBase!, present, signal, retryInto),
        )
      : undefined;
    if (!r || !('error' in r)) {
      const state = new Map<string, BaseState>();
      const reason = new Map<string, string>();
      for (const g of code) {
        if (!present.includes(g.gate)) {
          state.set(g.gate, 'absent');
          continue;
        }
        const at = r && !('error' in r) ? r.gates.find((x) => x.gate === g.gate) : undefined;
        if (at?.status === 'passed') state.set(g.gate, 'passes');
        else if (at && conclusiveFailure(at)) state.set(g.gate, 'fails');
        else {
          state.set(g.gate, 'inconclusive');
          reason.set(
            g.gate,
            !at
              ? 'no result'
              : at.environment
                ? `environment or tool failure: ${at.environment}`
                : at.status === 'failed' && gateTimedOut(at)
                  ? 'timed out'
                  : at.status,
          );
        }
      }
      baseRun = { sha: o.mergeBase, state, reason };
    }
  }
  // Без сравнения (нет merge-base, его прогон отказал) — блокирующая, как прежде.
  const releaseCaused = (gate: string) => baseRun?.state.get(gate) !== 'fails';
  const findings: CleanEnvOutcome['findings'] = [
    ...code.map((g) => {
      const blocking = releaseCaused(g.gate);
      const baseState = baseRun?.state.get(g.gate);
      return {
        gate: g.gate,
        severity: blocking ? ('blocking' as const) : ('note' as const),
        message: cleanEnvFindingText(
          cleanRepo,
          { id: g.run, sha: head.sha },
          g,
          held.get(g.gate) ?? [],
          {
            fallback: fallbackIds.has(g.gate),
            ...(baseRun && baseState
              ? {
                  base: baseRun.sha,
                  baseState,
                  ...(baseRun.reason.has(g.gate)
                    ? { baseReason: baseRun.reason.get(g.gate)! }
                    : {}),
                }
              : {}),
          },
        ),
        ...(held.get(g.gate)?.length ? { heldBack: held.get(g.gate)! } : {}),
      };
    }),
    ...environment.map((g) => ({
      gate: g.gate,
      severity: 'note' as const,
      message: cleanEnvFindingText(
        cleanRepo,
        { id: g.run, sha: head.sha },
        g,
        held.get(g.gate) ?? [],
        {
          fallback: fallbackIds.has(g.gate),
        },
      ),
    })),
  ];
  return withRetries({
    set: ids,
    findings,
    unknown,
    cleanEnv: {
      gates: runIds,
      passed: head.gates.every((g) => g.status === 'passed'),
      ...times(),
      passedGates: head.gates.filter((g) => g.status === 'passed').map((g) => g.gate),
      ...(code.some((g) => !releaseCaused(g.gate))
        ? { preexisting: code.filter((g) => !releaseCaused(g.gate)).map((g) => g.gate) }
        : {}),
      ...(environment.length ? { environment: environment.map((g) => g.gate) } : {}),
    },
  });
}

/**
 * Почему проход в чистом окружении нельзя вести рядом с полным прогоном
 * gates (alpha.86); безопасно — `undefined`. Рядом —
 * только когда порты хоста у каждого прогона свои (облегчённый режим с
 * `attemptEnv.ports`), у gates нет ресурсов аренды (иначе один прогон ждёт
 * другой внутри своего предела), шаги lifecycle не называют имя проекта
 * compose (`-p`), а файлы compose на `sha` (шагов lifecycle и умолчания
 * корня) — без `container_name`, `name:` верхнего уровня и портов хоста
 * числом: иначе два стека делят контейнеры или порты. `name:` файла, который
 * поднимает только `harness env-up` (alpha.88), не мешает: env-up идёт с `-p`.
 */
async function parallelCleanProblem(
  ctx: CodeReviewContext,
  repo: ExecutionPolicy['repositories'][number],
  sha: string,
): Promise<string | undefined> {
  const policy = ctx.policy;
  if (!hostEnvironment(policy) || !policy.attemptEnv?.ports?.length)
    return 'порты хоста не свои у прогона (нужен облегчённый режим с attemptEnv.ports)';
  const leased = repo.gates.filter((g) => g.resources?.length).map((g) => g.id);
  if (leased.length) return `gates с ресурсами аренды: ${leased.slice(0, 5).join(', ')}`;
  const lifecycle = repo.lifecycle ?? policy.lifecycle;
  const steps = lifecycle
    ? [...(lifecycle.setup ?? []), ...(lifecycle.ready ?? []), ...lifecycle.teardown]
    : [];
  const named = steps.filter((st) => composeFixedProject(st.command)).map((st) => st.id);
  if (named.length) return `шаги lifecycle задают имя проекта compose: ${named.join(', ')}`;
  const path = ctx.repoPath(repo.path);
  const tree = new Set(
    (await rawGit(path, ['ls-tree', '-r', '--name-only', '-z', sha])).toString('utf8').split('\0'),
  );
  const rel = (abs: string) => relative(path, abs).split(sep).join('/');
  const files = new Set<string>(COMPOSE_DEFAULT_FILES.filter((f) => tree.has(f)));
  // Файлы, которые читает не только `harness env-up` (alpha.88, P22c-1):
  // умолчания корня (их может поднять любой gate) и файлы шагов compose.
  const shared = new Set(files);
  for (const st of steps)
    for (const f of composeFilesOfCommand(st.command, path, (abs) => tree.has(rel(abs)))) {
      const r = rel(f);
      if (/\$/.test(f) || r.startsWith('..') || isAbsolute(r))
        return `файл compose шага ${st.id} вне дерева или задан переменной: ${f}`;
      if (!tree.has(r)) return `файла compose шага ${st.id} нет на ${sha.slice(0, 12)}: ${r}`;
      files.add(r);
      if (!harnessEnvCommand(st.command)) shared.add(r);
    }
  const ports = new Set(policy.attemptEnv.ports);
  const parts: string[] = [];
  for (const f of files) {
    const text = (await rawGit(path, ['show', `${sha}:${f}`])).toString('utf8');
    parts.push(...composeSharedParts(f, text, ports, { projectOverridden: !shared.has(f) }));
  }
  return parts.length
    ? `файлы compose делят стек или порты: ${parts.slice(0, 5).join('; ')}`
    : undefined;
}

/**
 * Чистый набор на `rev` (`fallback` — запасные gates на этом `rev`): gates с
 * определённым исходом в кэше (ревью R2-S5: тот же репозиторий, SHA и
 * основание gate) не исполняются снова — в том числе на merge-base от
 * раунда к раунду; остальные — один прогон, его определённые исходы
 * дописываются в кэш. Прерванный или отказавший прогон — `error`.
 */
async function cleanRun(
  ctx: CodeReviewContext,
  repo: ExecutionPolicy['repositories'][number],
  fallback: ExecutionPolicy['repositories'][number]['gates'],
  rev: string,
  ids: readonly string[],
  signal: AbortSignal,
  /** Повтор упавшего шага setup/ready (alpha.86 A2): исходы повторов — сюда. */
  retries?: SetupRetry[],
): Promise<CleanRun> {
  const cleanRepo = { ...repo, gates: [...repo.gates, ...fallback] };
  const basisOf = (id: string) => {
    const gate = cleanRepo.gates.find((g) => g.id === id);
    try {
      return gate && gateBasis(ctx.policy, cleanRepo, gate, ctx.engine.version);
    } catch {
      return undefined;
    }
  };
  const cache = readCleanEnvCache(ctx.stateDir, repo.id, rev);
  const reused = ids.flatMap((id) => {
    const hit = cache.get(id);
    const basis = basisOf(id);
    return hit && basis && hit.basis === basis ? [hit.result] : [];
  });
  const missing = ids.filter((id) => !reused.some((r) => r.gate === id));
  if (!missing.length) return { sha: rev, gates: reused };
  const policy = fallback.length
    ? {
        ...ctx.policy,
        repositories: ctx.policy.repositories.map((r) => (r.id === repo.id ? cleanRepo : r)),
      }
    : ctx.policy;
  let run: GatesRun;
  try {
    run = await checkGates({
      policy,
      baseDir: '',
      repoPath: (r) => ctx.repoPath(r.path),
      stateDir: ctx.stateDir,
      repositoryId: repo.id,
      rev,
      gates: missing,
      skipCovered: false,
      cleanEnvironment: true,
      signal,
      ...(retries
        ? { setupRetry: setupRetryOf(ctx, 'проход в чистом окружении', rev, retries) }
        : {}),
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  if (run.interrupted) return { error: `прерван: ${run.interrupted}` };
  const fresh: CleanGateResult[] = run.gates.map((g) => ({ ...g, run: run.id }));
  writeCleanEnvCache(
    ctx.stateDir,
    repo.id,
    run.sha,
    fresh.flatMap((g) => {
      const basis = basisOf(g.gate);
      return basis ? [{ basis, result: g }] : [];
    }),
  );
  return {
    sha: run.sha,
    gates: [...fresh, ...reused.filter((r) => !fresh.some((f) => f.gate === r.gate))],
  };
}

/**
 * Запасные gates прохода в чистом окружении на `sha` (I3): корневой
 * package.json и имена файлов корня из git; не прочитались — запасных нет.
 */
async function cleanEnvFallbackAt(
  ctx: CodeReviewContext,
  repo: ExecutionPolicy['repositories'][number],
  sha: string,
): Promise<ExecutionPolicy['repositories'][number]['gates']> {
  if (ctx.policy.release?.cleanEnvGates !== undefined || cleanEnvGatesOf(ctx.policy, repo).length)
    return [];
  const path = ctx.repoPath(repo.path);
  const pkg = await rawGit(path, ['show', `${sha}:package.json`]).then(
    (b) => b.toString('utf8'),
    () => undefined,
  );
  if (pkg === undefined) return [];
  const files = await rawGit(path, ['ls-tree', '--name-only', sha]).then(
    (b) => b.toString('utf8').split('\n').filter(Boolean),
    () => [] as string[],
  );
  return cleanEnvFallbackGates(ctx.policy, repo, pkg, files);
}

/** Текст находки прохода в чистом окружении (alpha.85). */
function cleanEnvFindingText(
  repo: ExecutionPolicy['repositories'][number],
  run: { id: string; sha: string },
  g: GatesRun['gates'][number],
  held: readonly string[],
  o: { fallback: boolean; base?: string; baseState?: BaseState; baseReason?: string },
): string {
  const command = repo.gates.find((x) => x.id === g.gate)?.command;
  const detail = (
    g.failureSummary ? failureSummaryLine(g.failureSummary) : (g.message ?? g.summary ?? '')
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
  const where = o.fallback
    ? `The project's root package.json script "${command?.at(-1) ?? g.gate}" (gate ${g.gate}; no gate of the policy runs it as is)`
    : `Gate ${g.gate} passes in the full gates run but`;
  const paths = gateLogPaths(g);
  const base = o.base?.slice(0, 12);
  return [
    o.baseState === 'fails'
      ? `${OUTSIDE_RELEASE_NOTE}: the documented check fails without the environment the harness injects both on the release head and at the merge base ${base}, so the release did not cause it.`
      : '',
    `${where} ${g.status === 'failed' ? 'fails' : `does not pass (${g.status})`} in a clean environment (the environment the policy declares, without harness, DevContour, attempt or port variables and without .env files; PATH, HOME, TMPDIR, USER, locale, CI=1 and the pinned toolchain; run ${run.id}) on the release head ${run.sha.slice(0, 12)}${g.exitCode !== undefined && g.exitCode !== null ? ` (exit ${g.exitCode})` : ''}${detail ? ': ' + detail : ''}.`,
    command ? `Command: ${command.join(' ')}.` : '',
    held.length ? `It held back: ${held.join(', ')}.` : '',
    // Где смотреть (alpha.87): журнал и отчёт прогона в чистом окружении.
    paths.log ? `Log: ${paths.log}.` : '',
    paths.report ? `Test report: ${paths.report}.` : '',
    o.baseState === 'passes'
      ? `The same check passes in the same clean environment at the merge base ${base}: the release made it depend on what the harness injects.`
      : o.baseState === 'absent'
        ? `The check does not exist at the merge base ${base}: the release added it.`
        : o.baseState === 'inconclusive'
          ? `At the merge base ${base} the same check gave no conclusive result in the same clean environment (${o.baseReason ?? 'no result'}), so it cannot count as failing before the release: kept blocking.`
          : '',
    g.environment
      ? `${GATE_ENVIRONMENT_TEXT} (${g.environment}), not a code defect: recorded as a note; fix the environment or the gate definition.`
      : o.baseState === 'fails'
        ? ''
        : 'The documented check fails without the environment the harness injects: make the check self-sufficient without adding default hosts, ports or services, or document the setup it needs in the check command itself.',
    '(Recorded by the controller from the clean-environment run, no model call.)',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Текст находки провалившегося gate: команда, исход и выжимка провала; где
 * смотреть (alpha.87, A1) — журнал и отчёт (имена переменных окружения
 * прогона — один раз в сообщении исправлений); красный и на базе цикла
 * (A2) — журнал прогона на базе. «Не дефект выпуска» — только когда упавшие
 * на голове тесты все среди упавших на базе (`same`); иначе, и когда
 * сравнить нельзя, — осторожный текст: провалы, которых нет в журнале
 * базы, — выпуска, и код исправляется.
 */
export function gateFindingText(
  repo: ExecutionPolicy['repositories'][number],
  run: Pick<Awaited<ReturnType<typeof checkGates>>, 'id' | 'sha'>,
  g: Awaited<ReturnType<typeof checkGates>>['gates'][number],
  held: readonly string[] = [],
  where: {
    log?: string;
    report?: string;
    base?: { sha: string; run: string; log: string; same: boolean };
  } = {},
): string {
  const command = repo.gates.find((x) => x.id === g.gate)?.command;
  const detail = (
    g.failureSummary ? failureSummaryLine(g.failureSummary) : (g.message ?? g.summary ?? '')
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
  return [
    `Gate ${g.gate} ${g.status === 'failed' ? 'failed' : `did not pass (${g.status})`} in the full gates run ${run.id} on the release head ${run.sha.slice(0, 12)}${g.exitCode !== undefined && g.exitCode !== null ? ` (exit ${g.exitCode})` : ''}${detail ? ': ' + detail : ''}.`,
    command ? `Command: ${command.join(' ')}.` : '',
    held.length
      ? `It held back ${held.length} gate${held.length === 1 ? '' : 's'} that depend${held.length === 1 ? 's' : ''} on it and did not run: ${held.join(', ')} (not separate findings; they run again in the next release round).`
      : '',
    where.log ? `Log: ${where.log}.` : '',
    where.report ? `Test report: ${where.report}.` : '',
    where.base
      ? `${RED_AT_BASE_TEXT} (${where.base.log}; run ${where.base.run} on ${where.base.sha.slice(0, 12)})${
          where.base.same
            ? `: ${RED_AT_BASE_SAME_TEXT}. It still blocks: green gates are the release condition.`
            : `: ${RED_AT_BASE_HEDGED_TEXT}.`
        }`
      : '',
    g.environment
      ? `${GATE_ENVIRONMENT_TEXT} (${g.environment}), not a code defect: fix the environment or the gate definition, then rerun the release review.`
      : where.base?.same
        ? 'The next release round reruns the full gates.'
        : 'Fix the code so that the gate passes; the next release round reruns the full gates.',
    '(Recorded by the controller from the gate run, no model call.)',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Начало фразы находки gate, красного и на базе цикла (alpha.87, A2). */
export const RED_AT_BASE_TEXT = 'This gate was already red at the base';

/** Упавшие на голове тесты все среди упавших на базе: провал не выпуска. */
export const RED_AT_BASE_SAME_TEXT =
  'the same tests fail there, so this is a setup/environment problem to fix in test support, not a defect in your feature';

/** Провалы на голове не сравнить с базой или они шире: осторожный текст. */
export const RED_AT_BASE_HEDGED_TEXT =
  'compare this run with the base log; failures that are not in the base log belong to this release';

const RELEASE_DOCS_CHECK_BASE =
  'Documentation check: the user and operator documentation in the checkout (README, docs, setup and run instructions, configuration examples) must describe what the accepted target does, including changes made by late works. A doc that contradicts the target, misses a new command, setting or user-visible behaviour, or describes removed behaviour is ';

/**
 * Проверка документации в ревью выпуска тонкого режима (alpha.74, P10-7):
 * блокирующая находка только при `release.docs: required`; при `advisory`
 * (умолчание) — замечание, раунд она не блокирует (ревью a74 M4).
 */
export const releaseDocsCheck = (mode: 'required' | 'advisory') =>
  RELEASE_DOCS_CHECK_BASE +
  (mode === 'required'
    ? 'a blocking finding; name the file.'
    : 'a note, not a blocking finding (release.docs: advisory); name the file.');

/**
 * Договор выпуска для репозитория на `head`: постановки и критерии, ответы
 * владельца, файлы топологии на head. `digest` — по ПОЛНОМУ тексту (без
 * обрезки): основание раунда ревью выпуска, его же пересчитывает
 * `release done` — правка за пределом обрезки запроса тоже делает раунд
 * устаревшим. `prompt` — тот же текст в пределах запроса reviewer.
 */
export async function releaseContract(
  ctx: Pick<CodeReviewContext, 'engine' | 'policy'>,
  repositoryId: string,
  path: string,
  sha: string,
  inputs?: ReleaseInputs,
): Promise<{ prompt: string; digest: string; inputs?: CodeReviewRecord['inputs'] }> {
  // Договор из файлов (alpha.85): постановка и ответы владельца — разделы
  // (c) и (d), работ и ответов состояния в нём нет.
  const fromFiles = inputs ? releaseInputsContract(inputs) : undefined;
  const state = fromFiles
    ? { orders: [], answers: [], repositoryId }
    : ctx.engine.read((v) => contractFromState(v, repositoryId));
  // Тонкий режим (alpha.74, P10-7): документацию выпуска проверяет само ревью
  // выпуска — поздняя работа исправлений, правящая документацию, закрывает шаг
  // (--docs-work), а устаревшая документация — находка этого же раунда.
  const docsMode = releaseDocsMode(ctx.policy);
  const docsCheck =
    harnessModeOf(ctx.policy) === 'thin' && docsMode !== 'off' ? releaseDocsCheck(docsMode) : '';
  const owner = fromFiles ?? ctx.engine.read((v) => releaseBriefsAndAnswers(v, repositoryId));
  const topology = ctx.policy.release?.topology ?? [];
  const files: { full: string; clipped: string }[] = [];
  for (const file of topology) {
    let text: string;
    try {
      text = (await rawGit(path, ['show', `${sha}:${file}`])).toString('utf8');
    } catch {
      const missing = `--- ${file}: MISSING at head (the file does not exist in the accepted target)`;
      files.push({ full: missing, clipped: missing });
      continue;
    }
    files.push({
      full: `--- ${file}\n${text}`,
      clipped: `--- ${file}\n${clip(text, RELEASE_TOPOLOGY_FILE_LIMIT)}`,
    });
  }
  // Постановки и ответы — в своих пределах (ревью A1 M2); заголовок каждой
  // постановки несёт digest её полного текста (L2): правка за обрезкой
  // меняет digest договора.
  const briefsText = owner.briefs
    .map((b) => `\n--- brief of graph ${b.graph} (sha256 ${b.digest})\n${b.text}`)
    .join('');
  const answersText = owner.answers
    .map((a) => `\n--- ${a.source}/${a.path} (sha256 ${a.digest})\n${a.text}`)
    .join('');
  const head = (limit: (text: string, max: number) => string) =>
    [
      'RELEASE CONTRACT.',
      fromFiles
        ? '(a) Orders: none — a single-brief release written by one agent session on its own branch; the brief (c) and the owner answers (d) are the whole contract. Every requirement of the brief, its frame conditions (areas it forbids to change, behaviour that must stay as before) and its done-when checks must hold in the head as deployed, not only in tests. A change to an area the brief forbids, or to the behaviour of an existing section the brief does not change, is a blocking finding.'
        : '(a) Orders of all registered graphs (engine state): every acceptance criterion must hold in the accepted target as deployed, not only in tests. ' +
          JSON.stringify(state.orders),
      state.answers.length
        ? '(b) Owner answers to input requests: the release must follow them. ' +
          JSON.stringify(state.answers)
        : '(b) Owner answers: none recorded.',
      owner.briefs.length
        ? "(c) Briefs of the release (the user's own words; every scenario they describe must work in the accepted target, including its failure paths): " +
          limit(briefsText, RELEASE_BRIEFS_LIMIT)
        : `(c) Briefs: none recorded (${BRIEF_MISSING}: no .brief.md and no brief document in the pinned context). Review the release against the orders, and report every user scenario the orders imply but do not state as a note.`,
      owner.answers.length
        ? '(d) Owner answer documents from the pinned context (the release must follow them): ' +
          limit(answersText, RELEASE_ANSWERS_LIMIT)
        : '(d) Owner answer documents: none pinned.',
    ].join('\n\n');
  // Топология, её проверка и (f) не обрезаются никогда: предел договора
  // режет только начало (a)–(d).
  const tail = (list: string[]) =>
    [
      topology.length
        ? '(e) Deploy topology (policy release.topology, read from head):\n' + list.join('\n')
        : '(e) Deploy topology: the policy names no topology files (release.topology). Find the production gateway/proxy configs and production env files in the checkout yourself; their absence for a deployed app is a finding.',
      'Topology check: compare the production routing and env (gateway/proxy routes, production env files, public base URLs for media, uploads and API) with what the gates and tests exercised (often the API port directly). Every user-visible URL the works produce must be routed by the production gateway; report mismatches as blocking.',
      ...(docsCheck ? [docsCheck] : []),
      '(f) The diff base..head follows.',
    ].join('\n\n');
  const end = tail(files.map((f) => f.clipped));
  return {
    prompt:
      clip(head(clip), Math.max(4096, RELEASE_CONTRACT_LIMIT - end.length - 2)) + '\n\n' + end,
    digest: digestOf(head((t) => t) + '\n\n' + tail(files.map((f) => f.full))),
    ...(fromFiles ? { inputs: fromFiles.inputs } : {}),
  };
}

/**
 * Разделы договора из файлов (alpha.85): постановка — (c), ответы владельца —
 * (d), каждый с sha256 полного текста; `inputs` — запись раунда.
 */
function releaseInputsContract(inputs: ReleaseInputs) {
  const ref = (kind: 'brief' | 'owner-answers', f: ReleaseInputFile) => ({
    kind,
    path: f.path.slice(0, 4000),
    sha256: sha256(f.text),
    bytes: Buffer.byteLength(f.text, 'utf8'),
  });
  const brief = ref('brief', inputs.brief);
  const answers = inputs.answers ? ref('owner-answers', inputs.answers) : undefined;
  return {
    briefs: [{ graph: `file ${brief.path}`, digest: brief.sha256, text: inputs.brief.text }],
    answers: answers
      ? [
          {
            source: 'owner-answers',
            path: answers.path,
            digest: answers.sha256,
            text: inputs.answers!.text,
          },
        ]
      : [],
    inputs: answers ? [brief, answers] : [brief],
  };
}
