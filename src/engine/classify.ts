import {
  BlockedError,
  HarnessError,
  TaskFailure,
  type EnvironmentCause,
  type ErrorCode,
  type FailureKind,
  withoutStepOutput,
} from '../contracts/index.ts';

import { CleanupFailure } from '../environment/lifecycle.ts';
import { ReapFailure } from '../environment/process.ts';
import { ToolchainPinError } from '../environment/toolchain-pin.ts';
import { ReapedGate } from '../verification/reaped.ts';

export { BlockedError };

/**
 * Отказ, по которому судится попытка: у незавершённой очистки окружения —
 * исходный отказ работы (`CleanupFailure.original`, через все вложенные
 * очистки), иначе сам отказ.
 */
export function failureOrigin(error: unknown): unknown {
  let origin = error;
  while (origin instanceof CleanupFailure && origin.original) origin = origin.original;
  return origin;
}

/**
 * Отказ провайдера, а не работы: он повторится на любой следующей выдаче.
 * Список узкий намеренно — временные ошибки сети сюда не входят. Коды 401 и
 * 429 — отдельным словом: число токенов (`142901 tokens`) или ID запроса
 * отказом не становится.
 */
export const providerRefusal = (message: string) =>
  /credit balance|insufficient credit|not logged in|please run \/login|invalid api key|authentication_error|insufficient_quota|unauthorized|oauth token|token expired|(?<![\w-]|\d\.)(?:401|429)(?![\w-]|\.\d)|session limit|usage limit|rate limit|rate_limit|limit reached|too many requests|overloaded/i.test(
    message,
  );

/**
 * Транспортный отказ до провайдера: TLS/DNS/соединение. Код распознаётся
 * отдельным словом, а не внутри идентификатора; голые «TLS», «DNS», «network»
 * сюда не входят. Проверяется до общего timeout: `connect ETIMEDOUT` — сеть,
 * а не исчерпанный срок попытки.
 */
const transportFailure = (message: string) =>
  /\b(?:eproto|econnrefused|enotfound|eai_again|etimedout|ehostunreach|enetunreach)\b|\btls handshake (?:failed|timeout)\b/i.test(
    message,
  );

/**
 * Ответ провайдера оборван на его стороне (P13-3, alpha.78): codex «Incomplete
 * response returned, reason: max_output_tokens» — модель исчерпала предел
 * вывода (в пилоте — вырожденный итоговый ответ). О работе это не говорит:
 * отказ окружения с причиной `provider-incomplete`, не засчитан, без паузы
 * очереди; повтор тонкого режима продолжает ту же сессию.
 */
export const providerIncomplete = (message: string) =>
  /incomplete response returned|reason: max_output_tokens/i.test(message);

/**
 * Поток провайдера оборван или модель перегружена (P13-3): «stream
 * disconnected before completion», «Selected model is at capacity» — обрыв
 * связи с провайдером, как транспортный отказ.
 */
const providerStream = (message: string) =>
  /stream disconnected before completion|selected model is at capacity/i.test(message);

/**
 * Провайдер недоступен по сети (alpha.81): codex «workspace routing
 * discovery timed out», «request timed out», «error sending request for
 * url …». Сама строка «failed to refresh available models» — шум codex и
 * при сети: признаком она не считается. В пилоте ночью пропала сеть,
 * и вызов writer с таким текстом засчитался неизвестным отказом. Признаки
 * узкие, текстом runtime: голое «timed out» сюда не входит.
 */
const providerOffline = (message: string) =>
  /workspace routing discovery timed out|\brequest timed out\b|error sending request for url/i.test(
    withoutModelsRefresh(message),
  );

/**
 * Текст без обновления списка моделей codex («failed to refresh available
 * models: request timed out» — шум и при сети). Отказ runtime — одна
 * строка: убирается часть строки (через «; » или « | »), а не вся строка.
 */
const withoutModelsRefresh = (full: string) =>
  full
    .split('\n')
    .map((line) =>
      line
        .split(/; | \| /)
        .filter((part) => !MODELS_REFRESH.test(part))
        .join('; '),
    )
    .join('\n');

/**
 * Текст без строк, которые о сети провайдера не говорят: строка целиком с
 * локальным адресом (отказ соединения с сервером MCP или приложения: и
 * «connect ECONNREFUSED 127.0.0.1:…; fetch failed» — не сеть провайдера) и
 * обновление списка моделей codex.
 */
