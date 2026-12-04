// Состояние вопроса исполнителя по записи запроса — без node:*, zod и
// движка. Общий лист договоров: его импортируют и проекции, и отчёт (оба
// годятся для браузерного бандла), чтобы правило было одно.

import type { InputQuestion, InputRequest } from './input.ts';

/**
 * Влияние вопроса: `user-visible` — выбор меняет то, что увидит или получит
 * пользователь продукта (поведение, тексты, данные, сроки, доступ);
 * `technical` — выбор внутри реализации, результат для пользователя тот же.
 * Нет поля — `user-visible` (консервативно: вопрос адресован человеку).
 */
export const inputImpacts = ['user-visible', 'technical'] as const;
export type InputImpact = (typeof inputImpacts)[number];

/** Действующее влияние вопроса: нет поля или `null` — `user-visible`. */
export const impactOf = (q: Pick<InputQuestion, 'impact'>): InputImpact =>
  q.impact === 'technical' ? 'technical' : 'user-visible';

/** Блокирующий вопрос (`kind: question`, `blocking`) адресован человеку. */
const blockingQuestion = (r: Pick<InputRequest, 'kind' | 'blocking'>) =>
  r.kind === 'question' && r.blocking;

/**
 * Области, в которых технический вопрос (`impact: technical`) ведущий может
 * решить и при минимуме `declared` (`leadAnswers.technicalAreas`, alpha.72):
 * `internal` — развилка внутри кода без изменения утверждённого договора,
 * публичного API, модели данных и безопасности; `contract`, `api`,
 * `migration` — только если владелец назвал их явно. Вопрос о продукте и
 * приёмке — всегда человеку.
 */
export const leadTechnicalAreas = ['internal', 'contract', 'api', 'migration'] as const;
export type LeadTechnicalArea = (typeof leadTechnicalAreas)[number];
/**
 * Умолчание облегчённого и тонкого режимов (P9-1, ревью H1; P10-5,
 * alpha.74): технический вопрос (`impact: technical`) решает ведущий и с
 * минимумом `declared`, если каждая названная область — внутренняя
 * (`internal`) или миграция данных (`migration`): исполнитель сам сказал,
 * что результат для пользователя тот же. Договор, публичный API, продукт и
 * приёмка остаются у владельца, пока он не перечислит их явно.
 */
export const LIGHT_LEAD_TECHNICAL_AREAS: readonly LeadTechnicalArea[] = ['internal', 'migration'];

/** Разрешение ответов ведущего в объёме, который читает правило (без zod). */
export interface LeadAnswersRule {
  maxSeverity?: number | undefined;
  technical?: boolean | undefined;
  technicalAreas?: readonly LeadTechnicalArea[] | undefined;
}

/**
 * По какому правилу ведущий может ответить на запрос: `non-blocking` —
 * неблокирующий запрос (всегда); `technical` — при `leadAnswers.technical`
 * только технический вопрос без минимумов (и не выше `maxSeverity`, если он
 * задан; нужна причина), остальные — человеку; `severity` — без `technical`,
 * правило alpha.54: действующая серьёзность не выше `maxSeverity`; `null` —
 * только человек.
 *
 * С `technicalAreas` (alpha.72; умолчание облегчённого режима — `internal`)
 * технический вопрос с минимумом `declared` тоже у ведущего, если он
 * называет области и каждая — из этого списка: исполнитель честно ставит 10
 * внутренней развилке, но выбор остаётся техническим. Самооценка 10 без
 * названной области (ревью M3) и минимум `critical-path` (попытка изменила
 * критический путь политики) — всегда человеку.
 */
export function leadAnswerBasis(
  r: LeadAnswerRequest,
  policy: { leadAnswers?: LeadAnswersRule | undefined },
): 'non-blocking' | LeadAnswerBasis | null {
  if (!blockingQuestion(r)) return 'non-blocking';
  const lead = policy.leadAnswers;
  if (!lead) return null;
  const withinMax = lead.maxSeverity === undefined || r.effectiveSeverity <= lead.maxSeverity;
  if (lead.technical === true)
    return r.question !== undefined &&
      r.floors !== undefined &&
      impactOf(r.question) === 'technical' &&
      (technicalFloorsAllowed(r.floors, r.question.affects, lead.technicalAreas) ||
        (!!lead.technicalAreas?.length && technicalBeyondAreas(r, lead.technicalAreas))) &&
      withinMax
      ? 'technical'
      : null;
  return lead.maxSeverity !== undefined && withinMax ? 'severity' : null;
}

/** Запрос в объёме, который читает правило ответов ведущего. */
export type LeadAnswerRequest = Pick<InputRequest, 'kind' | 'blocking' | 'effectiveSeverity'> &
  Partial<Pick<InputRequest, 'floors' | 'gate'>> & {
    /** Нет `question` или `floors` (вызов alpha.54) — технический путь закрыт. */
    question?: Pick<InputQuestion, 'impact'> &
      Partial<Pick<InputQuestion, 'affects' | 'recommended' | 'options'>>;
  };

