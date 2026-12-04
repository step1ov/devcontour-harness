// Поток pair (0.1.0-alpha.84, `thinFlow: pair`): один исполнитель и цикл
// ревью выпуска. Драйвер ведущего (`lead drive --brief`) сам делает то, что
// в solo — ход ведущего:
//   - настроенный репозиторий (политика с test gate, doctor проходит) —
//     поручение выпуска из постановки и ответов владельца, без сессии
//     ведущего и без ревью плана: исполнитель начинает сразу (A1, A2);
//   - находки раунда ревью выпуска — поручение исправлений, собранное
//     механически (находки, «настройку — во все места», «тот же класс —
//     везде»); оно продолжает ту же сессию исполнителя (нить solo), без
//     графа исправлений от ведущего, ревью плана и gates сдачи; проверка —
//     следующий раунд выпуска (A5);
//   - предел раундов выпуска (`release.maxRounds`, по умолчанию 4) и раунд,
//     который принёс больше новых блокирующих находок, чем закрыл, —
//     остановка и вопрос владельцу (A6).
// Здесь — чистые функции над политикой и состоянием; запуск — в drive.ts.

import { createHash } from 'node:crypto';
import {
  API_VERSION,
  WORKSPACE_OWNER,
  pairFlowOn,
  pairReleaseRounds,
  workGraphSchema,
  type CodeReviewRecord,
  type ExecutionPolicy,
  type ExecutionView,
  type WorkGraph,
} from '../contracts/index.ts';
import { PAIR_SAME_CLASS_TEXT, RELEASE_FIX_SETTING_TEXT } from '../thin/prompt.ts';
import { environmentGateFinding } from './review-code.ts';

/** Источник поручений потока pair (`source.connector` графов драйвера). */
export const PAIR_CONNECTOR = 'pair';

const short = (text: string, n = 10) => createHash('sha256').update(text).digest('hex').slice(0, n);

/** Роль исполнителя репозитория: первая роль репозитория, иначе политики. */
function pairRole(policy: ExecutionPolicy, repositoryId: string): string | undefined {
  const repo = policy.repositories.find((r) => r.id === repositoryId);
  return Object.keys(repo?.roles ?? {})[0] ?? Object.keys(policy.roles)[0];
}

/**
 * Может ли драйвер начать выпуск pair без сессии ведущего (A1): поток pair,
 * один репозиторий, у него есть test gate и роль. Иначе — причина: первая
 * настройка (или несколько репозиториев) остаётся ведущему.
 */
export function pairSetupProblem(policy: ExecutionPolicy): string | undefined {
  if (!pairFlowOn(policy)) return 'поток не pair (harnessMode: thin, thinFlow: pair)';
  if (policy.repositories.length !== 1)
    return `репозиториев ${policy.repositories.length}: поручение по постановке драйвер собирает только для одного — план выпуска делает ведущий`;
  const repo = policy.repositories[0]!;
  if (!repo.gates.some((g) => g.kind === 'test'))
    return `у репозитория ${repo.id} нет test gate: репозиторий не настроен — настройку делает ведущий`;
  if (!pairRole(policy, repo.id)) return 'в политике нет роли исполнителя';
  return undefined;
}

const CRITERIA_HEADING =
  /^#{1,6}\s*(acceptance|acceptance criteria|критерии|критерии приёмки|критерии приемки|done when|definition of done)\b/i;
const ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;

/**
 * Критерии приёмки из постановки (A2): пункты списка раздела «Acceptance» /
 * «Критерии приёмки»; нет раздела — пункты верхних списков постановки; нет
 * и их — один общий критерий. Не больше 30, каждый 3–1500 знаков.
 */