const withoutNoise = (full: string) =>
  withoutModelsRefresh(
    full
      .split('\n')
      .filter((l) => !LOOPBACK.test(l))
      .join('\n'),
  );

/**
 * Отказ вызова runtime из-за недоступного провайдера (alpha.81) — одно
 * правило для сетевых ошибок вызова writer или reviewer: признаки
 * `providerOffline`, транспортные коды (DNS, отказ и срок соединения,
 * срок рукопожатия TLS; не EPROTO и не «TLS handshake failed»), сброс
 * соединения (`ECONNRESET`, «socket hang up»), «fetch failed», «network
 * error», «Connection error» (Claude Code без сети: «API Error: Connection
 * error.») и обрыв потока («stream disconnected before completion»).
 * Перегрузка модели («Selected model is at capacity») сюда не входит — это
 * `transport`. Причину `provider-unreachable` ставит только runner, отказу
 * начатого вызова runtime (`status: failed`); прочие отказы с тем же текстом
 * классифицируются как прежде.
 */
export const providerUnreachable = (full: string) => {
  const message = withoutNoise(full);
  return (
    providerOffline(message) ||
    // DNS, отказ и срок соединения — сеть; EPROTO и неудачное рукопожатие
    // TLS — чаще настройка прокси или VPN, а не простой сети: прежний
    // `transport` (повтор без паузы, затем ход ведущего).
    /\b(?:econnrefused|enotfound|eai_again|etimedout|ehostunreach|enetunreach)\b|\btls handshake timeout\b/i.test(
      message,
    ) ||
    /stream disconnected before completion|\beconnreset\b|socket hang up|fetch failed|\bnetwork error\b|\bconnection error\b/i.test(
      message,
    )
  );
};

/** Шум codex и при сети: обновление списка моделей не удалось. */
export const MODELS_REFRESH = /failed to refresh available models/i;

/** Локальный адрес в строке: 127.x, localhost, 0.0.0.0, [::1]:порт. */
export const LOOPBACK = /\b(?:127\.\d+\.\d+\.\d+|localhost|0\.0\.0\.0)\b|\[?::1\]?:\d/i;

/**
 * Реестр образов или пакетов оборвал загрузку (alpha.71, C1; ревью C
 * MEDIUM-3): в одной строке (или звене вывода шага, `|`) — контекст загрузки
 * (`docker pull`, `Pulling`, `/v2/`, `registry`, `manifest`,
 * `ERR_PNPM_FETCH`, `npm ERR! network`) и обрыв (`EOF`, таймаут TLS или
 * ввода-вывода, сброс соединения, `toomanyrequests`, `request canceled`).
 * Классом отказа это не становится само: решает runner — только до кода
 * исполнителя или на шаге загрузки (`registryPullStep`).
 */
export const registryPullFailure = (full: string) =>
  full
    .split(/\n| \| /)
    .some(
      (line) =>
        /docker pull|\bPulling\b|\/v2\/|registry|manifest|ERR_PNPM_FETCH|npm ERR! network/i.test(
          line,
        ) &&
        /\bEOF\b|i\/o timeout|TLS handshake timeout|connection reset by peer|context deadline exceeded|toomanyrequests|request canceled|\bETIMEDOUT\b|\bECONNRESET\b|pull access denied/i.test(
          line,
        ),
    );

/** Упавший шаг — шаг загрузки (`Шаг …pull…:`, `docker pull`, `compose pull`). */
export const registryPullStep = (full: string) =>
  /^Шаг [^:\n]*pull[^:\n]*:/im.test(full) || /\b(?:docker|compose) pull\b/i.test(full);

/** Класс отказа для случаев, где он не поставлен в точке обнаружения. */
/** Отказ движка с кодом, который сам называет класс отказа попытки. */
const byCode: Partial<Record<ErrorCode, FailureKind>> = {
  GATE_FAILED: 'gate',
  REVIEW_REJECTED: 'review',
  REVIEW_PROTOCOL_INVALID: 'review-protocol',
  SCOPE_VIOLATION: 'scope-violation',
  BUDGET_EXHAUSTED: 'budget',
};