/**
 * Технический вопрос с минимумом `declared` вне `technicalAreas`, который всё
 * же у ведущего (alpha.84), — только там, где у ведущего есть области
 * (умолчание облегчённого и тонкого режимов или явный список; строгий режим
 * и пустой список — прежнее правило), и без изменённого критического пути:
 *
 * - вопрос об определении gate или самопроверки (`gate`): gate, который не
 *   проходит в дереве исполнителя, противоречие gates и поручения — дело
 *   ведущего, если каждая названная область — приёмка (`acceptance`) или
 *   из областей ведущего, но не продукт, договор или API;
 * - вопрос, рекомендованный вариант которого оставляет поведение продукта
 *   прежним (`keepsBehaviour`), — ведущий может выбрать только его
 *   (`leadAnswerLimit`), иной выбор — человеку.
 *
 * Остальные вопросы о критических областях — человеку (правило alpha.72).
 */
function technicalBeyondAreas(r: LeadAnswerRequest, areas: readonly LeadTechnicalArea[]) {
  if (!r.floors || r.floors.includes('critical-path')) return false;
  return gateDefinitionOnly(r, areas) || keepsBehaviour(r, areas);
}

/** Критические области, вопрос о которых всегда у человека, даже если он о gate. */
const OWNER_AREAS: readonly string[] = ['product', 'contract', 'api'];

/**
 * Вопрос только об определении gate или самопроверки (alpha.84): controller
 * узнал gate (`gate`), исполнитель назвал области, и каждая — приёмка
 * (`acceptance`) или из областей ведущего; продукт, договор и API — всегда
 * человеку, даже из областей ведущего (вопрос о gate, который их задевает,
 * уже не только о gate). Самооценка 10 без названной области — человеку.
 */
function gateDefinitionOnly(r: LeadAnswerRequest, areas: readonly LeadTechnicalArea[]) {
  const affects = r.question?.affects;
  if (r.gate === undefined || !affects?.length) return false;
  return affects.every(
    (a) =>
      !OWNER_AREAS.includes(a) && (a === 'acceptance' || (areas as readonly string[]).includes(a)),
  );
}

/** Строка `forUser`, которой исполнитель говорит, что для пользователя ничего не меняется. */
const UNCHANGED_FOR_USER =
  /^(для пользовател(я|ей)( продукта| приложения)? ничего не (меняется|изменится)|ничего не (меняется|изменится) для пользовател(я|ей)|nothing changes for (the )?users?|for (the )?users?,? nothing changes)\.?$/i;

/**
 * Рекомендованный вариант оставляет поведение продукта прежним — по записи
 * вопроса, осторожно (alpha.84): влияние `technical` (ни один вариант не
 * меняет того, что видит пользователь), из критических областей названа
 * приёмка (`acceptance`), а прочие названные области — только из областей
 * ведущего (`technicalAreas`; продукт туда не входит никогда, договор и API —
 * только если владелец сам их туда внёс), и `forUser` рекомендованного
 * варианта целиком говорит «для пользователя ничего не меняется». Нет
 * рекомендации, нет `forUser` или в нём что-то ещё — не узнать: человеку.
 * Самооценка 10 без названной области (ревью M3) — человеку.
 */
function keepsBehaviour(r: LeadAnswerRequest, areas: readonly LeadTechnicalArea[]) {
  const q = r.question;
  if (!q || impactOf(q) !== 'technical' || !q.affects?.length || !q.options) return false;
  if (!q.affects.includes('acceptance')) return false;
  if (!q.affects.every((a) => a === 'acceptance' || (areas as readonly string[]).includes(a)))
    return false;
  const option = q.options.find((o) => o.id === q.recommended);
  return !!option?.forUser && UNCHANGED_FOR_USER.test(option.forUser.trim());
}

/**
 * Предел ответа ведущего на блокирующий вопрос (alpha.84): `recommended` —
 * ведущий отвечает только рекомендованным вариантом (технический вопрос о
 * критической области вне `technicalAreas`, не о gate); `undefined` — без
 * предела (или ведущий не отвечает вовсе — это решает `leadAnswerBasis`).
 */
export function leadAnswerLimit(
  r: LeadAnswerRequest,
  policy: { leadAnswers?: LeadAnswersRule | undefined },
): 'recommended' | undefined {
  if (leadAnswerBasis(r, policy) !== 'technical') return undefined;
  const lead = policy.leadAnswers!;
  if (technicalFloorsAllowed(r.floors!, r.question!.affects, lead.technicalAreas)) return undefined;
  return gateDefinitionOnly(r, lead.technicalAreas ?? []) ? undefined : 'recommended';
}

