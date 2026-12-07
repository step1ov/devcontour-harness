// Поток agent (0.1.0-alpha.85): одна обычная сессия агента пишет весь выпуск
// по одной постановке, harness только ревьюирует. Запись цикла
// (`<state>/agent/<id>/loop.json`) — состояние драйвера `harness agent drive`:
// ветка и рабочее дерево агента, сессия, ходы агента, раунды ревью выпуска,
// вопросы владельцу и итог. Это файл каталога состояния, а не запись базы
// движка: ни работ, ни попыток у потока нет.

import { z } from 'zod';
import { usageSchema } from './execution.ts';
import { digestSchema, gitShaSchema, idSchema, isoTimeSchema } from './primitives.ts';

/** Версия записи цикла agent. */
export const AGENT_LOOP_VERSION = 1 as const;

/** Предел раундов ревью выпуска потока agent по умолчанию (решение владельца Z-D2). */
export const AGENT_RELEASE_ROUNDS = 3;

/** Действующий предел раундов потока agent: `release.maxRounds`, иначе 3 (у pair умолчание своё — 4). */
export const agentReleaseRounds = (policy: {
  release?: { maxRounds?: number | undefined } | undefined;
}): number => policy.release?.maxRounds ?? AGENT_RELEASE_ROUNDS;

const fileRefSchema = z.strictObject({
  path: z.string().min(1).max(4000),
  sha256: digestSchema,
  bytes: z.number().int().nonnegative(),
});

/** Ход агента: первый запрос, исправления раунда, ответ владельца, продолжение. */
export const agentTurnSchema = z.strictObject({
  n: z.number().int().positive(),
  kind: z.enum(['start', 'fix', 'answer', 'continue', 'restart']),
  startedAt: isoTimeSchema,
  endedAt: isoTimeSchema.optional(),
  ms: z.number().int().nonnegative().optional(),
  /** Код выхода процесса агента (`null` — снят сигналом). */
  exitCode: z.number().int().nullable().optional(),
  /** Продолжение той же сессии (`resume`), а не новая. */
  resumed: z.boolean(),
  sessionId: z.string().min(1).max(200).optional(),
  /** HEAD ветки агента после хода. */
  head: gitShaSchema.optional(),
  /** Агент оставил незакоммиченные изменения: harness закоммитил их сам. */
  autoCommit: gitShaSchema.optional(),
  timedOut: z.literal(true).optional(),
  /**
   * Расход этого хода (alpha.87, A4): прирост — та же цифра, что в замерах.
   * Запись прежней версии без `sessionUsage` хранит здесь то, что сообщил
   * runtime (у продолжения codex — накопленный итог сессии); замеры выводят
   * прирост сами.
   */
  usage: usageSchema.optional(),
  /**
   * Накопленный итог сессии после хода, как его сообщил runtime (alpha.87):
   * только у runtime, сообщающего итог сессии (codex `exec resume`).
   */
  sessionUsage: usageSchema.optional(),
  model: z.string().max(200).nullable().optional(),
  /** Каталог журналов хода (prompt, stdout, stderr). */
  log: z.string().max(4000),
  /** Ход закончился вопросом владельцу (ID вопроса). */
  question: z.string().max(100).optional(),
  error: z.string().max(2000).optional(),
});
export type AgentTurn = z.infer<typeof agentTurnSchema>;

const tokensSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cacheReadTokens: z.number().int().nonnegative().nullable(),
  usd: z.number().nonnegative().nullable(),
  calls: z.number().int().nonnegative(),
  complete: z.boolean(),
});
export type AgentTokens = z.infer<typeof tokensSchema>;