export function briefCriteria(brief: string): string[] {
  const lines = brief.split('\n');
  const items = (from: number, to: number) =>
    lines
      .slice(from, to)
      .map((l) => ITEM.exec(l)?.[1]?.trim())
      .filter((x): x is string => !!x && x.length >= 3);
  const start = lines.findIndex((l) => CRITERIA_HEADING.test(l.trim()));
  let found: string[] = [];
  if (start >= 0) {
    const next = lines.findIndex((l, i) => i > start && /^#{1,6}\s/.test(l));
    found = items(start + 1, next < 0 ? lines.length : next);
  }
  if (!found.length) found = items(0, lines.length);
  const criteria = found.map((c) => (c.length > 1500 ? c.slice(0, 1497) + '...' : c));
  if (criteria.length > 30)
    return [
      ...criteria.slice(0, 29),
      'Every other requirement of the release brief (items 30 and later) is met',
    ];
  return criteria.length
    ? criteria
    : ['Everything the release brief asks for works as the brief describes'];
}

/** Предел цели поручения (`workOrderSchema.goal`) с запасом. */
const GOAL_LIMIT = 11_500;

const clip = (text: string, limit: number, more: string) =>
  text.length > limit ? text.slice(0, limit) + `\n\n[${more}]` : text;

/**
 * Поручение выпуска потока pair (A2): постановка и ответы владельца — цель
 * как есть, критерии — из постановки, область — весь репозиторий, gates —
 * все gates репозитория (исполнитель гоняет их сам; на сдаче их нет).
 */
export function pairReleaseGraph(
  policy: ExecutionPolicy,
  brief: string,
  options: { answers?: string; briefPath?: string } = {},
): WorkGraph {
  const repo = policy.repositories[0]!;
  const key = short(brief + '\n' + (options.answers ?? ''));
  const text = [
    'Release brief (the owner wrote it; implement all of it in this repository):',
    brief.trim(),
    options.answers?.trim()
      ? "Owner's answers to questions about the brief:\n" + options.answers.trim()
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const goal = clip(
    text,
    GOAL_LIMIT,
    `the brief continues${options.briefPath ? ': read the whole file ' + options.briefPath : ''}`,
  );
  const ref = { connector: PAIR_CONNECTOR, ref: `release-${key}`, revision: '1' };
  return workGraphSchema.parse({
    apiVersion: API_VERSION,
    id: `pair-${key}`,
    source: ref,
    orders: [
      {
        apiVersion: API_VERSION,
        id: `release-${key}`,
        source: ref,
        title: briefTitle(brief),
        goal,
        acceptance: briefCriteria(brief),
        role: pairRole(policy, repo.id)!,
        repositoryId: repo.id,
        writeScope: ['.'],
      },
    ],
  });
}

/** Заголовок поручения: первый заголовок или первая строка постановки. */
function briefTitle(brief: string): string {
  const line =
    brief
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length >= 3) ?? 'Release';
  return line.length > 180 ? line.slice(0, 177) + '...' : line;
}

/** Последний раунд ревью выпуска репозитория в нынешнем выпуске. */
export function lastReleaseRecord(
  view: Pick<ExecutionView, 'local' | 'locals'>,
  repositoryId: string,
): CodeReviewRecord | undefined {
  const done = view.local('lead', WORKSPACE_OWNER, 'log')?.release?.doneAt;
  return view
    .locals('code-reviews', WORKSPACE_OWNER)
    .map((r) => r.value)
    .filter(
      (r) => r.kind === 'release' && r.repositoryId === repositoryId && !(done && r.at <= done),
    )
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.round - b.round))
    .at(-1);
}

/** Открытые блокирующие находки раунда. */
export const openBlocking = (record: CodeReviewRecord) =>
  record.findings.filter((f) => f.severity === 'blocking' && f.status === 'open');

/**
 * Баланс раунда (A6): новые блокирующие находки (подняты этим раундом и
 * открыты) и закрытые им блокирующие находки прежних раундов.
 */
export function roundBalance(record: CodeReviewRecord): { added: number; closed: number } {
  const blocking = record.findings.filter((f) => f.severity === 'blocking');
  return {
    added: blocking.filter((f) => f.status === 'open' && f.openedIn === record.round).length,
    closed: blocking.filter(
      (f) => f.status === 'closed' && f.changedIn === record.round && f.openedIn < record.round,
    ).length,
  };
}

const findingLine = (f: CodeReviewRecord['findings'][number], i: number) =>
  `${i + 1}. [${f.id.slice(0, 8)}]${f.rule ? ` (${f.rule})` : ''}${f.path ? ` ${f.path}${f.line ? `:${f.line}` : ''}` : ''} — ${f.message.trim()}`;

/**
 * Поручение исправлений раунда (A5), собранное механически: находки раунда,
 * правило «настройку — во все места» и «тот же класс — везде». Область и
 * gates — как у поручения выпуска; работа регистрируется после раунда и
 * потому — исправление выпуска (`work-seen.releaseFix`).
 */