export function classifyFailure(error: unknown, full: string): FailureKind {
  // Хвост вывода шага окружения — пояснение, а не признак класса.
  const message = withoutStepOutput(full);
  // Незавершённая очистка не меняет класс отказа работы; без него это отказ
  // окружения — ресурсы попытки не освобождены.
  if (error instanceof CleanupFailure)
    return error.original ? classifyFailure(error.original, full) : 'environment';
  if (error instanceof TaskFailure) return error.kind;
  // Приёмка отказала по правилу (нет доказательства, ревью, область): класс —
  // это правило, а не «неизвестно».
  if (error instanceof HarnessError && byCode[error.code]) return byCode[error.code]!;
  if (providerRefusal(message)) return 'provider-auth';
  if (providerIncomplete(message) || providerStream(message)) return 'environment';
  if (transportFailure(message) || providerOffline(message)) return 'environment';
  // Поле `timeout=false` в сообщении шага («Шаг X: exit=1; timeout=false»)
  // говорит как раз, что предела не было: оно не признак превышения времени.
  if (
    /исчерпан лимит времени|истёк|истек|тайм-?аут|timeout|превысил/i.test(
      message.replace(/\btimeout=false\b/gi, ''),
    )
  )
    return 'timeout';
  if (
    error instanceof BlockedError ||
    /отменен|прерван|abort|econnreset|epipe|socket hang up|connection reset|stream closed|channel closed|fetch failed|network error/i.test(
      message,
    )
  )
    return 'environment';
  return 'unknown';
}

/** Предел или баланс провайдера, а не учётные данные (часть `providerRefusal`). */
export const providerLimit = (message: string) =>
  /credit balance|insufficient credit|insufficient_quota|session limit|usage limit|rate limit|rate_limit|limit reached|too many requests|\b429\b|overloaded/i.test(
    message,
  );

/**
 * Причина отказа окружения (`attempt.diagnosed`): названная в точке
 * обнаружения (`TaskFailure.diagnosis`), иначе — по тем же признакам, что
 * класс отказа. Отказ не окружения — `none`; движок приводит причину к
 * классу сам, поэтому здесь достаточно лучшей догадки.
 */
export function environmentCauseOf(
  error: unknown,
  full: string,
  kind: FailureKind,
): EnvironmentCause {
  const message = withoutStepOutput(full);
  if (kind === 'stalled') return 'stalled';
  if (kind === 'provider-auth') return providerLimit(message) ? 'provider-limit' : 'provider-auth';
  // Остановка исполнителя из-за окружения — класс `needs-lead`, причина своя.
  // Под неудавшейся очисткой — причина исходного отказа (P13-6): «сбой среды
  // дважды подряд» с незавершённым teardown терял `gate-environment` и
  // засчитывался.
  const origin = failureOrigin(error);
  if (
    kind === 'needs-lead' &&
    origin instanceof TaskFailure &&
    (origin.diagnosis === 'writer-environment' ||
      origin.diagnosis === 'writer-split' ||
      origin.diagnosis === 'gate-environment' ||
      origin.diagnosis === 'merge-conflict')
  )
    return origin.diagnosis;
  if (kind !== 'environment') return 'none';
  if (error instanceof CleanupFailure)
    return error.original ? environmentCauseOf(error.original, full, kind) : 'cleanup';
  if (error instanceof TaskFailure && error.diagnosis) return error.diagnosis;
  if (providerIncomplete(message)) return 'provider-incomplete';
  if (
    transportFailure(message) ||
    providerStream(message) ||
    /econnreset|epipe|socket hang up|connection reset|stream closed|channel closed|fetch failed|network error/i.test(
      message,
    )
  )
    return 'transport';
  // Закреплённый node не разрешился — причина своя, а не общий отказ до работы.
  if (error instanceof ToolchainPinError) return 'toolchain';
  if (error instanceof BlockedError) return 'preflight';
  return 'other';
}

/**
 * Отказ с дописанной причиной (например, неудавшейся очисткой): класс,
 * свойства и причина окружения `TaskFailure` сохраняются; прочий отказ —
 * `Error` с исходным в `cause`.
 */
export function withSuffix(failure: Error, suffix: string): Error {
  // Признак незавершённой очистки и неостановленных потомков сохраняется:
  // по нему решаются сохранение деревьев и запрет повтора на дереве.
  if (
    failure instanceof CleanupFailure ||
    failure instanceof ReapedGate ||
    failure instanceof ReapFailure
  )
    return failure.extend(suffix);
  return failure instanceof TaskFailure
    ? new TaskFailure(
        failure.kind,
        `${failure.message}; ${suffix}`,
        failure.properties,
        failure.diagnosis,
        failure.contextLimit,
        failure.input,
        failure.writerSummary,
      )
    : new Error(`${failure.message}; ${suffix}`, { cause: failure });
}