/** Раунд ревью выпуска на HEAD ветки агента. */
export const agentRoundSchema = z.strictObject({
  round: z.number().int().positive(),
  /** Запись `code-reviews` (kind release). */
  recordId: z.string().min(1).max(200),
  subject: digestSchema,
  head: gitShaSchema,
  startedAt: isoTimeSchema,
  endedAt: isoTimeSchema,
  /** Стена раунда (полный прогон gates и проходы reviewer параллельно). */
  ms: z.number().int().nonnegative(),
  reviewMs: z.number().int().nonnegative().optional(),
  gatesMs: z.number().int().nonnegative().optional(),
  approved: z.boolean(),
  /** Открытые блокирующие находки раунда (с находками controller о gates). */
  blocking: z.number().int().nonnegative(),
  /** Неблокирующие замечания: только записаны, агенту не уходят. */
  notes: z.number().int().nonnegative(),
  /** Баланс раунда: новые и закрытые блокирующие находки. */
  added: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  /** Что решил драйвер: выпуск готов, исправления агенту, остановка владельцу. */
  /** `refused` — все провалы gates — окружение или инструмент (выход 21). */
  decision: z.enum(['done', 'fix', 'owner', 'refused']),
  /** Расход reviewer раунда (вызовы `code-reviews` этого предмета). */
  reviewer: tokensSchema.optional(),
});
export type AgentRound = z.infer<typeof agentRoundSchema>;

/** Вопрос агента владельцу (блок `harness-question` в последнем сообщении хода). */
export const agentQuestionSchema = z.strictObject({
  id: z.string().regex(/^AQ-[a-f0-9]{12}$/),
  question: z.string().min(1).max(4000),
  options: z
    .array(z.strictObject({ id: z.string().min(1).max(40), label: z.string().min(1).max(500) }))
    .max(10)
    .optional(),
  recommended: z.string().min(1).max(40).optional(),
  at: isoTimeSchema,
  turn: z.number().int().positive(),
  /** Digest файла ответов владельца в момент вопроса: его правка — ответ. */
  answersSha: digestSchema.optional(),
  answer: z
    .strictObject({
      text: z.string().min(1).max(20000),
      at: isoTimeSchema,
      via: z.enum(['answer-flag', 'owner-answers-file']),
    })
    .optional(),
});
export type AgentQuestion = z.infer<typeof agentQuestionSchema>;

/** Фазы цикла: ход агента, ревью, ждёт владельца, готово. */
export const agentPhases = ['agent', 'review', 'owner', 'done'] as const;

export const agentLoopSchema = z.strictObject({
  version: z.literal(AGENT_LOOP_VERSION),
  id: z.string().regex(/^[a-f0-9]{12}$/),
  repositoryId: idSchema,
  runtime: z.enum(['codex', 'claude']),
  brief: fileRefSchema,
  answers: fileRefSchema.optional(),
  /** Digest файла ответов, который уже видела сессия агента: другой — новый текст уходит следующим сообщением. */
  answersSent: digestSchema.optional(),
  /** База выпуска: SHA, от которого создана ветка, и как её назвали. */
  base: gitShaSchema,
  baseRef: z.string().min(1).max(500),
  branch: z.string().min(1).max(300),
  worktree: z.string().min(1).max(4000),
  phase: z.enum(agentPhases),
  /** Почему цикл ждёт владельца (фаза `owner`). */
  stop: z
    .strictObject({
      kind: z.enum(['question', 'round-cap', 'not-converging', 'target-moved']),
      reason: z.string().max(4000),
      at: isoTimeSchema,
      recordId: z.string().max(200).optional(),
    })
    .optional(),
  /** Сессия агента (ID runtime): каждый следующий ход продолжает её. */
  session: z.string().min(1).max(200).optional(),
  /** Сообщение следующего хода агента (исправления, ответ, продолжение). */
  pending: z
    .strictObject({
      kind: z.enum(['fix', 'answer', 'continue']),
      message: z.string().max(200000),
    })
    .optional(),
  turns: z.array(agentTurnSchema).max(500),
  rounds: z.array(agentRoundSchema).max(200),
  questions: z.array(agentQuestionSchema).max(100),
  /**
   * Ревью выпуска, не давшие раунда (alpha.86, A5): отказ окружения или
   * инструмента (выход 21). Раундом не считаются, но расход reviewer этих
   * попыток входит в итог reviewer замеров и назван отдельно.
   */
  refused: z
    .array(
      z.strictObject({
        head: gitShaSchema,
        startedAt: isoTimeSchema,
        endedAt: isoTimeSchema,
        ms: z.number().int().nonnegative(),
        reason: z.string().max(2000),
        reviewer: tokensSchema.optional(),
      }),
    )
    .max(200)
    .optional(),
  /** Раунды (ID записей), после которых владелец продолжил (`--continue-round`). */
  continued: z.array(z.string().min(1).max(200)).max(100),
  /** Ожидание владельца: начало и конец каждого (минуты в замерах). */
  waits: z
    .array(
      z.strictObject({
        kind: z.enum(['question', 'round-cap', 'not-converging', 'target-moved']),
        from: isoTimeSchema,
        to: isoTimeSchema.optional(),
      }),
    )
    .max(200),
  done: z
    .strictObject({
      at: isoTimeSchema,
      head: gitShaSchema,
      targetRef: z.string().min(1).max(500),
      from: gitShaSchema,
      recordId: z.string().min(1).max(200),
    })
    .optional(),
  /** Сняты ли стеки compose рабочего дерева при последнем выходе драйвера. */
  teardown: z
    .strictObject({
      at: isoTimeSchema,
      projects: z.array(z.string().max(200)).max(100),
      note: z.string().max(500).optional(),
    })
    .optional(),
  createdAt: isoTimeSchema,
  updatedAt: isoTimeSchema,
});
export type AgentLoop = z.infer<typeof agentLoopSchema>;