/** Минимумы технического вопроса, при которых он остаётся у ведущего. */
function technicalFloorsAllowed(
  floors: readonly string[],
  affects: readonly string[] | undefined,
  areas: readonly LeadTechnicalArea[] | undefined,
) {
  if (!floors.length) return true;
  if (!areas?.length || !affects?.length) return false;
  return (
    floors.every((f) => f === 'declared') &&
    affects.every((a) => (areas as readonly string[]).includes(a))
  );
}

const areaRu: Record<LeadTechnicalArea, string> = {
  internal: 'внутреннем устройстве кода',
  contract: 'внутреннем договоре частей кода',
  api: 'программном интерфейсе',
  migration: 'миграции данных',
};
const areaEn: Record<LeadTechnicalArea, string> = {
  internal: 'the internals of the code',
  contract: 'the internal contract between parts of the code',
  api: 'the programming interface',
  migration: 'data migration',
};

/** Правило, по которому ведущий ответил на блокирующий вопрос. */
export const leadAnswerBases = ['severity', 'technical'] as const;
export type LeadAnswerBasis = (typeof leadAnswerBases)[number];

/**
 * Правило ответов на вопросы исполнителя простыми словами (`doctor`,
 * `init --plan`): кто отвечает на блокирующие вопросы при этой политике.
 */
export function leadAnswersRule(policy: { leadAnswers?: LeadAnswersRule | undefined }): {
  ru: string;
  en: string;
} {
  const lead = policy.leadAnswers;
  const technical = lead?.technical === true;
  const max = lead?.maxSeverity;
  const areas = technical ? (lead?.technicalAreas ?? []) : [];
  if (!technical && max === undefined)
    return {
      ru: 'На вопросы исполнителя, которые останавливают работу, отвечает человек; ведущий их только передаёт.',
      en: 'A person answers executor questions that stop the work; the lead only relays them.',
    };
  if (technical)
    return {
      ru:
        'Технические вопросы (результат для пользователя не меняется) ведущий решает сам и записывает причину' +
        (max !== undefined ? `, если их серьёзность не выше ${max} из 10` : '') +
        (areas.length ? `, в том числе о ${areas.map((a) => areaRu[a]).join(' и ')}` : '') +
        '. Технический вопрос об определении gate или самопроверки — тоже ведущему; технический вопрос о приёмке, рекомендованный вариант которого оставляет поведение продукта прежним, ведущий решает только этим вариантом. Вопросы, которые меняют результат для пользователя, и вопросы о других критических областях — человеку.',
      en:
        'The lead decides technical questions (the result for the user stays the same) and records why' +
        (max !== undefined ? `, when their severity is at most ${max} of 10` : '') +
        (areas.length
          ? `, including ones about ${areas.map((a) => areaEn[a]).join(' and ')}`
          : '') +
        '. A technical question about a gate or self-check definition goes to the lead too; on a technical question about acceptance whose recommended option keeps the product behaviour unchanged, the lead may only take that option. Questions that change the result for the user, and questions about other critical areas, go to a person.',
    };
  return {
    ru: `Ведущий может ответить на любой вопрос серьёзности до ${max} из 10. Остальные — человеку.`,
    en: `The lead may answer any question of severity up to ${max} of 10. The rest go to a person.`,
  };
}

/**
 * Где вопрос: ждёт ответа (`awaiting-answer`), ответ записан, но не применён
 * (`answered-not-applied`), применён и ждёт выдачи попытки или её первого
 * вызова (`applied-awaiting-claim`), передан исполнителю началом вызова
 * (`delivered`); перенесённый ответ заменённого вопроса устарел до выдачи
 * (`carry-stale`: перенести снова или снять). Закрытые запросы иначе
 * состояния не имеют.
 */
export const inputStates = [
  'awaiting-answer',
  'answered-not-applied',
  'applied-awaiting-claim',
  'delivered',
  'carry-stale',
] as const;
export type InputState = (typeof inputStates)[number];

export type RequestLike = Pick<
  InputRequest,
  'id' | 'kind' | 'lifecycle' | 'delivered' | 'version' | 'effectiveSeverity' | 'createdAt'
> &
  Partial<Pick<InputRequest, 'stale' | 'target'>>;

export function inputStateOf(
  r: Pick<RequestLike, 'lifecycle' | 'delivered' | 'stale' | 'target'>,
): InputState | undefined {
  switch (r.lifecycle) {
    case 'pending':
      return 'awaiting-answer';
    case 'answered':
      return 'answered-not-applied';
    case 'applied':
      return r.delivered ? 'delivered' : 'applied-awaiting-claim';
    case 'superseded':
      return r.stale && !r.target ? 'carry-stale' : undefined;
    default:
      return undefined;
  }
}
