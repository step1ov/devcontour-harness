// Поток agent (0.1.0-alpha.85): чистые части цикла `harness agent drive` —
// запись цикла в каталоге состояния, запросы агенту, разбор вопроса
// владельцу, решение после раунда ревью выпуска, вид для status и панели,
// замеры. Запуск процессов и уборка стеков docker (stack-teardown.ts) — в
// agent-drive.ts.
//
// Одна обычная сессия агента пишет весь выпуск по постановке в своей ветке
// (`harness/agent-<id>`), а harness делает то, что раньше делал оператор
// руками: ждёт конца хода, запускает ревью выпуска (полный прогон gates
// параллельно с проходами reviewer) на base..HEAD ветки, отправляет
// блокирующие находки той же сессии и повторяет до одобренного раунда или
// предела раундов. Ни ведущего, ни работ, ни попыток, ни gates и ревью сдачи.

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  agentLoopSchema,
  agentReleaseRounds,
  sha256,
  type AgentLoop,
  type AgentLoopView,
  type AgentTimings,
  type AgentTokens,
  type CodeReviewRecord,
  type ExecutionPolicy,
  type RuntimeBinding,
  type Usage,
} from '../contracts/index.ts';
import { stateHash } from '../environment/checkout-root.ts';
import { processAlive } from '../environment/lifecycle.ts';
import {
  PAIR_SAME_CLASS_TEXT,
  RELEASE_FIX_SETTING_TEXT,
  RELEASE_FRAME_FIX_TEXT,
} from '../thin/prompt.ts';
import { briefFrameConditions, openBlocking, roundBalance } from './pair.ts';
import { groupedBlocking } from './root-cause.ts';
import { AGENT_DEFECT_CLASSES_TEXT } from './defect-classes.ts';
import { SAFE_DEFAULT_TEXT } from './safe-default.ts';
import { CLEAN_ENV_RULE_PREFIX, GATE_RULE_PREFIX, environmentGateFinding } from './review-code.ts';
import { gateEnvNamesLine } from './release-gates.ts';

/** Каталог циклов agent в каталоге состояния. */
export const AGENT_DIR = 'agent';
export const agentRoot = (stateDir: string) => join(resolve(stateDir), AGENT_DIR);
export const loopDir = (stateDir: string, id: string) => join(agentRoot(stateDir), id);
export const loopFile = (stateDir: string, id: string) => join(loopDir(stateDir, id), 'loop.json');
/** Метка идущего драйвера цикла: pid процесса `agent drive`. */
export const driveLockFile = (stateDir: string, id: string) =>
  join(loopDir(stateDir, id), 'drive.pid');
/**
 * Каталог дерева агента (`<state>/agent/<id>/hx-agent-<id>`): имя каталога —
 * не общее `worktree`, чтобы проект compose по умолчанию не совпал с чужим.
 */
export const agentWorktreeName = (id: string) => `hx-agent-${id}`;
/**
 * Имя проекта compose цикла (`COMPOSE_PROJECT_NAME` окружения агента):
 * `hx-agent-<id>-<хэш состояния>` — ID цикла выводится из постановки, и та же
 * постановка в другом каталоге состояния даёт тот же ID; хэш делает имя
 * уникальным для этого состояния.
 */
export const agentProjectName = (stateDir: string, id: string) =>
  `hx-agent-${id}-${stateHash(stateDir).slice(0, 8)}`;
/** Ветка агента цикла. */
export const agentBranch = (id: string) => `harness/agent-${id}`;

/** ID цикла: репозиторий и текст постановки (правка постановки — новый цикл). */
export const loopIdOf = (repositoryId: string, brief: string) =>
  sha256(repositoryId + '\0' + brief).slice(0, 12);

