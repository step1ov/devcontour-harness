import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HarnessError, type FailureKind } from '../src/contracts/index.ts';
import {
  BlockedError,
  classifyFailure,
  environmentCauseOf,
  providerUnreachable,
} from '../src/engine/classify.ts';
import { TaskFailure, repairPolicy } from '../src/engine/failure.ts';

/** Сообщение, которое runner строит из отказа runtime (см. runner: «runtime завершился отказом»). */
const runtime = (reason: string) => `claude: runtime завершился отказом: код 1: ${reason}`;
const L3 = runtime(
  'API Error: EPROTO: The TLS handshake failed. Does the server speak TLS on this port?',
);
const kindOf = (message: string) => classifyFailure(new Error(message), message);

test('NET01: точная строка L3 — environment и без ошибки, и с обычным Error', () => {
  assert.equal(classifyFailure(undefined, L3), 'environment');
  assert.equal(classifyFailure(new Error(L3), L3), 'environment');
});

test('NET02: семь транспортных кодов в любом регистре и TLS handshake без errno', () => {
  for (const code of [
    'EPROTO',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
  ])
    for (const spelled of [code, code.toLowerCase()]) {
      const message = runtime(`request to https://api.example failed, reason: ${spelled}`);
      assert.equal(kindOf(message), 'environment', message);
      assert.equal(
        classifyFailure(undefined, runtime(`connect ${spelled} 1.2.3.4:443`)),
        'environment',
      );
    }
  assert.equal(kindOf(runtime('TLS handshake failed')), 'environment');
  assert.equal(kindOf(runtime('tls HANDSHAKE FAILED while connecting')), 'environment');
  // Код внутри идентификатора — не код транспорта.
  for (const reason of [
    'XEPROTOX',
    'MY_ENOTFOUND_CODE',
    'ECONNREFUSEDX',
    'getaddrinfo_EAI_AGAIN_v2',
  ])
    assert.equal(kindOf(runtime(reason)), 'unknown', reason);
});

test('NET03: транспортный timeout — environment раньше общего текстового timeout', () => {
  assert.equal(kindOf(runtime('connect ETIMEDOUT: timeout')), 'environment');
  assert.equal(kindOf(runtime('TLS handshake timeout')), 'environment');
});

test('NET04: явный класс и известные коды HarnessError сильнее сетевого текста', () => {
  for (const kind of ['gate', 'review', 'timeout', 'cancelled'] as FailureKind[])
    assert.equal(classifyFailure(new TaskFailure(kind, L3), L3), kind, kind);
  // Gate с тестом про TLS остаётся отказом приложения.
  const gate = 'candidate/tests: TLS handshake failed in test "rejects plain http" (EPROTO)';
  assert.equal(classifyFailure(new TaskFailure('gate', gate), gate), 'gate');
  for (const [code, kind] of [
    ['GATE_FAILED', 'gate'],
    ['REVIEW_REJECTED', 'review'],
    ['REVIEW_PROTOCOL_INVALID', 'review-protocol'],
    ['SCOPE_VIOLATION', 'scope-violation'],
    ['BUDGET_EXHAUSTED', 'budget'],
  ] as const)
    assert.equal(classifyFailure(new HarnessError(code, L3), L3), kind, code);
});

test('NET05: auth/квота/частота рядом с EPROTO/TLS — provider-auth со своей политикой', () => {
  for (const reason of [
    'API Error: 401 Unauthorized after EPROTO retry',
    'Not logged in · Please run /login (TLS handshake failed earlier)',
    'insufficient_quota; previous attempt ECONNREFUSED',
    'Rate limit reached; ETIMEDOUT on retry',
    '429 Too Many Requests: TLS handshake timeout',
  ])
    assert.equal(kindOf(runtime(reason)), 'provider-auth', reason);
  assert.deepEqual(
    [
      repairPolicy['provider-auth'].action,
      repairPolicy['provider-auth'].repeats,
      repairPolicy['provider-auth'].blocksQueue,
    ],
    ['stop', 0, true],
  );
  assert.deepEqual(
    [
      repairPolicy.environment.action,
      repairPolicy.environment.repeats,
      repairPolicy.environment.blocksQueue,
    ],
    ['retry', 1, true],
  );
});

