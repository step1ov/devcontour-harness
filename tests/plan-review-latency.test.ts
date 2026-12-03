/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тесты правят сырой JSON политики до разбора схемой.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HarnessError,
  type RuntimeAdapter,
  type RuntimeName,
  type RuntimeRequest,
  type RuntimeResponse,
} from '../src/contracts/index.ts';
import { Harness } from '../src/control/harness.ts';
import { reviewLatencyMs } from '../src/control/review.ts';
import { graphOf, policyOf } from './engine-fixture.ts';

const ok = (): RuntimeResponse => ({
  status: 'ok',
  text: '',
  model: null,
  runtimeVersion: 'controlled',
  output: { approved: true, summary: 'ok', findings: [], previous: [] },
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedUsd: 0,
    complete: true,
    source: 'claude-result',
  },
  diagnostics: { exitCode: 0 },
});

/**
 * Reviewer, у которого первые `stalls` вызовов висят, пока runtime не
 * остановит их по `timeoutMs` (как CLI с пределом вызова), — задержка
 * провайдера, а не ответ. Предел не меньше 10 с (схема), поэтому остановка
 * имитируется сразу (через 20 мс): проверяется поведение, а не часы.
 * `firstWrites` — что остановленный вызов успел записать в `result.json`
 * своего каталога (codex пишет последний ответ туда).
 */
function stalling(stalls: number, firstWrites?: string) {
  const requests: RuntimeRequest[] = [];
  const adapter = (runtime: RuntimeName): RuntimeAdapter => ({
    runtime,
    capabilities: () => Promise.resolve({ runtime, available: true } as any),
    invoke: (request, signal) => {
      requests.push(request);
      if (requests.length > stalls) return Promise.resolve(ok());
      if (firstWrites !== undefined && request.artifactDir)
        writeFileSync(join(request.artifactDir, 'result.json'), firstWrites);
      return new Promise((resolve) => {
        const stop = (status: 'timeout' | 'cancelled') => {
          clearTimeout(timer);
          resolve({ ...ok(), status, output: null, diagnostics: { exitCode: null } });
        };
        const timer = setTimeout(() => stop('timeout'), Math.min(request.timeoutMs, 20));
        signal.addEventListener('abort', () => stop('cancelled'), { once: true });
      });
    },
  });
  return { requests, adapters: { codex: adapter('codex'), claude: adapter('claude') } };
}

const open = (latency: number, stalls: number, runTimeoutMs = 600_000, firstWrites?: string) => {
  const policy = policyOf((p: any) => {
    p.runTimeoutMs = runTimeoutMs;
    p.planReviewLatencyMs = latency;
  });
  const { requests, adapters } = stalling(stalls, firstWrites);
  const stateDir = mkdtempSync(join(tmpdir(), 'harness-plan-latency-'));
  return {
    requests,
    stateDir,
    h: Harness.open({ policy, stateDir, baseDir: process.cwd(), adapters }),
  };
};

test('P-ii1-8: предел задержки ревью плана — 2 мин + 20 с на каждые 40 КБ запроса, не больше runTimeoutMs; 0 — без предела', () => {
  const policy = { runTimeoutMs: 900_000 } as const;
  assert.equal(reviewLatencyMs(policy, 0), 120_000);
  assert.equal(reviewLatencyMs(policy, 1), 140_000);
  // Запрос ~51k токенов (~200 КБ): предел меньше 4 минут, а не срок вызова.
  assert.equal(reviewLatencyMs(policy, 204_000), 240_000);
  assert.equal(reviewLatencyMs({ runTimeoutMs: 100_000 }, 0), undefined, 'не длиннее срока вызова');
  assert.equal(reviewLatencyMs({ ...policy, planReviewLatencyMs: 0 }, 204_000), undefined);
  assert.equal(reviewLatencyMs({ ...policy, planReviewLatencyMs: 30_000 }, 204_000), 30_000);
});

test('P-ii1-8: вызов reviewer плана дольше предела остановлен и один раз повторён новой сессией с полным сроком; раунд один и засчитан один раз; повтор записан', async () => {
  const { h, requests } = open(10_000, 1);
  try {
    const record = await h.review({ kind: 'plan', graph: graphOf({ a: [] }), author: 'claude' });
    assert.equal(requests.length, 2, 'один повтор');
    assert.equal(requests[0]!.timeoutMs, 10_000);
    assert.equal(requests[1]!.timeoutMs, 600_000, 'повтор — с прежним сроком вызова');
    for (const r of requests) assert.deepEqual(r.session, { kind: 'fresh' });
    assert.notEqual(requests[0]!.callId, requests[1]!.callId);
    assert.equal(requests[0]!.prompt, requests[1]!.prompt);
    assert.equal(record.round, 1, 'остановленный вызов не раунд');
    assert.equal(record.approved, true);
    assert.equal(h.engine.reviews('plan', record.subject).length, 1);
    const dir = dirname(record.artifact);
    const retry = JSON.parse(readFileSync(join(dir, 'latency-retry.json'), 'utf8')) as {
      timeoutMs: number;
    };
    assert.equal(retry.timeoutMs, 10_000);
    const artifact = JSON.parse(readFileSync(record.artifact, 'utf8')) as {
      latencyRetry: { timeoutMs: number };
    };
    assert.equal(artifact.latencyRetry.timeoutMs, 10_000);
    // Повтор пишет в свой подкаталог (ревью alpha.83).
    assert.equal(requests[0]!.artifactDir, dir);
    assert.equal(requests[1]!.artifactDir, join(dir, 'latency-retry'));
  } finally {
    h.close();
  }
});