export function pairFixGraph(policy: ExecutionPolicy, record: CodeReviewRecord): WorkGraph {
  const repo = policy.repositories.find((r) => r.id === record.repositoryId)!;
  const findings = openBlocking(record);
  const key = short(record.id, 8);
  const head = `Release review round ${record.round} (on ${record.head.slice(0, 12)}) found ${findings.length} blocking defect${findings.length === 1 ? '' : 's'} in this release. Fix each of them in this repository; the next release review round checks every one of them again.`;
  const notes = [RELEASE_FIX_SETTING_TEXT, PAIR_SAME_CLASS_TEXT].join('\n\n');
  // Находки обрезаются по одной, чтобы правила и заголовок вошли всегда.
  const room = GOAL_LIMIT - head.length - notes.length - 200;
  const per = Math.max(200, Math.floor(room / Math.max(1, findings.length)));
  const list = findings
    .map((f, i) => {
      const line = findingLine(f, i);
      return line.length > per ? line.slice(0, per - 3) + '...' : line;
    })
    .join('\n');
  const goal = clip([head, 'Findings:\n' + list, notes].join('\n\n'), GOAL_LIMIT, 'list cut');
  const criterion = (f: CodeReviewRecord['findings'][number]) => {
    const where = f.path ? ` at ${f.path}${f.line ? `:${f.line}` : ''}` : '';
    const text = `Finding ${f.id.slice(0, 8)}${where} is fixed, and so is every other instance of the same class in the release: ${f.message.trim()}`;
    return text.length > 1500 ? text.slice(0, 1497) + '...' : text;
  };
  const acceptance =
    findings.length > 30
      ? [
          ...findings.slice(0, 29).map(criterion),
          `Findings 30 to ${findings.length} of the list in the goal are fixed everywhere they apply`,
        ]
      : findings.map(criterion);
  const ref = {
    connector: PAIR_CONNECTOR,
    ref: `release-fix-${record.round}-${key}`,
    revision: '1',
  };
  return workGraphSchema.parse({
    apiVersion: API_VERSION,
    id: `pair-fix-${record.round}-${key}`,
    source: ref,
    orders: [
      {
        apiVersion: API_VERSION,
        id: `release-fix-${record.round}-${key}`,
        source: ref,
        title: `Fix the findings of release review round ${record.round}`,
        goal,
        acceptance: acceptance.length
          ? acceptance
          : ['The release review finds no blocking defect'],
        role: pairRole(policy, repo.id)!,
        repositoryId: repo.id,
        writeScope: ['.'],
        criteriaSources: acceptance
          .slice(0, 30)
          .map((_, i) => ({ criterion: i, kind: 'review-finding', ref: record.id.slice(0, 300) })),
      },
    ],
  });
}

/** Что делать драйверу pair после раунда ревью выпуска на текущей цели. */
export type PairRoundDecision =
  | { kind: 'fix'; graph: WorkGraph; round: number; findings: number }
  | { kind: 'owner'; reason: string }
  | { kind: 'none' };

/**
 * Решение драйвера после раунда (A5, A6): раунд на текущей цели с открытыми
 * блокирующими находками и без зарегистрированного исправления — поручение
 * исправлений, если не исчерпан предел раундов и раунд не принёс больше
 * новых блокирующих находок, чем закрыл; иначе — владельцу. Одобренный
 * раунд, устаревший раунд и уже зарегистрированное исправление — `none`.
 */
export function pairRoundDecision(
  view: ExecutionView,
  policy: ExecutionPolicy,
  target: string | undefined,
): PairRoundDecision {
  if (!pairFlowOn(policy) || policy.repositories.length !== 1) return { kind: 'none' };
  const repo = policy.repositories[0]!;
  const record = lastReleaseRecord(view, repo.id);
  if (!record || !target || record.head !== target) return { kind: 'none' };
  const findings = openBlocking(record);
  if (!findings.length) return { kind: 'none' };
  // Gate упал по окружению или инструменту: исполнитель его не исправит —
  // раунд решает ведущий (технический ремонт), а не поручение исправлений.
  if (findings.some((f) => environmentGateFinding(record.subject, f))) return { kind: 'none' };
  const graph = pairFixGraph(policy, record);
  if (view.graph(graph.id)) return { kind: 'none' };
  const cap = pairReleaseRounds(policy);
  if (record.round >= cap)
    return {
      kind: 'owner',
      reason: `предел раундов ревью выпуска потока pair исчерпан: раунд ${record.round} из ${cap} (release.maxRounds) оставил ${findings.length} блокирующих находок — решите, продолжать ли (поднять release.maxRounds), принять ограничения или изменить постановку`,
    };
  const balance = roundBalance(record);
  if (record.round > 1 && balance.added > balance.closed)
    return {
      kind: 'owner',
      reason: `раунд ревью выпуска ${record.round} принёс больше новых блокирующих находок (${balance.added}), чем закрыл (${balance.closed}): исправления не сходятся — решите, продолжать ли, принять ограничения или изменить постановку`,
    };
  return { kind: 'fix', graph, round: record.round, findings: findings.length };
}
