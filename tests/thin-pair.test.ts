/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument --
 * Тест правит сырой JSON политики и графа до разбора схемой.
 */
/**
 * 0.1.0-alpha.84: поток pair тонкого режима (`thinFlow: pair`) на фейковых
 * CLI. Нить solo без координации вокруг исполнителя: граф согласуется без
 * ревью плана, сдача — коммит, слияние и CAS без gates и ревью сдачи при
 * любых метках (чувствительные включительно); приёмка движка и проверка
 * получателя — по тому же правилу (`handoverGatesOn`, `handoverReviewOn`).
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  executionDigest,
  executionPolicySchema,
  handoverGatesOn,
  handoverReviewOn,
  pairReleaseRounds,
  policyIssues,
} from '../src/contracts/index.ts';
import { modeReport } from '../src/control/doctor.ts';
import { runResult } from '../src/engine/result.ts';
import { resultProblems } from '../src/verification/acceptance.ts';
import { example } from './fixtures.ts';
import { hsetup } from './harness-fixture.ts';
import { approve, implement } from './runner-fixture.ts';

const rec = <T extends object>(step: T) => ({ ...step, recordPrompt: true });
const wrong = "exports.greet = (name) => 'Hi ' + name;\n";
const bye = "exports.bye = (name) => 'Bye, ' + name + '!';\n";

const secondOrder = (first: Record<string, any>) => ({
  ...structuredClone(first),
  id: 'add-farewell',
  source: { ...first.source, ref: 'add-farewell' },
  title: 'Add a farewell function',
  goal: "Add bye(name) to src/bye.js returning 'Bye, <name>!'.",
  acceptance: ["bye('Ada') returns 'Bye, Ada!'"],
  dependsOn: [first.id],
});

function flow(
  thinFlow: 'pair' | 'solo',
  options: Parameters<typeof hsetup>[0] & { second?: boolean },
) {
  const ctx = hsetup({
    ...options,
    policy: (p) => {
      p.harnessMode = 'thin';
      p.thinFlow = thinFlow;
      p.maxAttempts = 3;
      options.policy?.(p);
    },
    graph: (g: Record<string, any>) => {
      if (options.second !== false) g.orders.push(secondOrder(g.orders[0]));
      options.graph?.(g);
    },
  });
  let h: ReturnType<typeof ctx.open> | undefined;
  const run = async () => {
    h?.close();
    h = ctx.open();
    return h.run({ graph: ctx.graph, author: 'claude' });
  };
  const attempts = (work: string) => h!.engine.read((v) => v.attempts(work));
  const prompt = (i: number) => readFileSync(`${ctx.scenarioPath}.writer.${i}.prompt`, 'utf8');
  const head = () => ctx.repo.git('rev-parse', ctx.policy.repositories[0]!.targetRef);
  return { ...ctx, run, attempts, prompt, head, h: () => h! };
}

const policy = (edit: (p: Record<string, any>) => void) => {
  const raw = structuredClone(example('policy')) as Record<string, any>;
  edit(raw);
  return executionPolicySchema.parse(raw);
};

test('pair: граф без ревью плана; сдача без gates и ревью, и у чувствительной работы; та же сессия у следующей работы', async () => {
  const ctx = flow('pair', {
    graph: (g: Record<string, any>) => {
      g.orders[0].labels = ['auth'];
    },
    scenario: {
      // Неверная реализация прошла бы только без gates на сдаче: unit на ней падает.
      writer: [rec(implement({ 'src/greet.js': wrong })), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  for (const x of [a!, b!]) {
    assert.equal(
      x.evidence.some((e) => e.kind === 'review'),
      false,
      'ревью сдачи нет и у чувствительной',
    );
    assert.equal(
      x.evidence.some((e) => e.kind === 'test'),
      false,
      'gates на сдаче не исполнялись',
    );
  }
  assert.equal(ctx.calls('codex', 'reviewer'), 0, 'ни ревью плана, ни ревью сдачи');
  const graph = ctx.h().engine.read((v) => v.graph(ctx.graph.id)!);
  assert.equal(graph.approval?.actor, 'agent');
  assert.equal(graph.approval?.reviewerRuntime, undefined, 'согласование без reviewer');
  assert.equal(
    ctx.h().engine.reviews('plan', ctx.graph.id).length,
    0,
    'раунда ревью плана не записано',
  );
  assert.equal(ctx.head(), b!.integrationSha, 'цель — вторая принятая работа');
  // Нить solo: та же сессия и то же дерево.
  assert.equal(b!.worktree, a!.worktree);
  assert.equal(b!.writerSession?.id, a!.writerSession?.id);
  assert.equal(b!.writerSession?.mode, 'resumed');
  const first = ctx.prompt(0);
  assert.match(first, /Pair flow: you own the whole release in this repository/);
  assert.match(first, /does not rerun any gate at the handover and does not review it/);
  assert.match(first, /test you weaken, skip or bypass with a fallback/);
  assert.doesNotMatch(first, /Solo flow/);
  assert.doesNotMatch(first, /sensitive works are reviewed at every handover/);
  // Проверка получателя — по тому же правилу: ни gates, ни ревью сдачи.
  const read = (work: string) =>
    ctx.h().engine.read((v) => ({
      result: runResult(v.attempts(work)[0]!, '0.1.0-test'),
      order: v.work(work)!.order,
    }));
  const context = (order: any, p = ctx.policy) => ({
    order,
    graphId: ctx.graph.id,
    contracts: [],
    policy: p,
    contextDigest: null,
  });
  const decisive = (p: string[]) => p.filter((x) => /Нет PASS|independent-review/.test(x));
  const sensitive = read('add-greeting');
  assert.deepEqual(decisive(resultProblems(sensitive.result, context(sensitive.order))), []);
  // Тот же результат у получателя с политикой solo: нужны gates и ревью сдачи.
  const solo = executionPolicySchema.parse({ ...ctx.policy, thinFlow: 'solo' });
  const refused = decisive(resultProblems(sensitive.result, context(sensitive.order, solo)));
  assert.ok(
    refused.some((x) => /unit/.test(x)),
    'solo у получателя требует PASS gate: ' + refused.join('; '),
  );
  assert.ok(
    refused.some((x) => /independent-review/.test(x)),
    'и ревью чувствительной работы',
  );
});

test('pair: поток solo с той же неверной сдачей отказывает gate — gates на сдаче solo прежние', async () => {
  const ctx = flow('solo', {
    second: false,
    scenario: {
      writer: [rec(implement({ 'src/greet.js': wrong })), rec(implement())],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  assert.equal(first!.failureKind, 'gate');
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(ctx.calls('codex', 'reviewer'), 1, 'solo: ревью плана прежнее');
});

test('pair: правило сдачи, политика и doctor', () => {
  const thin = policy((p) => {
    p.harnessMode = 'thin';
  });
  const pair = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'pair';
  });
  const solo = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'solo';
  });
  assert.deepEqual(policyIssues(pair), []);
  assert.equal(
    executionDigest(pair),
    executionDigest(thin),
    'смена потока — не новое согласование',
  );
  // Ревью сдачи: в pair нет при любых метках; в solo чувствительная — с ревью.
  for (const labels of [undefined, ['auth'], ['payments'], ['security']])
    assert.equal(handoverReviewOn(pair, labels), false, String(labels));
  assert.equal(handoverReviewOn(solo, ['auth']), true);
  assert.equal(handoverReviewOn(thin, undefined), true);
  assert.equal(handoverGatesOn(pair), false);
  assert.equal(handoverGatesOn(solo), true);
  assert.equal(handoverGatesOn(thin), true);
  // Метки pair не входят в digest: ревью сдачи они не включают.
  const labelled = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'pair';
    p.review.passes = { sensitiveLabels: ['billing'] };
  });
  assert.equal(executionDigest(labelled), executionDigest(pair));
  // Вне тонкого режима — отказ; ревью выпуска советом — отказ.
  const outside = policyIssues(policy((p) => void (p.thinFlow = 'pair')));
  assert.ok(
    outside.some((i) => i.path.join('.') === 'thinFlow' && /thinFlow: pair/.test(i.message)),
    JSON.stringify(outside),
  );
  const advisory = policyIssues(
    policy((p) => {
      p.harnessMode = 'thin';
      p.thinFlow = 'pair';
      p.release = { review: 'advisory' };
    }),
  );
  assert.ok(
    advisory.some(
      (i) => i.path.join('.') === 'release.review' && /thinFlow: pair требует/.test(i.message),
    ),
    JSON.stringify(advisory),
  );
  // Предел раундов выпуска: умолчание 4, поле — 1..20.
  assert.equal(pairReleaseRounds(pair), 4);
  assert.equal(
    pairReleaseRounds(
      policy((p) => {
        p.harnessMode = 'thin';
        p.thinFlow = 'pair';
        p.release = { maxRounds: 2 };
      }),
    ),
    2,
  );
  for (const bad of [0, 21, 1.5])
    assert.throws(
      () => policy((p) => void (p.release = { maxRounds: bad })),
      /maxRounds/,
      String(bad),
    );
  assert.match(modeReport(pair).line, /поток pair \(harnessMode: thin, thinFlow: pair/);
  assert.match(modeReport(pair).lineEn, /pair flow/);
  assert.match(modeReport(pair).lineEn, /at most 4 release rounds/);
  assert.match(modeReport(solo).line, /поток solo/);
});