/** Записать цикл атомарно (прерванная запись не оставит половину файла). */
export function writeLoop(stateDir: string, loop: AgentLoop): void {
  const parsed = agentLoopSchema.parse(loop);
  const dir = loopDir(stateDir, parsed.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = loopFile(stateDir, parsed.id);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Цикл по ID; нет файла — undefined; файл не по схеме — undefined. */
export function readLoop(stateDir: string, id: string): AgentLoop | undefined {
  try {
    const parsed = agentLoopSchema.safeParse(
      JSON.parse(readFileSync(loopFile(stateDir, id), 'utf8')),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Все читаемые циклы каталога состояния, новые (по `updatedAt`) первыми. */
export function listLoops(stateDir: string): AgentLoop[] {
  const root = agentRoot(stateDir);
  if (!existsSync(root)) return [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^[a-f0-9]{12}$/.test(n))
    .flatMap((n) => {
      const loop = readLoop(stateDir, n);
      return loop ? [loop] : [];
    })
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

const lockPid = (file: string): number | undefined => {
  try {
    const pid = Number(readFileSync(file, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

/** Идёт ли драйвер цикла: метка с живым pid. */
export function driveRunning(stateDir: string, id: string): boolean {
  const pid = lockPid(driveLockFile(stateDir, id));
  return pid !== undefined && processAlive(pid);
}

/**
 * Занять метку драйвера цикла атомарно: создание `wx` (два драйвера не
 * займут её оба). Метка мёртвого процесса забирается: она переносится под
 * уникальное имя (перенос одного файла удаётся одному процессу), и если
 * перенесённая метка оказалась живой (её успел занять другой), она
 * возвращается ссылкой без перезаписи. Занята живым — `false`.
 */
export function acquireDriveLock(stateDir: string, id: string, pid = process.pid): boolean {
  const file = driveLockFile(stateDir, id);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 5; i++) {
    try {
      writeFileSync(file, `${pid}\n`, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = lockPid(file);
    if (held !== undefined && processAlive(held)) return false;
    const stale = `${file}.${pid}.${randomUUID()}.stale`;
    try {
      renameSync(file, stale);
    } catch {
      continue; // её уже забрал другой — снова попытка создания
    }
    const moved = lockPid(stale);
    if (moved !== undefined && moved !== held && processAlive(moved)) {
      // Перенесена чужая живая метка: вернуть её, не перезаписывая.
      try {
        linkSync(stale, file);
      } catch {
        /* метку уже заняли снова */
      }
      rmSync(stale, { force: true });
      return false;
    }
    rmSync(stale, { force: true });
  }
  return false;
}

/** Снять метку драйвера — только свою (с этим pid). */
export function releaseDriveLock(stateDir: string, id: string, pid = process.pid): void {
  const file = driveLockFile(stateDir, id);
  if (lockPid(file) === pid) rmSync(file, { force: true });
}

/* ------------------------------------------------------------------ */
/* Запросы агенту                                                      */
/* ------------------------------------------------------------------ */

/** Заголовки разделов постановки с рамками: запреты, «как раньше», «готово, когда». */
const FRAME_HEADING =
  /^#{1,6}\s*.*(огранич|рамк|не трог|не меня|вне |out of scope|non-goals|constraints|limits|как раньше|как прежде|keep|must not|готово,? когда|done when|definition of done|acceptance|критерии)/i;

/** Предел выдержки рамок постановки в запросе. */
const FRAME_LIMIT = 6000;

/**
 * Рамки постановки (Z3): разделы, чьи заголовки называют ограничения, то,
 * что остаётся как раньше, и проверки «Готово, когда», — как есть, в
 * пределе. Нет таких разделов — пустая строка (правила тогда общие).
 */
export function briefFrame(brief: string): string {
  const lines = brief.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!FRAME_HEADING.test(lines[i]!.trim())) continue;
    const level = /^(#+)/.exec(lines[i]!.trim())![1]!.length;
    let end = i + 1;
    while (end < lines.length) {
      const m = /^(#+)\s/.exec(lines[end]!.trim());
      if (m && m[1]!.length <= level) break;
      end++;
    }
    out.push(lines.slice(i, end).join('\n').trim());
    i = end - 1;
  }
  const text = out.join('\n\n');
  return text.length > FRAME_LIMIT ? text.slice(0, FRAME_LIMIT) + '\n[…]' : text;
}

/** Общие правила рамок (Z3, Z-D5): их держит ревью выпуска, не отказ коммита. */
export const AGENT_FRAME_RULES = [
  'Do not change any area the brief forbids or keeps out of scope; a change there is a blocking finding of the release review.',
  'Every existing section and behaviour keeps working as before unless the brief itself changes it.',
  "The brief's done-when checks (sections such as «Готово, когда», «Done when», «Acceptance») must pass in a clean checkout of your branch, without any HARNESS_* environment variables and without a local .env file; product code must not read HARNESS_* variables.",
];

/** Пункт списка без маркера, пробелы схлопнуты (как у `briefFrameConditions`). */
const itemText = (line: string) =>
  line
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Выдержка разделов рамок постановки (`briefFrame`) без строк, которые уже
 * названы рамками (`conditions`), и без заголовков, под которыми ничего не
 * осталось: то, что выдержка добавляет к списку рамок, или пустая строка.
 */
export function frameExcerptBeyond(brief: string, conditions: readonly string[]): string {
  const named = (line: string) => {
    const t = itemText(line);
    return conditions.some((c) => c === t || (c.endsWith('...') && t.startsWith(c.slice(0, -3))));
  };
  const lines = briefFrame(brief)
    .split('\n')
    .filter((l) => !(l.trim() && !/^#{1,6}\s/.test(l.trim()) && named(l)));
  const kept = lines.filter((l, i) => {
    if (!/^#{1,6}\s/.test(l.trim())) return true;
    // Заголовок — только если под ним (до следующего заголовка) есть текст.
    for (let j = i + 1; j < lines.length && !/^#{1,6}\s/.test(lines[j]!.trim()); j++)
      if (lines[j]!.trim()) return true;
    return false;
  });
  return kept.some((l) => l.trim() && !/^#{1,6}\s/.test(l.trim()))
    ? kept
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : '';
}

/**
 * Раздел рамок для запроса (alpha.85): общие правила потока, правило
 * исправлений ревью выпуска (`RELEASE_FRAME_FIX_TEXT`) и рамки, которые
 * `briefFrameConditions` выписывает из постановки. `excerpt` — ещё то, что
 * разделы рамок постановки добавляют к этому списку (в сообщениях, где
 * постановки целиком нет; в первом запросе она есть целиком).
 * `protectedPaths` (alpha.86) — защищённые пути политики рядом с
 * рамками: их не правят и ради настройки.
 */
export function frameText(
  brief: string,
  options: { excerpt?: boolean; protectedPaths?: readonly string[] } = {},
): string {
  const conditions = briefFrameConditions(brief);
  const more = options.excerpt ? frameExcerptBeyond(brief, conditions) : '';
  return [
    'Frame conditions (they hold for every change in this release):',
    ...AGENT_FRAME_RULES.map((r) => `- ${r}`),
    RELEASE_FRAME_FIX_TEXT,
    conditions.length
      ? 'Frame conditions found in the brief:\n' + conditions.map((x) => `- ${x}`).join('\n')
      : '',
    more ? 'More from the frame sections of the brief:\n' + more : '',
    protectedPathsText(options.protectedPaths),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Защищённые пути политики (alpha.86): не правятся ни ради
 * исправления, ни ради новой настройки; пусто — пустая строка.
 */
export function protectedPathsText(paths: readonly string[] | undefined): string {
  const list = [...new Set(paths ?? [])].slice(0, 100);
  return list.length
    ? 'Protected paths of this repository (policy): never edit them, not even to add a setting; if your change would need one of them, change your approach (for example a setting that is optional with a safe default) and say so in your final message. ' +
        SAFE_DEFAULT_TEXT +
        '\n' +
        list.map((p) => `- ${p}`.slice(0, 500)).join('\n')
    : '';
}

/** Ограждение блока вопроса владельцу в последнем сообщении хода. */
export const QUESTION_FENCE = 'harness-question';

/** Как задать вопрос владельцу (Z5): один блок в конце последнего сообщения. */
export const QUESTION_RULE = [
  'Ask the owner only product questions (what the user sees, or what the brief means where it is ambiguous), and only when no reasonable assumption lets you go on; technical decisions are yours. To ask, end your final message with exactly one block and stop:',
  '```' + QUESTION_FENCE,
  '{"question": "<one question>", "options": [{"id": "a", "label": "<option>"}, {"id": "b", "label": "<option>"}], "recommended": "a"}',
  '```',
  "The owner's answer comes back to this same session.",
].join('\n');

/** Gates репозитория для запроса: ID, вид и точная команда. */
export function gatesText(repo: ExecutionPolicy['repositories'][number]): string {
  return repo.gates
    .map((g) =>
      `- ${g.id} (${g.kind}${g.cwd ? `, in ${g.cwd}` : ''}): ${g.command.join(' ')}`.slice(0, 1000),
    )
    .join('\n');
}

/**
 * Ответы владельца изменились после того, как сессия их видела (N3): новый
 * текст файла ответов дописывается к следующему сообщению той же сессии —
 * ревью выпуска судит по ним.
 */
export function answersUpdateText(answers: string): string {
  return `## The owner's answers to questions about the brief changed\nThe release review now judges your branch against these answers; follow them:\n\n${answers.trim()}`.slice(
    0,
    60_000,
  );
}

/** Первый запрос сессии агента (Z3). */
export function firstPrompt(input: {
  brief: string;
  briefPath: string;
  answers?: string;
  repo: ExecutionPolicy['repositories'][number];
  branch: string;
  base: string;
  maxRounds: number;
}): string {
  return [
    `You are the developer of this release. You work in this checkout (the current directory), on branch ${input.branch}, which starts at ${input.base}. You write the whole release yourself, like a developer with a normal terminal: install, build, run services and tests as you need.`,
    `## Release brief (the owner wrote it; implement all of it)\nFile: ${input.briefPath}\n\n${input.brief.trim()}`,
    input.answers?.trim()
      ? `## Owner's answers to questions about the brief\n\n${input.answers.trim()}`
      : "## Owner's answers\n\nNone yet.",
    '## ' + frameText(input.brief, { protectedPaths: input.repo.protectedPaths }),
    `## Checks\nWhen you end your turn, an independent release review checks your branch (base..HEAD) against the brief, and the full run of these gates of the repository runs on your HEAD at the same time; a failing gate is a blocking finding. Run them yourself before you finish:\n${gatesText(input.repo) || '- (the policy names no gates)'}`,
    '## Defect classes\n' + AGENT_DEFECT_CLASSES_TEXT,
    [
      '## How to finish',
      `- Commit your work on this branch when you consider the brief done (git add, git commit). Do not switch branches, rebase onto other branches, rewrite history or push. Uncommitted changes are committed by the harness when your turn ends.`,
      `- Blocking findings of the release review come back to this same session as one message; fix them, commit and end your turn again. There are at most ${input.maxRounds} review rounds before the owner decides.`,
      '- ' + QUESTION_RULE,
    ].join('\n'),
  ].join('\n\n');
}

const findingText = (f: CodeReviewRecord['findings'][number]) =>
  `[${f.id.slice(0, 8)}]${f.rule ? ` (${f.rule})` : ''}${f.path ? ` ${f.path}${f.line ? `:${f.line}` : ''}` : ''} — ${f.message.trim()}`;

/**
 * Пункт списка исправлений: находка или группа одной причины (alpha.86,
 * поток agent) — одна находка со всеми связанными местами.
 */
const groupLine = (
  g: { rootCause?: string; members: CodeReviewRecord['findings'] },
  i: number,
): string =>
  g.rootCause && g.members.length > 1
    ? `${i + 1}. One root cause: ${g.rootCause}, introduced by this release, is named by ${g.members.length} findings of this round (checks and gates below). Fix the cause once (often by changing the approach that introduced ${g.rootCause}), then make sure every related place below is resolved:\n` +
      g.members.map((f) => `   - ${findingText(f)}`).join('\n')
    : `${i + 1}. ${findingText(g.members[0]!)}`;

/** Предел списка находок в сообщении исправлений. */
const FIX_LIMIT = 120_000;

/**
 * Правило сообщения исправлений с провалом gate полного прогона или прохода
 * в чистом окружении (alpha.87, A1): журнал — до правки кода; переменные
 * окружения прогона gates наследуют процессы, которые запускают тесты. Имена
 * этих переменных (`gatesRun.envNames`) идут следом один раз.
 */
export const GATE_LOGS_TEXT =
  "Failed gates: each gate finding names its log (and test report). Open the log before changing code; the gates' environment variables are inherited by processes your tests spawn (a test that starts its own service must not pass them on unless it means to), so your own run without them can pass while the gate fails.";

/**
 * Правило сообщения исправлений, когда провалился только проход в чистом
 * окружении (alpha.87): журнал — до правки кода; gate шёл без переменных
 * своего окружения, и свой прогон с ними может пройти там, где gate падает.
 */
export const CLEAN_ENV_LOGS_TEXT =
  'Failed gates in a clean environment: each finding names its log (and test report). Open the log before changing code; the gate ran without the variables of your own environment (only what the policy declares), so your own run with them can pass while the gate fails.';

/**
 * Объём исправления (alpha.88, P22b-3): наименьшая правка, которая снимает
 * находку. Без правила одна находка о повторной загрузке превратилась в новую
 * таблицу, миграцию и журнал на 12 файлов — ход втрое длиннее обычного.
 */
export const MINIMAL_FIX_TEXT =
  'Close each finding with the smallest change that removes the defect. Do not redesign the feature and do not add tables, migrations, storage or other new mechanisms unless the finding cannot be closed otherwise; if you do, say in your final message why the smaller fix was not enough. For findings grouped under one root cause, the smallest change is the one that removes that cause.';

/**
 * Сообщение исправлений раунда (Z4): блокирующие находки одним сообщением,
 * правила «настройку — во все места» и «тот же класс — везде», рамки
 * постановки заново. Неблокирующие замечания агенту не уходят.
 */
export function fixMessage(
  record: CodeReviewRecord,
  brief: string,
  options: { continued?: boolean; protectedPaths?: readonly string[] } = {},
): string {
  const open = openBlocking(record);
  const findings = groupedBlocking(open);
  const fullGateFailed = open.some((f) => f.rule?.startsWith(GATE_RULE_PREFIX));
  const gateFailed = fullGateFailed || open.some((f) => f.rule?.startsWith(CLEAN_ENV_RULE_PREFIX));
  const envNames = fullGateFailed ? (record.gatesRun?.envNames ?? []) : [];
  const list = findings.length
    ? findings.map(groupLine).join('\n')
    : `1. The round was not approved: ${record.summary.trim()}`;
  return [
    options.continued
      ? `The owner decided to continue the release after review round ${record.round}: fix its findings once more.`
      : '',
    `Release review round ${record.round} (on ${record.head.slice(0, 12)}) found ${findings.length || 1} blocking defect${(findings.length || 1) === 1 ? '' : 's'} in your branch. Fix each of them on this branch and commit; the next round checks every one of them again, with the full gates.`,
    fullGateFailed ? GATE_LOGS_TEXT : gateFailed ? CLEAN_ENV_LOGS_TEXT : '',
    envNames.length ? gateEnvNamesLine(envNames) : '',
    MINIMAL_FIX_TEXT,
    RELEASE_FIX_SETTING_TEXT,
    PAIR_SAME_CLASS_TEXT,
    AGENT_DEFECT_CLASSES_TEXT,
    frameText(brief, { excerpt: true, protectedPaths: options.protectedPaths }),
    'Findings:\n' + (list.length > FIX_LIMIT ? list.slice(0, FIX_LIMIT) + '\n[list cut]' : list),
    QUESTION_RULE,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Сообщение с ответом владельца на вопрос агента (Z5). */
export function answerMessage(
  question: string,
  answer: string,
  brief: string,
  protectedPaths?: readonly string[],
): string {
  return [
    `The owner answered your question.\nQuestion: ${question.trim()}\nAnswer: ${answer.trim()}`,
    'Continue the brief with this answer and commit when you consider it done.',
    frameText(brief, { excerpt: true, protectedPaths }),
    QUESTION_RULE,
  ].join('\n\n');
}

/** Сводка для новой сессии вместо утраченной: всё, что знала прежняя. */
export function restartPrompt(first: string, pending?: string): string {
  return [
    first,
    '## Note\nAn earlier session of this release was lost. Your branch already holds its commits: read `git log` and the diff from the base before you continue.',
    pending ? '## What to do now\n' + pending : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Вопрос агента владельцу: последний блок `harness-question` текста. */
export interface ParsedQuestion {
  question: string;
  options?: { id: string; label: string }[];
  recommended?: string;
}

/**
 * Разобрать вопрос из последнего сообщения хода (Z5): последний блок
 * ```harness-question … ```. JSON с полем `question` — вопрос и варианты;
 * не JSON — весь текст блока вопросом. Нет блока или пустой — undefined.
 */
export function parseQuestion(text: string | undefined): ParsedQuestion | undefined {
  if (!text) return undefined;
  const re = new RegExp('```' + QUESTION_FENCE + '[^\\n]*\\n([\\s\\S]*?)```', 'g');
  let last: string | undefined;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m[1];
  const body = last?.trim();
  if (!body) return undefined;
  try {
    const value = JSON.parse(body) as {
      question?: unknown;
      options?: unknown;
      recommended?: unknown;
    };
    if (typeof value.question !== 'string' || !value.question.trim())
      throw new Error('no question');
    const options = Array.isArray(value.options)
      ? value.options
          .flatMap((o: unknown) => {
            const x = o as { id?: unknown; label?: unknown };
            return typeof x?.id === 'string' && typeof x?.label === 'string' && x.id && x.label
              ? [{ id: x.id.slice(0, 40), label: x.label.slice(0, 500) }]
              : [];
          })
          .slice(0, 10)
      : [];
    return {
      question: value.question.trim().slice(0, 4000),
      ...(options.length ? { options } : {}),
      ...(typeof value.recommended === 'string' && value.recommended
        ? { recommended: value.recommended.slice(0, 40) }
        : {}),
    };
  } catch {
    return { question: body.slice(0, 4000) };
  }
}

/* ------------------------------------------------------------------ */
/* Решение после раунда                                                */
/* ------------------------------------------------------------------ */

export type AgentRoundDecision =
  | { kind: 'done' }
  | { kind: 'fix'; continued: boolean }
  | { kind: 'owner'; stop: 'round-cap' | 'not-converging'; reason: string }
  | { kind: 'refused'; reason: string };

/**
 * Раунды цикла, отказанные только по окружению или инструменту (`refused`,
 * ревью R2-N7), кроме `except`: в предел раундов `release.maxRounds` они не
 * входят — повтор после исправления окружения раунд не тратит.
 */
export const refusedRounds = (loop: Pick<AgentLoop, 'rounds'>, except?: string) =>
  new Set(
    loop.rounds
      .filter((r) => r.decision === 'refused' && r.recordId !== except)
      .map((r) => r.recordId),
  ).size;

/**
 * Решение драйвера после раунда ревью выпуска (Z4): одобренный раунд без
 * открытых блокирующих находок — выпуск готов (Z-D3); иначе исправления той
 * же сессии, если владелец продолжил после этого раунда или не исчерпан
 * предел раундов и раунд не принёс больше новых блокирующих находок, чем
 * закрыл (правило pair, `roundBalance`); иначе — владельцу. Все провалы
 * gates — окружение или инструмент — отказ (`refused`, выход 21).
 */
export function agentRoundDecision(
  record: CodeReviewRecord,
  previous: CodeReviewRecord | undefined,
  cap: number,
  continued: boolean,
): AgentRoundDecision {
  const open = openBlocking(record);
  if (record.approved && !open.length) return { kind: 'done' };
  // Правило pair (ревью B-S4): каждый провал gate — окружение или
  // инструмент; агент его не исправит — отказ NOT_READY (выход 21).
  const gates = open.filter(
    (f) => f.rule?.startsWith(GATE_RULE_PREFIX) || f.rule?.startsWith(CLEAN_ENV_RULE_PREFIX),
  );
  if (gates.length && gates.every((f) => environmentGateFinding(record.subject, f)))
    return {
      kind: 'refused',
      reason: `NOT_READY: раунд ревью выпуска ${record.round}: провалы gates только по окружению или инструменту (${gates.map((f) => f.rule).join(', ')}) — агент их не исправит; исправьте окружение или определение gate и повторите harness agent drive (раунд ревью повторится; этот раунд в предел release.maxRounds не входит)`,
    };
  if (continued) return { kind: 'fix', continued: true };
  if (record.round >= cap)
    return {
      kind: 'owner',
      stop: 'round-cap',
      reason: `предел раундов ревью выпуска исчерпан: раунд ${record.round} из ${cap} (release.maxRounds) оставил ${groupedBlocking(open).length} блокирующих находок — решите: ещё один раунд исправлений — тот же harness agent drive с флагом --continue-round; больше раундов — поднять release.maxRounds; или принять ограничения, или изменить постановку`,
    };
  const balance = roundBalance(record, previous, { rootCauses: true });
  if (record.round > 1 && balance.added > balance.closed)
    return {
      kind: 'owner',
      stop: 'not-converging',
      reason: `раунд ревью выпуска ${record.round} принёс больше новых блокирующих находок (${balance.added}), чем закрыл (${balance.closed}): исправления не сходятся — решите: продолжить — тот же harness agent drive с флагом --continue-round; или принять ограничения, или изменить постановку`,
    };
  return { kind: 'fix', continued: false };
}

/* ------------------------------------------------------------------ */
/* Вид и замеры                                                        */
/* ------------------------------------------------------------------ */

/** Состояние цикла для status и панели (Z7). */
export function agentLoopView(
  loop: AgentLoop,
  policy: Pick<ExecutionPolicy, 'release'>,
  running: boolean,
): AgentLoopView {
  const last = loop.rounds.at(-1);
  const round = last?.round ?? 0;
  const maxRounds = agentReleaseRounds(policy);
  const question = loop.phase === 'owner' ? loop.questions.findLast((q) => !q.answer) : undefined;
  const findings = last ? `, блокирующих находок ${last.blocking}` : '';
  const line =
    loop.phase === 'done'
      ? `Выпуск готов: раунд ${round} одобрен, ${loop.done?.targetRef ?? 'цель'} продвинута до ${loop.done?.head.slice(0, 12) ?? '?'}.`
      : loop.phase === 'owner'
        ? question
          ? `Ждёт владельца: вопрос агента ${question.id} — ответ: harness agent drive … --answer "<текст>" (или правка файла ответов).`
          : `Ждёт владельца: ${loop.stop?.reason ?? 'решение'}`
        : loop.phase === 'review'
          ? running
            ? `Идёт ревью выпуска: раунд ${round + 1} из ${maxRounds}.`
            : `Ревью выпуска раунда ${round + 1} не закончено: драйвер не идёт — перезапустите harness agent drive.`
          : running
            ? `Пишет агент${round ? ` (исправления раунда ${round}${findings})` : ''}.`
            : `Ход агента не закончен: драйвер не идёт — перезапустите harness agent drive${round ? ` (раунд ${round}${findings})` : ''}.`;
  return {
    id: loop.id,
    state: loop.phase,
    running: running && loop.phase !== 'done' && loop.phase !== 'owner',
    round,
    maxRounds,
    ...(last ? { blocking: last.blocking } : {}),
    branch: loop.branch,
    ...(question ? { question: { id: question.id, text: question.question.slice(0, 2000) } } : {}),
    updatedAt: loop.updatedAt,
    line: line.slice(0, 500),
  };
}

/** Последний цикл каталога состояния для status и представления; нет — undefined. */
export function latestLoopView(
  stateDir: string,
  policy: Pick<ExecutionPolicy, 'release'>,
): AgentLoopView | undefined {
  const loop = listLoops(stateDir)[0];
  return loop ? agentLoopView(loop, policy, driveRunning(stateDir, loop.id)) : undefined;
}

const minutes = (ms: number) => Math.round((ms / 60_000) * 100) / 100;

export const emptyTokens = (): AgentTokens => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  usd: null,
  calls: 0,
  complete: true,
});

/** Прибавить расход вызова (`Usage` runtime) к итогу роли. */
export function addUsage(total: AgentTokens, usage: Usage | undefined): AgentTokens {
  const sum = (a: number | null, b: number | null | undefined) =>
    a === null || b === null || b === undefined ? null : a + b;
  return {
    inputTokens: sum(total.inputTokens, usage?.inputTokens),
    outputTokens: sum(total.outputTokens, usage?.outputTokens),
    cacheReadTokens: sum(total.cacheReadTokens, usage?.cacheReadTokens),
    usd:
      usage?.reportedUsd === null || usage?.reportedUsd === undefined
        ? total.usd
        : (total.usd ?? 0) + usage.reportedUsd,
    calls: total.calls + 1,
    complete: total.complete && !!usage?.complete,
  };
}

/** Сложить итоги двух ролей/раундов. */
export function addTokens(a: AgentTokens, b: AgentTokens): AgentTokens {
  const sum = (x: number | null, y: number | null) => (x === null || y === null ? null : x + y);
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    cacheReadTokens: sum(a.cacheReadTokens, b.cacheReadTokens),
    usd: a.usd === null && b.usd === null ? null : (a.usd ?? 0) + (b.usd ?? 0),
    calls: a.calls + b.calls,
    complete: a.complete && b.complete,
  };
}

/**
 * Расход каждого хода сверх прежнего хода той же сессии (alpha.86, A5):
 * продолжение сессии codex (`exec resume`) сообщает накопленный итог сессии,
 * а не расход хода — сумма ходов считала первый ход столько раз, сколько
 * было продолжений. Вычитается последний итог той же сессии; итог меньше
 * прежнего хотя бы по одному счётчику — не накопленный, берётся как есть.
 * Ход без числа токенов прежний итог не меняет. Ход записи alpha.87 с
 * `sessionUsage` уже хранит прирост в `usage` и берётся как есть; записи
 * прежних версий (только `usage`) читаются как раньше.
 *
 * Только codex (`source: 'codex-turn-events'`): накопление
 * подтверждено реальными потоками codex. Итог claude (`result.usage`) считается
 * расходом одного вызова и берётся как есть, пока поток `claude -p --resume`
 * не записан и не проверен тестом.
 */
export function turnUsageIncrements(
  turns: readonly (Pick<AgentLoop['turns'][number], 'resumed' | 'sessionId' | 'usage'> & {
    sessionUsage?: Usage | undefined;
  })[],
): (Usage | undefined)[] {
  const last = new Map<string, Usage>();
  const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;
  return turns.map((t) => {
    // Запись alpha.87 (A4): `usage` — уже прирост, итог сессии — в
    // `sessionUsage`; он же — прежний итог для следующего хода сессии.
    if (t.sessionUsage) {
      if (t.sessionId && t.sessionUsage.inputTokens !== null) last.set(t.sessionId, t.sessionUsage);
      return t.usage;
    }
    const usage = t.usage;
    if (!usage) return undefined;
    if (usage.source !== 'codex-turn-events') return usage;
    const prev = t.resumed && t.sessionId ? last.get(t.sessionId) : undefined;
    if (t.sessionId && usage.inputTokens !== null) last.set(t.sessionId, usage);
    if (!prev) return usage;
    const grows = keys.every((k) => {
      const a = prev[k];
      const b = usage[k];
      return a === null || b === null || b >= a;
    });
    const usdGrows =
      prev.reportedUsd === null ||
      usage.reportedUsd === null ||
      usage.reportedUsd >= prev.reportedUsd;
    if (!grows || !usdGrows) return usage;
    const minus = (a: number | null, b: number | null) => (a === null || b === null ? a : a - b);
    return {
      ...usage,
      inputTokens: minus(usage.inputTokens, prev.inputTokens),
      outputTokens: minus(usage.outputTokens, prev.outputTokens),
      cacheReadTokens: minus(usage.cacheReadTokens, prev.cacheReadTokens),
      cacheWriteTokens: minus(usage.cacheWriteTokens, prev.cacheWriteTokens),
      reportedUsd:
        usage.reportedUsd === null || prev.reportedUsd === null
          ? usage.reportedUsd
          : Math.max(0, Math.round((usage.reportedUsd - prev.reportedUsd) * 1e9) / 1e9),
    };
  });
}

/**
 * Модель из команды хода (alpha.86, A5): `--model X`, `--model=X`, `-m X`
 * или настройка codex `-c model="X"`; нет — `null`. Поток codex `--json`
 * модель не называет, и без этого `turns[].model` оставался пустым.
 */
export function argvModel(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = argv[i + 1];
    if ((a === '--model' || a === '-m') && next && !next.startsWith('-')) return next.slice(0, 200);
    if (a.startsWith('--model=') && a.length > 8) return a.slice(8, 208);
    if (a === '-c' && next) {
      const m = /^model\s*=\s*"?([^"]+)"?$/.exec(next.trim());
      if (m) return m[1]!.slice(0, 200);
    }
  }
  return null;
}

/** Замеры цикла (Z8): минуты ходов агента, раундов ревью и gates, ожидания владельца, токены. */
export function agentTimings(loop: AgentLoop, now = Date.now()): AgentTimings {
  const turnMs = (t: AgentLoop['turns'][number]) =>
    t.ms ?? (t.endedAt ? Date.parse(t.endedAt) - Date.parse(t.startedAt) : 0);
  const agentMs = loop.turns.reduce((s, t) => s + turnMs(t), 0);
  const reviewMs = loop.rounds.reduce((s, r) => s + r.ms, 0);
  const waitMs = loop.waits.reduce(
    (s, w) => s + ((w.to ? Date.parse(w.to) : now) - Date.parse(w.from)),
    0,
  );
  const end = loop.done ? Date.parse(loop.done.at) : now;
  return {
    turns: loop.turns.map((t) => ({ n: t.n, kind: t.kind, minutes: minutes(turnMs(t)) })),
    rounds: loop.rounds.map((r) => ({
      round: r.round,
      minutes: minutes(r.ms),
      ...(r.reviewMs !== undefined ? { reviewMinutes: minutes(r.reviewMs) } : {}),
      ...(r.gatesMs !== undefined ? { gatesMinutes: minutes(r.gatesMs) } : {}),
    })),
    agentMinutes: minutes(agentMs),
    reviewMinutes: minutes(reviewMs),
    ownerWaitMinutes: minutes(Math.max(0, waitMs)),
    wallMinutes: minutes(Math.max(0, end - Date.parse(loop.createdAt))),
    tokens: (() => {
      const refused = (loop.refused ?? []).reduce(
        (s, r) => (r.reviewer ? addTokens(s, r.reviewer) : s),
        emptyTokens(),
      );
      return {
        agent: turnUsageIncrements(loop.turns).reduce(
          (s, u) => (u ? addUsage(s, u) : s),
          emptyTokens(),
        ),
        reviewer: loop.rounds.reduce(
          (s, r) => (r.reviewer ? addTokens(s, r.reviewer) : s),
          refused,
        ),
        ...(loop.refused?.length ? { reviewerRefused: refused } : {}),
      };
    })(),
  };
}

/* ------------------------------------------------------------------ */
/* Команда агента                                                      */
/* ------------------------------------------------------------------ */

/**
 * Команда агента по умолчанию — writer роли политики (Z-D1): обычная сессия
 * CLI без песочницы runtime (как у разработчика в терминале), prompt — на
 * stdin, события — JSON в stdout.
 */
export function defaultAgentArgv(binding: RuntimeBinding, executable?: string): string[] {
  if (binding.runtime === 'codex')
    return [
      executable ?? 'codex',
      'exec',
      '--json',
      '-c',
      'approval_policy="never"',
      '--sandbox',
      'danger-full-access',
      ...(binding.model ? ['--model', binding.model] : []),
      ...(binding.effort ? ['-c', `model_reasoning_effort="${binding.effort}"`] : []),
      '-',
    ];
  return [
    executable ?? 'claude',
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'bypassPermissions',
    ...(binding.model ? ['--model', binding.model] : []),
  ];
}

/**
 * Команда хода: новая сессия или продолжение той же (`resume`). codex —
 * `exec resume <id>` после `exec` (режим песочницы — настройкой, как у
 * продолжения writer: `exec resume` не знает `--sandbox`); claude — свой ID
 * новой сессии (`--session-id`) или `--resume <id>`.
 */
export function agentTurnArgv(
  runtime: 'codex' | 'claude',
  argv: readonly string[],
  session: { resume: string } | { fresh?: string },
): string[] {
  if (runtime === 'claude')
    return 'resume' in session
      ? [...argv, '--resume', session.resume]
      : session.fresh
        ? [...argv, '--session-id', session.fresh]
        : [...argv];
  if (!('resume' in session)) return [...argv];
  const exec = argv.indexOf('exec');
  if (exec < 0) return [...argv, 'resume', session.resume];
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (i > exec && argv[i] === '--sandbox' && i + 1 < argv.length) {
      out.push('-c', `sandbox_mode="${argv[++i]}"`);
      continue;
    }
    out.push(argv[i]!);
    if (i === exec) out.push('resume', session.resume);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Граница путей                                                       */
/* ------------------------------------------------------------------ */

/** Путь `child` внутри `root` (или равен ему). */
export const within = (root: string, child: string) => {
  const rel = relative(root, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
};

/** Каталог журналов хода. */
export const turnLogDir = (stateDir: string, id: string, n: number) =>
  join(loopDir(stateDir, id), 'turns', String(n));

/** Размер файла или 0. */
export const fileSize = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** Разделитель путей для проверок границы (тесты). */
export const PATH_SEP = sep;