/** Состояние цикла простыми словами для status и представления оператора. */
export const agentLoopViewSchema = z.strictObject({
  id: z.string().min(1).max(40),
  /** `agent` — пишет агент; `review` — ревью раунда; `owner` — ждёт владельца; `done` — выпуск готов. */
  state: z.enum(agentPhases),
  /** Идёт ли драйвер `agent drive` сейчас. */
  running: z.boolean(),
  round: z.number().int().nonnegative(),
  maxRounds: z.number().int().positive(),
  /** Блокирующие находки последнего раунда. */
  blocking: z.number().int().nonnegative().optional(),
  branch: z.string().min(1).max(300),
  question: z
    .strictObject({ id: z.string().min(1).max(40), text: z.string().min(1).max(2000) })
    .optional(),
  updatedAt: isoTimeSchema,
  line: z.string().min(1).max(500),
});
export type AgentLoopView = z.infer<typeof agentLoopViewSchema>;

/** Замеры цикла (Z8): по ходам агента и раундам ревью, ожидания владельца, расход по ролям. */
export const agentTimingsSchema = z.strictObject({
  turns: z.array(
    z.strictObject({
      n: z.number().int().positive(),
      kind: agentTurnSchema.shape.kind,
      minutes: z.number().nonnegative(),
    }),
  ),
  rounds: z.array(
    z.strictObject({
      round: z.number().int().positive(),
      minutes: z.number().nonnegative(),
      reviewMinutes: z.number().nonnegative().optional(),
      gatesMinutes: z.number().nonnegative().optional(),
    }),
  ),
  agentMinutes: z.number().nonnegative(),
  reviewMinutes: z.number().nonnegative(),
  ownerWaitMinutes: z.number().nonnegative(),
  /** От создания цикла до итога (или до сейчас). */
  wallMinutes: z.number().nonnegative(),
  /**
   * Расход по ролям. `agent` — приросты ходов (alpha.86, A5: продолжение
   * сессии сообщает накопленный итог, прежний итог той же сессии вычитается);
   * `reviewer` — раунды и ревью, не давшие раунда; `reviewerRefused` — только
   * последние (нет — таких не было).
   */
  tokens: z.strictObject({
    agent: tokensSchema,
    reviewer: tokensSchema,
    reviewerRefused: tokensSchema.optional(),
  }),
});
export type AgentTimings = z.infer<typeof agentTimingsSchema>;

/** Данные `harness agent drive`. */
export const agentDriveDataSchema = z.strictObject({
  outcome: z.enum(['release-done', 'owner', 'no-progress', 'agent-error', 'aborted']),
  message: z.string().max(4000),
  loop: agentLoopViewSchema,
  /** Файл записи цикла в каталоге состояния. */
  record: z.string().min(1).max(4000),
  question: agentQuestionSchema.optional(),
  /** Блокирующие находки последнего раунда (до 50): ID, правило, место, текст. */
  findings: z
    .array(
      z.strictObject({
        id: z.string().max(200),
        rule: z.string().max(300).optional(),
        path: z.string().max(1000).optional(),
        message: z.string().max(2000),
      }),
    )
    .max(50)
    .optional(),
  done: agentLoopSchema.shape.done,
  timings: agentTimingsSchema,
  teardown: agentLoopSchema.shape.teardown,
});
export type AgentDriveData = z.infer<typeof agentDriveDataSchema>;