test('P-ii1-8: повтор тоже не ответил — отказ RUNTIME_UNAVAILABLE без раунда; без задержки — один вызов без записи повтора', async () => {
  {
    const { h, requests } = open(10_000, 2, 20_000);
    try {
      await assert.rejects(
        h.review({ kind: 'plan', graph: graphOf({ a: [] }), author: 'claude' }),
        (e: unknown) =>
          e instanceof HarnessError &&
          e.code === 'RUNTIME_UNAVAILABLE' &&
          /timeout/.test(e.message),
      );
      assert.equal(requests.length, 2, 'не больше одного повтора');
      assert.deepEqual(
        requests.map((r) => r.timeoutMs),
        [10_000, 20_000],
      );
      assert.equal(h.engine.reviews('plan', graphOf({ a: [] }).id).length, 0, 'раунда нет');
    } finally {
      h.close();
    }
  }
  {
    const { h, requests } = open(60_000, 0);
    try {
      const record = await h.review({ kind: 'plan', graph: graphOf({ a: [] }), author: 'claude' });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.timeoutMs, 60_000);
      assert.ok(!existsSync(join(dirname(record.artifact), 'latency-retry.json')));
    } finally {
      h.close();
    }
  }
});

// Ревью alpha.83: остановленный вызов, успевший записать целый валидный ответ,
// не повторяется — ответ берётся; неполный ответ первого вызова не читается
// как ответ повтора (повтор — в своём подкаталоге, устаревший файл убран).
test('ревью alpha.83: целый валидный result.json остановленного вызова берётся без повтора; неполный — убран, повтор в своём подкаталоге', async () => {
  const answer = JSON.stringify({
    approved: false,
    summary: 'first answer',
    findings: [],
    previous: [],
  });
  {
    const { h, requests } = open(10_000, 1, 600_000, answer);
    try {
      const record = await h.review({ kind: 'plan', graph: graphOf({ a: [] }), author: 'claude' });
      assert.equal(requests.length, 1, 'без повтора');
      assert.equal(record.approved, false);
      assert.match(record.summary, /first answer/);
      const retry = JSON.parse(
        readFileSync(join(dirname(record.artifact), 'latency-retry.json'), 'utf8'),
      ) as { firstResult?: boolean };
      assert.equal(retry.firstResult, true);
    } finally {
      h.close();
    }
  }
  {
    const { h, requests } = open(10_000, 1, 600_000, answer.slice(0, 40));
    try {
      const record = await h.review({ kind: 'plan', graph: graphOf({ a: [] }), author: 'claude' });
      assert.equal(requests.length, 2, 'неполный ответ — повтор');
      assert.equal(record.approved, true, 'ответ повтора, не первого вызова');
      const dir = dirname(record.artifact);
      assert.ok(!existsSync(join(dir, 'result.json')), 'неполный ответ первого вызова убран');
      assert.equal(requests[1]!.artifactDir, join(dir, 'latency-retry'));
    } finally {
      h.close();
    }
  }
});

test('ревью alpha.83: planReviewLatencyMs — 0 (без предела) или не меньше 10 с; короче — отказ схемы политики', () => {
  for (const value of [1, 300, 9_999])
    assert.throws(
      () =>
        policyOf((p: any) => {
          p.planReviewLatencyMs = value;
        }),
      /10000/,
      String(value),
    );
  for (const value of [0, 10_000, 120_000])
    assert.equal(
      policyOf((p: any) => {
        p.planReviewLatencyMs = value;
      }).planReviewLatencyMs,
      value,
    );
});

test('ревью alpha.83, раунд 2: result.json прежнего вызова того же номера раунда не читается как ответ остановленного вызова', async () => {
  const graph = graphOf({ a: [] });
  const { h, requests, stateDir } = open(10_000, 1);
  try {
    // Каталог ревью не зависит от digest: прежний вызов того же раунда мог
    // оставить свой ответ (раунд не записан).
    const dir = join(stateDir, 'reviews', `plan-${graph.id}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'result.json'),
      JSON.stringify({ approved: false, summary: 'stale answer', findings: [], previous: [] }),
    );
    const record = await h.review({ kind: 'plan', graph, author: 'claude' });
    assert.equal(requests.length, 2, 'прежний ответ не взят — повтор');
    assert.equal(record.approved, true);
    assert.doesNotMatch(record.summary, /stale answer/);
  } finally {
    h.close();
  }
});
