import { z } from 'zod';
import { reviewPassesRecordSchema } from './review-passes.ts';
import {
  authorSchema,
  digestSchema,
  gitShaSchema,
  idSchema,
  isoTimeSchema,
  runtimeNameSchema,
} from './primitives.ts';
import { reviewFindingSchema } from './review.ts';

/**
 * Gates, исполненные `harness gates --sha` на проверяемом коммите: итог,
 * найденный в каталоге состояния (`gates-at/<id>/result.json`). Это
 * наблюдение controller, приложенное к ревью, а не новое исполнение.
 */
export const codeReviewGatesSchema = z.strictObject({
  /** ID проверки `harness gates` (каталог `gates-at/<id>`). */
  id: z.string().min(1).max(200),
  sha: gitShaSchema,
  passed: z.boolean(),
  /** Время записи итога проверки. */
  at: isoTimeSchema,
  gates: z
    .array(
      z.strictObject({
        gate: z.string().min(1).max(200),
        status: z.enum(['passed', 'failed', 'cancelled', 'not-run', 'skipped', 'skipped-covered']),
      }),
    )
    .max(200),
  logs: z.string().max(1000),
});
export type CodeReviewGates = z.infer<typeof codeReviewGatesSchema>;

/**
 * Повторы упавших шагов lifecycle setup/ready прогона (alpha.86, A2): шаг,
 * режим (`per-service` — сборка compose по одной службе), службы, прошёл ли
 * повтор и причина первого провала.
 */
const setupRetriesSchema = z
  .array(
    z.strictObject({
      stage: z.string().min(1).max(40),
      step: z.string().min(1).max(200),
      mode: z.enum(['repeat', 'per-service']),
      services: z.array(z.string().min(1).max(200)).max(50).optional(),
      ok: z.boolean(),
      first: z.string().max(1000),
    }),
  )
  .max(20)
  .optional();

/**
 * Технический обзор уже написанной ветки (`harness review-code`): reviewer
 * читает diff `mergeBase..head` в отдельном рабочем дереве на `head`, только
 * чтение. Запись — наблюдение, а не приёмка: `acceptance` всегда `false`,
 * target ref не меняется, поручений и попыток нет. Поля находок и reviewer —
 * те же, что у раунда ревью плана и контракта (`reviewRecordSchema`).
 *
 * `kind: release` (alpha.69, P7-6) — ревью выпуска (`harness review-release`):
 * та же запись в той же коллекции, предмет — репозиторий, роль и база
 * выпуска; head — принятая цель, в запросе ещё договор выпуска (`contextDigest`).
 */