test('NET06: настоящий deadline, прежний timeout и голые слова не становятся environment', () => {
  assert.equal(
    kindOf('claude: runtime завершился с кодом 143 (исчерпан лимит времени прогона: 900 с)'),
    'timeout',
  );
  assert.equal(kindOf('Исчерпан лимит времени попытки (900 с)'), 'timeout');
  assert.equal(kindOf(runtime('request timeout')), 'timeout');
  for (const reason of [
    'TLS',
    'DNS lookup',
    'network',
    'protocol mismatch',
    'TLS certificate verification failed',
    'TypeError: cannot read properties of undefined',
    'tests failed: 3 of 10',
  ])
    assert.equal(kindOf(runtime(reason)), 'unknown', reason);
  assert.equal(kindOf('claude: runtime завершился отказом: код 1'), 'unknown');
});

test('NET07: прежние признаки environment, BlockedError и отмена — без регрессий', () => {
  for (const reason of [
    'ECONNRESET',
    'write EPIPE',
    'socket hang up',
    'fetch failed',
    'connection reset by peer',
  ])
    assert.equal(kindOf(runtime(reason)), 'environment', reason);
  assert.equal(
    classifyFailure(new BlockedError('codex: runtime не запускается'), 'x'),
    'environment',
  );
  assert.equal(classifyFailure(new TaskFailure('cancelled', 'прогон прерван'), 'x'), 'cancelled');
});

test('NET08: «timeout=false» в сообщении шага — не превышение времени', () => {
  // Сообщение упавшего шага подготовки: предела не было, это не корзина «время».
  assert.notEqual(kindOf('Шаг install-web: exit=1; timeout=false'), 'timeout');
  assert.equal(kindOf('Шаг install-web: exit=1; timeout=true'), 'timeout');
  assert.notEqual(kindOf('Gate combo: exit=null; TIMEOUT=false'), 'timeout');
});

// alpha.81: провайдер недоступен по сети (пилот solo: ночью пропала сеть).
test('alpha.81: недоступный провайдер — одно правило для вызова runtime; причину provider-unreachable ставит только runner; отказ до старта — preflight', () => {
  for (const reason of [
    'workspace routing discovery timed out',
    'error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
    'ERROR: Request timed out',
  ]) {
    const message = runtime(reason);
    assert.equal(kindOf(message), 'environment', reason);
    assert.equal(providerUnreachable(message), true, reason);
    // По тексту, вне runner, — не provider-unreachable.
    assert.notEqual(
      environmentCauseOf(new Error(message), message, 'environment'),
      'provider-unreachable',
      reason,
    );
  }
  for (const reason of [
    'connect ECONNREFUSED 1.2.3.4:443',
    'getaddrinfo ENOTFOUND api.openai.com',
    'connect ETIMEDOUT 1.2.3.4:443',
    'stream disconnected before completion: error sending request',
    'read ECONNRESET',
    'socket hang up',
    'TypeError: fetch failed',
    'API Error: Connection error.',
    'network error',
  ])
    assert.equal(providerUnreachable(runtime(reason)), true, reason);
  for (const reason of [
    'the build timed out',
    'test "request timed outs" failed',
    'Selected model is at capacity',
    // EPROTO и неудачное рукопожатие TLS — настройка прокси или VPN, не простой сети.
    'API Error: EPROTO: The TLS handshake failed. Does the server speak TLS on this port?',
    'TLS handshake failed',
    // Шум codex и при сети — и вся строка, и часть отказа через «; ».
    'codex_models_manager::manager: failed to refresh available models: request timed out',
    'exit; failed to refresh available models: request timed out',
  ])
    assert.equal(providerUnreachable(runtime(reason)), false, reason);
  assert.equal(kindOf(runtime('the build timed out')), 'unknown');
  // Строка с локальным адресом убирается целиком, а не частью через «; ».
  assert.equal(
    providerUnreachable(runtime('connect ECONNREFUSED 127.0.0.1:8931; fetch failed')),
    false,
  );
  // Общий путь классификации — как прежде: отказ соединения — environment.
  assert.equal(kindOf(runtime('connect ECONNREFUSED 127.0.0.1:8931; fetch failed')), 'environment');
  assert.equal(
    kindOf(runtime('connect ECONNREFUSED 127.0.0.1:8931; request timed out')),
    'environment',
  );
  assert.equal(
    kindOf(runtime('failed to refresh available models: request timed out')),
    'unknown',
    'шум обновления моделей — не сеть: отказ засчитан',
  );
  assert.equal(kindOf(runtime('Rate limit reached; request timed out')), 'provider-auth');
  // Runtime не начал вызов (недоступен) — отказ до работы, как прежде.
  const before = 'codex: runtime недоступен: код 1: workspace routing discovery timed out';
  const blocked = new BlockedError(before);
  assert.equal(classifyFailure(blocked, before), 'environment');
  assert.equal(environmentCauseOf(blocked, before, 'environment'), 'preflight');
});
