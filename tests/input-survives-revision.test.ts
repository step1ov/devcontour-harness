import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API_VERSION, WORKSPACE_OWNER, digestOf, workGraphSchema } from '../src/contracts/index.ts';
import { inputSourceId, latestAnswer } from '../src/contracts/input.ts';
import { inputContextSource } from '../src/engine/input-requests.ts';
import { approve, implement } from './runner-fixture.ts';
import { hsetup } from './harness-fixture.ts';
import { ready, trustNone } from './engine-fixture.ts';
import type { InputOutcome } from '../src/contracts/index.ts';

const outcome = (): InputOutcome => ({
  question: {
    question: {
      question: 'Какой формат приветствия?',
      options: [
        { id: 'hello', label: 'Hello, <name>!', consequence: null },
        { id: 'hi', label: 'Hi <name>', consequence: null },
      ],
      recommended: 'hello',
      severity: 8,
      rationale: 'Текст виден пользователю',
      affects: [],
    },
    effectiveSeverity: 8,
    floors: [],
    mode: 'request',
  },
  assumptions: [],
  followUps: [],
  criticalHits: [],
  callId: 'call-1',
});

/**
 * alpha.84: применённый ответ переживает новую редакцию графа из источника
 * (ведущий снял `source-snapshot` после ответа владельца). Новая редакция
 * регистрируется без согласования, и прежде снимок без ответа становился
 * действующим: ответ уходил из контекста (`removed: input-…`), при выдаче —
 * `input.stale` (context) и лишние раунды ревью плана.
 */
async function answeredAndApplied() {
  const ctx = hsetup({ scenario: { writer: implement(), reviewer: approve() } });
  const h = ctx.open();
  ready(h.engine, ctx.graph, 'controller');
  const a = h.engine.claim('controller')!;
  h.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: outcome() });
  h.engine.release('controller');
  const id = h.inputRequests({ workId: a.workId })[0]!.id;
  h.answerInput(id, { text: 'Hello, <name>!', actor: { kind: 'operator' } }, 1);
  const resolved = await h.resolveInput(id, { author: 'claude' });
  assert.equal(resolved.applied, true);
  // Новая редакция источника: та же постановка, другая ревизия.
  const raw = structuredClone(ctx.graph) as unknown as { source: Record<string, unknown> };
  raw.source = { ...raw.source, revision: 'resnapshot-2' };
  const revised = workGraphSchema.parse(raw);
  return { ctx, h, id, workId: a.workId, revised };
}

test('alpha.84: новая редакция графа после применённого ответа — review-plan и run несут ответ: без stale, без лишнего раунда, ответ у исполнителя', async () => {
  const { h, id, workId, revised } = await answeredAndApplied();
  const rounds = () => h.engine.reviews('plan', revised.id).length;
  // Как review-plan CLI: регистрация новой редакции и ревью со снимком источника (без ответа).
  h.engine.register(revised, trustNone);
  const review = await h.review({ kind: 'plan', graph: revised, author: 'claude' });
  assert.equal(review.approved, true);
  assert.ok(review.contextDigest, 'ревью новой редакции — со снимком контекста');
  const reviewed = h.engine.read((v) =>
    v.local('context-snapshots', WORKSPACE_OWNER, review.contextDigest!),
  );
  assert.ok(
    reviewed?.sources.some((s) => s.id === inputSourceId(id)),
    'ревью новой редакции видит применённый ответ',
  );
  const before = rounds();
  await h.run({ graph: revised, author: 'claude' });
  assert.equal(rounds(), before, 'run не проводит ещё один раунд ревью плана');
  const request = h.inputRequest(id);
  assert.equal(request.stale, undefined, 'ответ не устарел');
  assert.notEqual(request.lifecycle, 'answered');
  const last = h.engine.read((v) => v.attempts(workId).at(-1)!);
  assert.equal(last.input?.requestId, id, 'ответ связан с попыткой');
  const work = h.engine.read((v) => v.work(workId)!);
  assert.equal(work.status, 'done', work.failure);
  h.close();
});

test('alpha.84: новая редакция графа сразу через run (без review-plan) — ответ перенесён в снимок нового ревью, не устарел', async () => {
  const { h, id, workId, revised } = await answeredAndApplied();
  await h.run({ graph: revised, author: 'claude' });
  const approved = h.engine.read((v) => {
    const d = v.graph(revised.id)?.approval?.context?.digest;
    return d ? v.local('context-snapshots', WORKSPACE_OWNER, d) : undefined;
  });
  assert.ok(approved?.sources.some((s) => s.id === inputSourceId(id)));
  assert.equal(h.inputRequest(id).stale, undefined);
  const last = h.engine.read((v) => v.attempts(workId).at(-1)!);
  assert.equal(last.input?.requestId, id);
  h.close();
});

test('alpha.84 review: an older copy of an applied answer in the passed snapshot does not beat the applied answer', async () => {
  const { h, id, revised } = await answeredAndApplied();
  const request = h.inputRequest(id);
  const answer = latestAnswer(request)!;
  // Прежняя копия того же источника: другой текст и digest ответа.
  const older = inputContextSource(request, {
    ...answer,
    text: 'Hi <name>',
    digest: digestOf('older answer'),
  });
  const applied = h.engine.read((v) =>
    v
      .local('context-snapshots', WORKSPACE_OWNER, request.target!.contextDigest!)
      ?.sources.find((s) => s.id === inputSourceId(id)),
  );
  assert.ok(applied);
  assert.equal(older.id, applied.id);
  assert.notEqual(older.digest, applied.digest);
  h.engine.register(revised, trustNone);
  const review = await h.review({
    kind: 'plan',
    graph: revised,
    author: 'claude',
    context: { apiVersion: API_VERSION, sources: [older], missing: [] },
  });
  const reviewed = h.engine.read((v) =>
    v.local('context-snapshots', WORKSPACE_OWNER, review.contextDigest!),
  );
  assert.equal(
    reviewed?.sources.find((s) => s.id === inputSourceId(id))?.digest,
    applied.digest,
    'ревью видит применённый ответ, а не прежнюю копию',
  );
  h.close();
});