export const codeReviewRecordSchema = z.strictObject({
  id: z.string().min(1).max(200),
  kind: z.enum(['code', 'release']),
  /** Запись ревью ветки не принимает работу: приёмку даёт только `harness run`. */
  acceptance: z.literal(false),
  /**
   * Предмет обзора: репозиторий, роль и названные ref (`digestOf`). Повтор по
   * тем же ref — следующий раунд: reviewer называет состояние прежних
   * открытых находок, как в ревью плана.
   */
  subject: digestSchema,
  repositoryId: idSchema,
  /** Роль, правило ревью кода которой выбрало reviewer. */
  role: idSchema,
  /** Названные ref (как переданы) и их SHA. */
  refs: z.strictObject({ base: z.string().min(1).max(500), head: z.string().min(1).max(500) }),
  base: gitShaSchema,
  head: gitShaSchema,
  /** Общий предок base и head: diff обзора — `mergeBase..head`. */
  mergeBase: gitShaSchema,
  /** Изменённые пути diff (не больше 500; `filesTotal` — всего). */
  files: z.array(z.string().max(1000)).max(500),
  filesTotal: z.number().int().nonnegative(),
  commits: z.number().int().nonnegative(),
  /** Digest diff, который получил reviewer. */
  diffDigest: digestSchema,
  /**
   * Только `kind: release`: digest договора выпуска в запросе (постановки,
   * критерии, ответы владельца, топология). Другой договор на том же head —
   * новый раунд, а не прежнее одобрение.
   */
  contextDigest: digestSchema.optional(),
  /**
   * Только `kind: release` с договором из файлов (alpha.85, поток agent,
   * `review-release --brief/--owner-answers`): какие файлы стали договором —
   * путь, sha256 и размер; их текст — в `prompt.txt` раунда.
   */
  inputs: z
    .array(
      z.strictObject({
        kind: z.enum(['brief', 'owner-answers']),
        path: z.string().min(1).max(4000),
        sha256: digestSchema,
        bytes: z.number().int().nonnegative(),
      }),
    )
    .max(2)
    .optional(),
  round: z.number().int().positive(),
  at: isoTimeSchema,
  approved: z.boolean(),
  summary: z.string().max(12000),
  authorRuntime: authorSchema,
  reviewerRuntime: runtimeNameSchema,
  reviewerModel: z.string().optional(),
  sameVendor: z.boolean(),
  /** Digest назначения reviewer (runtime, модель, effort, профиль, правило вендора). */
  reviewerBinding: digestSchema,
  /** Итог `harness gates --sha` на head, если он есть в каталоге состояния. */
  gates: codeReviewGatesSchema.optional(),
  /**
   * Полный прогон gates, исполненный ревью выпуска параллельно с проходами
   * reviewer (alpha.84): его ID и итог, длительность прогона и проходов и
   * стена раунда (от начала раньшего до записи — не сумма). Провалившиеся
   * gates — находки раунда с правилом `controller-gate:<id>`.
   */
  gatesRun: z
    .strictObject({
      id: z.string().min(1).max(200),
      passed: z.boolean(),
      durationMs: z.number().int().nonnegative(),
      reviewMs: z.number().int().nonnegative(),
      wallMs: z.number().int().nonnegative(),
      /**
       * Повторы упавших шагов lifecycle setup/ready прогона (alpha.86, A2):
       * шаг, режим (`per-service` — сборка compose по одной службе), службы,
       * прошёл ли повтор и причина первого провала.
       */
      setupRetries: setupRetriesSchema,
      /**
       * Gates, красные и в записанном полном прогоне на базе цикла agent
       * (alpha.87): ID прогона на базе и журнал gate в нём.
       */
      redAtBase: z
        .array(
          z.strictObject({
            gate: z.string().min(1).max(200),
            run: z.string().min(1).max(200),
            log: z.string().min(1).max(1000),
          }),
        )
        .max(50)
        .optional(),
      /**
       * Имена (не значения) переменных окружения, которые прогон дал командам
       * gates (alpha.87): свои переменные прогона, окружение политики и
       * репозитория, переменные облегчённого режима. Один раз здесь и в
       * сообщении исправлений, не в тексте находок.
       */
      envNames: z.array(z.string().min(1).max(200)).max(80).optional(),
    })
    .optional(),
  /**
   * Проход в чистом окружении ревью выпуска (alpha.85): gates, итог, время;
   * `error` — отказ прохода (не провал gate); `preexisting` — красные и на
   * merge-base (заметки), `environment` — провалы окружения (заметки);
   * `unknown` — ID `release.cleanEnvGates`, которых нет в репозитории.
   */
  cleanEnv: z
    .strictObject({
      gates: z.array(z.string().min(1).max(200)).max(50),
      passed: z.boolean(),
      /**
       * Собственное время прохода (alpha.87): его прогоны (голова и merge-base)
       * от начала setup до конца, без ожидания полного прогона gates.
       */
      durationMs: z.number().int().nonnegative(),
      /**
       * Ожидание полного прогона gates до начала своего setup (alpha.87): после
       * прогона — его конца, рядом с ним — подъёма его окружения.
       */
      waitMs: z.number().int().nonnegative().optional(),
      error: z.string().max(2000).optional(),
      preexisting: z.array(z.string().min(1).max(200)).max(50).optional(),
      environment: z.array(z.string().min(1).max(200)).max(50).optional(),
      unknown: z.array(z.string().min(1).max(200)).max(50).optional(),
      /** Повторы упавших шагов setup/ready прохода. */
      setupRetries: setupRetriesSchema,
    })
    .optional(),
  /** Второй проход (0.1.0-alpha.70; приёмка выпуска — умолчание `always`). */
  passes: reviewPassesRecordSchema.optional(),
  /**
   * Независимые первые проходы первого раунда ревью выпуска (alpha.82,
   * P16a-3): два свежих вызова reviewer на том же запросе, их находки
   * объединены, одобрение — только если одобрили оба. `used` — сколько
   * ответов вошло в итог (второй не дал валидного ответа — 1, `reason`).
   */
  /**
   * Проходы reviewer этого раунда взяты из попытки, отказанной после них
   * (alpha.86, A3): ID того вызова ревью; тот же запрос — те же проходы.
   */
  passesFrom: z.string().min(1).max(200).optional(),
  independent: z
    .strictObject({
      count: z.number().int().min(2).max(2),
      used: z.number().int().min(1).max(2),
      approved: z.array(z.boolean()).max(2),
      blocking: z.array(z.number().int().nonnegative()).max(2),
      /** Находок второго ответа, которых не было в первом. */
      added: z.number().int().nonnegative(),
      reason: z.string().max(1000).optional(),
    })
    .optional(),
  /**
   * Раунд 2+ ревью выпуска (alpha.82, P16a-1): изменения с head прошлого
   * раунда (исправления его находок) — отдельным разделом запроса.
   */
  delta: z
    .strictObject({
      from: gitShaSchema,
      files: z.number().int().nonnegative(),
      digest: digestSchema,
    })
    .optional(),
  /**
   * Страховка ревью выпуска (alpha.85): блокирующие находки reviewer о
   * файлах вне diff выпуска, записанные заметками «existing, outside the
   * release» (число и ID).
   */
  outsideRelease: z
    .strictObject({
      count: z.number().int().positive(),
      ids: z.array(digestSchema).max(200),
    })
    .optional(),
  findings: z.array(reviewFindingSchema),
  artifact: z.string().max(1000),
});
export type CodeReviewRecord = z.infer<typeof codeReviewRecordSchema>;
