/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument --
 * Тест правит сырой JSON политики и графа до разбора схемой.
 */
/**
 * 0.1.0-alpha.79: поток solo тонкого режима (`thinFlow: solo`) на фейковых
 * CLI. Сдача — свои gates на чистом checkout и CAS без ревью сдачи; дерево и
 * сессия writer — одни на репозиторий за выпуск: следующая работа
 * репозитория продолжает ту же сессию в том же дереве. Поток works прежний.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  executionDigest,
  executionPolicySchema,
  policyIssues,
  WORKSPACE_OWNER,
  workGraphSchema,
  type WorkGraph,
} from '../src/contracts/index.ts';
import { modeReport } from '../src/control/doctor.ts';
import { guideSection } from '../src/guide/guide.ts';
import { thinAdvice } from '../src/planning/check.ts';
import { planningRequest, SOLO_TASK_SIZE_SECTION } from '../src/planning/request.ts';
import { validationIssues } from '../src/validate.ts';
import { runResult } from '../src/engine/result.ts';
import { resultProblems } from '../src/verification/acceptance.ts';
import { example } from './fixtures.ts';
import { hsetup } from './harness-fixture.ts';
import { approve, greet, implement } from './runner-fixture.ts';

const rec = <T extends object>(step: T) => ({ ...step, recordPrompt: true });
const wrong = "exports.greet = (name) => 'Hi ' + name;\n";
const bye = "exports.bye = (name) => 'Bye, ' + name + '!';\n";

/** Вторая работа того же репозитория (`second`), по умолчанию после первой. */
const secondOrder = (first: Record<string, any>, dependsOn = true) => ({
  ...structuredClone(first),
  id: 'add-farewell',
  source: { ...first.source, ref: 'add-farewell' },
  title: 'Add a farewell function',
  goal: "Add bye(name) to src/bye.js returning 'Bye, <name>!'.",
  acceptance: ["bye('Ada') returns 'Bye, Ada!'"],
  dependsOn: dependsOn ? [first.id] : [],
});

function solo(
  options: Parameters<typeof hsetup>[0] & { maxAttempts?: number; dependsOn?: boolean },
) {
  const ctx = hsetup({
    ...options,
    policy: (p) => {
      p.harnessMode = 'thin';
      p.thinFlow = 'solo';
      p.maxAttempts = options.maxAttempts ?? 3;
      options.policy?.(p);
    },
    graph: (g: Record<string, any>) => {
      g.orders.push(secondOrder(g.orders[0], options.dependsOn ?? true));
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
  const resumed = (i: number) => {
    const f = `${ctx.scenarioPath}.claude.writer.${i}.resumed`;
    return existsSync(f) ? readFileSync(f, 'utf8') : undefined;
  };
  const head = () => ctx.repo.git('rev-parse', ctx.policy.repositories[0]!.targetRef);
  return { ...ctx, run, attempts, prompt, resumed, head, h: () => h! };
}

test('solo: сдача без ревью — свои gates на интеграции и CAS; вторая работа репозитория продолжает ту же сессию в том же дереве', async () => {
  const ctx = solo({
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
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
      'ревью сдачи в потоке solo нет',
    );
    assert.ok(
      x.evidence.some(
        (e) => e.kind === 'test' && e.gate === 'unit' && e.phase === 'integration' && e.passed,
      ),
      'свой gate — на чистом checkout слияния',
    );
  }
  // Единственный вызов reviewer — ревью плана; сдачи reviewer не видят.
  assert.equal(ctx.calls('codex', 'reviewer'), 1, 'reviewer сдач не вызывался');
  assert.equal(ctx.head(), b!.integrationSha, 'цель — вторая принятая работа');
  // Одно дерево нити на обе работы; после приёмки оно не убрано.
  assert.equal(basename(a!.worktree!), 'solo.app');
  assert.equal(b!.worktree, a!.worktree);
  assert.ok(existsSync(b!.worktree!), 'дерево нити держится до итога выпуска');
  assert.equal(
    ctx.repo.git('-C', b!.worktree!, 'symbolic-ref', '--short', 'HEAD'),
    'harness/work-add-farewell',
  );
  // Ветка принятой первой работы (уже в цели) убрана при переключении.
  assert.throws(() =>
    ctx.repo.git('rev-parse', '--verify', '-q', 'refs/heads/harness/work-add-greeting'),
  );
  const sessions = join(dirname(dirname(a!.worktree!)), 'sessions', 'solo.app', 'claude');
  assert.ok(existsSync(sessions), 'сессии нити держатся');
  // Та же сессия CLI продолжена следующей работой.
  assert.equal(a!.writerSession?.mode, 'fresh');
  assert.equal(b!.writerSession?.mode, 'resumed');
  assert.equal(b!.writerSession?.id, a!.writerSession?.id);
  assert.equal(ctx.resumed(1), a!.writerSession?.id);
  assert.match(ctx.prompt(0), /Solo flow: you own the whole release in this repository/);
  assert.match(ctx.prompt(0), /run the heavy suites that your change touches/);
  assert.doesNotMatch(ctx.prompt(0), /Thin mode: this is the one writer session/);
  const next = ctx.prompt(1);
  assert.match(next, /Your previous work order add-greeting was accepted and merged/);
  assert.match(next, /new branch for the next work order/);
  assert.match(next, /Add a farewell function/);
  assert.match(next, /bye\('Ada'\) returns 'Bye, Ada!'/);
  assert.doesNotMatch(next, /did not pass/);
  assert.equal(
    readFileSync(join(ctx.repo.dir, '.git', 'HEAD'), 'utf8').length > 0,
    true,
    'основной checkout не тронут',
  );
  // Уборка деревьев держит живую нить; итог выпуска её закрывает.
  const dry = await ctx.h().cleanupWorktrees({ dryRun: true });
  const entry = dry.worktrees.find((w) => w.path.endsWith('solo.app'));
  assert.equal(entry?.action, 'refused', JSON.stringify(entry));
  assert.equal(entry?.reason, 'recoverable');
  await ctx.h().runner.closeSoloThreads();
  assert.equal(existsSync(b!.worktree!), false, 'итог выпуска убрал дерево нити');
  assert.equal(existsSync(sessions), false, 'и её сессии');
  assert.throws(() =>
    ctx.repo.git('rev-parse', '--verify', '-q', 'refs/heads/harness/work-add-farewell'),
  );
  // Ревью alpha.81 M1: работа прежнего выпуска (принята до release done)
  // проверена его ревью — строка прежняя; принятая позже — с припиской.
  ctx.h().store.transact('lead.recorded', (tx) =>
    tx.putLocal('lead', WORKSPACE_OWNER, 'log', {
      entries: [],
      release: { doneAt: a!.finishedAt!, summary: 'прежний выпуск', works: 1 },
    }),
  );
  const status = ctx.h().status();
  const line = (id: string) => status.works.find((w) => w.id === id)!.stage.line;
  assert.match(line('add-greeting'), /^add-greeting: принято;/);
  assert.match(line('add-farewell'), /^add-farewell: принято \(ревью — на выпуске\);/);
});

test('solo: отказ gate — та же сессия в дереве нити; принятая сдача CAS без ревью', async () => {
  const ctx = solo({
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': wrong })),
        rec(implement()),
        rec(implement({ 'src/bye.js': bye })),
      ],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(first!.failureKind, 'gate');
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(second!.writerSession?.id, first!.writerSession?.id);
  assert.match(ctx.prompt(1), /did not pass/);
  assert.match(ctx.prompt(1), /got Hi Ada/);
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(b!.writerSession?.id, first!.writerSession?.id, 'одна сессия на весь выпуск');
  assert.equal(ctx.calls('codex', 'reviewer'), 1, 'только ревью плана');
});

test('solo: две работы репозитория одновременно — нить берёт одна (замок выбора дерева), другая идёт в своём дереве и убирает его после приёмки', async () => {
  const both = implement({ 'src/greet.js': greet, 'src/bye.js': bye });
  const ctx = solo({
    dependsOn: false,
    policy: (p) => {
      p.concurrency = 2;
    },
    scenario: { writer: [rec(both), rec(both)], reviewer: approve() },
  });
  await ctx.run();
  const all = [...ctx.attempts('add-greeting'), ...ctx.attempts('add-farewell')];
  assert.equal(all.length, 2, JSON.stringify(all.map((x) => [x.status, x.error])));
  for (const x of all) assert.equal(x.status, 'succeeded', x.error);
  const thread = all.filter((x) => basename(x.worktree!) === 'solo.app');
  const own = all.filter((x) => basename(x.worktree!) === `work-${x.workId}`);
  assert.equal(thread.length, 1, JSON.stringify(all.map((x) => x.worktree)));
  assert.equal(own.length, 1);
  assert.notEqual(own[0]!.writerSession?.id, thread[0]!.writerSession?.id);
  assert.equal(existsSync(own[0]!.worktree!), false, 'своё дерево убрано после приёмки');
  assert.ok(existsSync(thread[0]!.worktree!), 'дерево нити цело');
  const prompts = [ctx.prompt(0), ctx.prompt(1)];
  assert.ok(
    prompts.some((t) => /Solo flow: this is the one writer session for this work order/.test(t)),
  );
  assert.ok(prompts.some((t) => /Solo flow: you own the whole release/.test(t)));
});

test('поток works прежний: принятая работа убирает дерево; ревью сдачи есть', async () => {
  const ctx = solo({
    policy: (p) => {
      delete p.thinFlow;
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(basename(a!.worktree!), 'work-add-greeting');
  assert.ok(a!.evidence.some((e) => e.kind === 'review' && e.passed));
  assert.equal(existsSync(a!.worktree!), false);
  assert.equal(b!.writerSession?.mode, 'fresh', 'у каждой работы своя сессия');
  assert.equal(ctx.calls('codex', 'reviewer'), 3, 'ревью плана и по ревью на сдачу');
  assert.match(ctx.prompt(0), /Thin mode: this is the one writer session/);
  assert.match(
    ctx
      .h()
      .status()
      .works.find((w) => w.id === 'add-farewell')!.stage.line,
    /^add-farewell: принято;/,
    'поток works: строка итога без «ревью — на выпуске»',
  );
});

const policy = (edit: (p: Record<string, any>) => void) => {
  const raw = structuredClone(example('policy')) as Record<string, any>;
  edit(raw);
  return executionPolicySchema.parse(raw);
};

test('solo: политика — только в тонком режиме, вне executionDigest; doctor называет поток', () => {
  const thin = policy((p) => {
    p.harnessMode = 'thin';
  });
  const s = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'solo';
  });
  assert.deepEqual(policyIssues(s), []);
  assert.equal(executionDigest(s), executionDigest(thin), 'смена потока — не новое согласование');
  // alpha.81: в solo действующие чувствительные метки (не по умолчанию) — в digest.
  const labelled = (labels: string[], flow?: 'solo') =>
    policy((p) => {
      p.harnessMode = 'thin';
      if (flow) p.thinFlow = flow;
      p.review.passes = { sensitiveLabels: labels };
    });
  assert.equal(
    executionDigest(labelled(['auth', 'payments', 'security'], 'solo')),
    executionDigest(s),
  );
  assert.notEqual(executionDigest(labelled(['billing'], 'solo')), executionDigest(s));
  assert.equal(executionDigest(labelled(['billing'])), executionDigest(thin), 'вне solo — прежний');
  const outside = policy((p) => {
    p.thinFlow = 'solo';
  });
  assert.ok(
    policyIssues(outside).some(
      (i) => i.code === 'INVALID_INPUT' && i.path.join('.') === 'thinFlow',
    ),
  );
  assert.deepEqual(
    policyIssues(
      policy((p) => {
        p.thinFlow = 'works';
      }),
    ),
    [],
  );
  assert.match(modeReport(s).line, /поток solo \(harnessMode: thin, thinFlow: solo/);
  assert.match(modeReport(s).lineEn, /solo flow/);
  assert.match(
    modeReport(thin).line,
    /^режим: тонкий \(harnessMode: thin, alpha\.73, поток works\)/,
  );
});

test('solo: validate отклоняет regressionGates; plan-request — по работе на репозиторий; plan-check советует THIN_SOLO_PLAN_SIZE', () => {
  const s = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'solo';
    const unit = p.repositories[0].gates[0];
    p.repositories[0].gates.push({ ...unit, id: 'e2e', report: { type: 'junit', path: 'e.xml' } });
  });
  const raw = structuredClone(example('graph')) as Record<string, any>;
  raw.orders[0].regressionGates = ['e2e'];
  const graph: WorkGraph = workGraphSchema.parse(raw);
  const refused = validationIssues(graph, s).filter((i) =>
    i.path.join('.').endsWith('regressionGates'),
  );
  assert.ok(
    refused.some((i) => /thinFlow: solo не исполняет regressionGates/.test(i.message)),
    JSON.stringify(refused),
  );
  // В потоке works те же regressionGates допустимы.
  const works = policy((p) => {
    p.harnessMode = 'thin';
    const unit = p.repositories[0].gates[0];
    p.repositories[0].gates.push({ ...unit, id: 'e2e', report: { type: 'junit', path: 'e.xml' } });
  });
  assert.deepEqual(
    validationIssues(graph, works).filter((i) => /solo/.test(i.message)),
    [],
  );
  // Советы: две работы одного репозитория — THIN_SOLO_PLAN_SIZE; 3–5 не советуется.
  const orders = (repos: string[]) =>
    repos.map((repositoryId, i) => ({
      id: `W-${i}`,
      repositoryId,
      writeScope: [`src/w${i}`],
      dependsOn: [],
    }));
  const two = thinAdvice(s, orders(['app', 'app']));
  assert.equal(two.length, 1);
  assert.match(two[0]!, /^THIN_SOLO_PLAN_SIZE: у репозитория app работ 2 \(W-0, W-1\)/);
  assert.deepEqual(thinAdvice(s, orders(['app'])), [], 'одна работа — без совета о 3–5');
  assert.deepEqual(thinAdvice(s, orders(['app', 'web'])), []);
  assert.match(thinAdvice(works, orders(['app']))[0] ?? '', /^THIN_PLAN_SIZE/);
  // Запрос плана: раздел solo вместо 3–5, по работе на репозиторий.
  const facts = {
    repositories: [{ id: 'app', name: 'app', kind: 'app', path: '.' }],
    roles: [{ repositoryId: 'app', roles: [{ id: 'developer' }] }],
    gates: [],
    contextPacks: [],
    resources: [],
    contracts: [],
  } as any;
  const request = planningRequest({ brief: 'Greet', facts, thin: true, solo: true });
  assert.equal(request.recommendedTasks, 1);
  assert.ok(request.prompt.includes(SOLO_TASK_SIZE_SECTION));
  assert.doesNotMatch(request.prompt, /plan 3–5 tasks/);
  assert.match(SOLO_TASK_SIZE_SECTION, /exactly one task per repository/);
  assert.match(SOLO_TASK_SIZE_SECTION, /fast handover checks/);
  assert.match(SOLO_TASK_SIZE_SECTION, /Do not set regressionGates/);
});

test('solo: retry --start-over в нити — дерево, ветка и сессия нити заново от цели', async () => {
  const ctx = solo({
    maxAttempts: 1,
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': wrong, 'src/extra.js': '//x\n' })),
        rec({ ...implement(), observe: ['src/extra.js'] }),
        rec(implement({ 'src/bye.js': bye })),
      ],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [first] = ctx.attempts('add-greeting');
  assert.equal(first!.failureKind, 'gate');
  ctx.h().engine.retry('add-greeting', { reason: 'начать заново', startOver: true });
  await ctx.run();
  const [, second] = ctx.attempts('add-greeting');
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(second!.worktree, first!.worktree, 'та же нить');
  assert.equal(second!.writerSession?.mode, 'fresh');
  assert.notEqual(second!.writerSession?.id, first!.writerSession?.id);
  const observed = JSON.parse(readFileSync(`${ctx.scenarioPath}.writer.1.observed`, 'utf8'));
  assert.equal(observed['src/extra.js'], null, 'дерево — заново от цели');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(
    b!.writerSession?.id,
    second!.writerSession?.id,
    'следующая работа — сессия после сброса',
  );
});

test('guide solo: поток ведущего — одна работа на репозиторий, вопросы о продукте до регистрации, исправления выпуска в той же сессии', () => {
  const s = guideSection('solo');
  assert.ok(s.text.length <= 8000, `${s.text.length} знаков`);
  for (const rule of [
    /One work per repository/,
    /THIN_SOLO_PLAN_SIZE/,
    /Product questions first/,
    /record each in the task source.*`lead end --waiting owner`.*register the work after it/s,
    /No `regressionGates`/,
    /resumes the same session/,
    /one fixes work per repository per\s+round/,
    /definition the work changed.*runs there too/s,
    /release done/,
  ])
    assert.match(s.text, rule);
  assert.match(guideSection('thin').text, /\$H guide solo/);
});

test('solo (alpha.80): правка конфигурации gate вне поручения — этот gate исполняется на сдаче; провал — исполнителю с хвостом, следующая работа без такой правки его не исполняет', async () => {
  const e2e = `
const fs = require('fs');
const i = process.argv.indexOf('--config');
const config = fs.readFileSync(process.argv[i + 1], 'utf8');
if (config.includes('broken')) { console.error('e2e: JUnit report not at the declared report.path'); process.exit(1); }
console.log('e2e ok');
`;
  const ctx = solo({
    files: { 'e2e/run.js': e2e, 'e2e/e2e.config.js': 'ok\n' },
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push({
        id: 'browser',
        kind: 'check',
        command: [process.execPath, 'e2e/run.js', '--config', 'e2e/e2e.config.js'],
      });
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) {
        o.gates = ['unit'];
        o.writeScope = ['src', 'e2e'];
      }
    },
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': greet, 'e2e/e2e.config.js': 'broken\n' })),
        rec(implement({ 'e2e/e2e.config.js': 'ok, rewritten\n' })),
        rec(implement({ 'src/bye.js': bye })),
      ],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  const browser = (x: typeof first & object) =>
    x.evidence.filter(
      (e) => e.kind === 'test' && e.gate === 'browser' && e.phase === 'integration',
    );
  assert.equal(first!.failureKind, 'gate', first!.error);
  assert.equal(browser(first!).at(-1)?.passed, false, 'gate вне поручения исполнен и упал');
  assert.ok(
    first!.evidence.some((e) => e.kind === 'test' && e.gate === 'unit' && e.passed),
    'свои gates — раньше',
  );
  // Стадия замеров называет причину; артефакт — пути.
  assert.ok(
    (first!.timings ?? []).some((t) => t.stage === 'integration-gate-config-changed:browser'),
    JSON.stringify(first!.timings?.map((t) => t.stage)),
  );
  // Хвост провала — в продолжении той же сессии.
  assert.equal(second!.writerSession?.id, first!.writerSession?.id);
  assert.match(ctx.prompt(1), /JUnit report not at the declared report\.path/);
  assert.match(ctx.prompt(0), /the harness also runs that gate at the handover/);
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(
    browser(second!).at(-1)?.passed,
    true,
    'конфигурация всё ещё изменена — gate снова исполнен',
  );
  const record = JSON.parse(
    readFileSync(
      join(
        dirname(dirname(second!.worktree!)),
        'artifacts',
        second!.id,
        'integration',
        'config-gates.json',
      ),
      'utf8',
    ),
  );
  assert.deepEqual(record.gates, [{ gate: 'browser', paths: ['e2e/e2e.config.js'] }]);
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.deepEqual(browser(b!), [], 'правка без конфигурации gate — gate не исполняется');
});

test('ревью alpha.80 L6: свой gate, пропущенный как неприменимый (when), чью конфигурацию правка задела, исполняется на сдаче', async () => {
  const ctx = solo({
    files: {
      // Раннер `playwright` без --config: его конфигурация по умолчанию в
      // каталоге gate — не путь команды и потому не неявный вход применимости.
      'e2e/playwright':
        "require('fs').readFileSync('playwright.config.ts'); console.log('e2e ok');\n",
      'playwright.config.ts': 'export default {};\n',
    },
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push({
        id: 'browser',
        kind: 'check',
        command: [process.execPath, 'e2e/playwright'],
        when: { paths: ['e2e/specs/**'] },
      });
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) {
        o.gates = ['unit', 'browser'];
        o.writeScope = ['src', 'e2e', 'playwright.config.ts'];
      }
    },
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': greet })),
        rec(
          implement({
            'src/bye.js': bye,
            'playwright.config.ts': 'export default { retries: 1 };\n',
          }),
        ),
      ],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  const ran = (x: typeof a) =>
    x!.evidence.some((e) => e.kind === 'test' && e.gate === 'browser' && e.phase === 'integration');
  // Первая работа: зелёного SHA ещё нет — gate исполняется как применимый.
  assert.ok(ran(a));
  assert.equal(
    (a!.timings ?? []).some((t) => t.stage.startsWith('integration-gate-config-changed:')),
    false,
  );
  // Вторая: when не задет (неприменим), но правка задела конфигурацию — исполнен.
  assert.ok(
    b!.evidence.some((e) => e.kind === 'not-applicable' && e.gate === 'browser'),
    JSON.stringify(b!.evidence.map((e) => [e.gate, e.kind])),
  );
  assert.ok(ran(b), JSON.stringify(b!.evidence.map((e) => [e.gate, e.kind])));
  assert.ok(
    (b!.timings ?? []).some((t) => t.stage === 'integration-gate-config-changed:browser'),
    JSON.stringify(b!.timings?.map((t) => t.stage)),
  );
});

test('ревью alpha.80 M1: маркеры конфликта в правке — обратно исполнителю с файлами, без gates', async () => {
  const marked =
    "<<<<<<< HEAD\nexports.greet = (name) => 'Hi ' + name;\n=======\n" + greet + '>>>>>>> target\n';
  const ctx = solo({
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': marked })),
        rec(implement()),
        rec(implement({ 'src/bye.js': bye })),
      ],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  assert.equal(first!.failureKind, 'unfinished', first!.error);
  assert.match(first!.error ?? '', /Маркеры конфликта в правке: src\/greet\.js/);
  assert.equal(
    first!.evidence.some((e) => e.kind === 'test'),
    false,
    'gates не исполнялись',
  );
  assert.match(ctx.prompt(1), /Маркеры конфликта в правке: src\/greet\.js/);
  assert.equal(second!.status, 'succeeded', second!.error);
});

// alpha.81 (решение владельца): чувствительная работа (метки security,
// payments, auth или review.passes.sensitiveLabels) в потоке solo проходит
// независимое ревью сдачи, как в потоке works; обычная — без него.
test('solo (alpha.81): чувствительная работа — ревью сдачи со вторым проходом и записью ревью; обычная — без ревью; проверка получателя согласована', async () => {
  const ctx = solo({
    graph: (g: Record<string, any>) => {
      g.orders[0].labels = ['payments'];
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.ok(
    a!.evidence.some(
      (e) =>
        e.kind === 'review' &&
        e.gate === 'independent-review' &&
        e.phase === 'integration' &&
        e.passed,
    ),
    'чувствительная работа: запись ревью сдачи',
  );
  assert.equal(
    b!.evidence.some((e) => e.kind === 'review'),
    false,
    'обычная работа solo: ревью сдачи нет',
  );
  // Ревью плана и ревью сдачи чувствительной работы; второй проход — по
  // режиму sensitive (по умолчанию always). Обычная работа reviewer не зовёт.
  assert.equal(ctx.calls('codex', 'reviewer'), 2, 'план + ревью сдачи чувствительной работы');
  const record = a!.evidence.find((e) => e.kind === 'review')!;
  assert.equal(record.reviewPasses?.mode, 'always');
  assert.equal(record.reviewPasses?.sensitive, 'payments');
  assert.match(
    ctx.prompt(0),
    /labelled "payments": sensitive works are reviewed at every handover/,
  );
  assert.doesNotMatch(ctx.prompt(0), /accepts without a review of the handover/);
  // Проверка у получателя: чувствительная работа требует записи ревью и в solo.
  const read = (work: string) =>
    ctx.h().engine.read((v) => ({
      result: runResult(v.attempts(work)[0]!, '0.1.0-test'),
      order: v.work(work)!.order,
    }));
  const context = (order: any) => ({
    order,
    graphId: ctx.graph.id,
    contracts: [],
    policy: ctx.policy,
    contextDigest: null,
  });
  const review = (p: string[]) => p.filter((x) => /independent-review/.test(x));
  const sensitive = read('add-greeting');
  assert.deepEqual(review(resultProblems(sensitive.result, context(sensitive.order))), []);
  const stripped = {
    ...sensitive.result,
    evidence: sensitive.result.evidence.filter((e) => e.kind !== 'review'),
  };
  assert.ok(
    review(resultProblems(stripped, context(sensitive.order))).length > 0,
    'чувствительная работа solo без записи ревью — отказ получателя',
  );
  const plain = read('add-farewell');
  assert.deepEqual(review(resultProblems(plain.result, context(plain.order))), []);
  // Честная строка итога: обычная работа solo принята механическими
  // проверками сдачи, ревью — у выпуска; чувствительная — с ревью сдачи.
  const status = ctx.h().status();
  const line = (id: string) => status.works.find((w) => w.id === id)!.stage;
  assert.match(line('add-farewell').line, /^add-farewell: принято \(ревью — на выпуске\);/);
  assert.match(line('add-farewell').lineEn, /^add-farewell: accepted \(review at release\);/);
  assert.match(line('add-greeting').line, /^add-greeting: принято;/);
  const stage0 = (id: string) => status.works.find((w) => w.id === id)!.stage.line;
  // Одобренное ревью выпуска (настоящий review-release, fake reviewer) снимает
  // приписку: работа проверена ревью выпуска.
  const round = await ctx.h().reviewRelease({});
  assert.equal(round.kind, 'release');
  assert.equal(round.approved, true, round.summary);
  assert.match(
    stage0('add-farewell'),
    /^add-farewell: принято \(ревью — на выпуске\);/,
    'до раунда',
  );
  const after = ctx.h().status();
  const stage = (id: string) => after.works.find((w) => w.id === id)!.stage;
  assert.match(stage('add-farewell').line, /^add-farewell: принято;/);
});

test('solo (alpha.81): review.passes.sensitiveLabels задаёт свои метки — работа с меткой из списка проходит ревью сдачи, метка вне списка — нет', async () => {
  const ctx = solo({
    policy: (p: any) => {
      p.review.passes = { sensitiveLabels: ['billing'] };
    },
    graph: (g: Record<string, any>) => {
      g.orders[0].labels = ['billing'];
      g.orders[1].labels = ['security'];
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.ok(a!.evidence.some((e) => e.kind === 'review' && e.passed));
  assert.equal(
    b!.evidence.some((e) => e.kind === 'review'),
    false,
  );
});

/** Раунд ревью выпуска в состоянии (alpha.82): следующие работы — исправления выпуска. */
function releaseRound(ctx: ReturnType<typeof solo>) {
  const h = ctx.open();
  const sha = ctx.head();
  const digest = (c: string) => c.repeat(64);
  h.store.transact('lead.recorded', (tx) =>
    tx.putLocal('code-reviews', WORKSPACE_OWNER, 'release-round-1', {
      id: 'release-round-1',
      kind: 'release',
      acceptance: false,
      subject: digest('a'),
      repositoryId: ctx.policy.repositories[0]!.id,
      role: 'developer',
      refs: { base: sha, head: sha },
      base: sha,
      head: sha,
      mergeBase: sha,
      files: [],
      filesTotal: 0,
      commits: 0,
      diffDigest: digest('b'),
      round: 1,
      at: new Date().toISOString(),
      approved: false,
      summary: 'blockers',
      authorRuntime: 'claude',
      reviewerRuntime: 'codex',
      sameVendor: false,
      reviewerBinding: digest('c'),
      findings: [],
      artifact: 'release-review.md',
    }),
  );
  h.close();
}

// Дешёвый `env-check` (`when.always`, вне поручения): новая настройка в
// src/env.js без строки в env/example — провал. `docs-check` — дешёвый с
// `when.paths`; `suite` (test) и `browser-ui` (ui) — не дешёвые, упали бы.
const envCheck = `
const fs = require('fs');
const src = fs.existsSync('src/env.js') ? fs.readFileSync('src/env.js', 'utf8') : '';
const doc = fs.existsSync('env/example') ? fs.readFileSync('env/example', 'utf8') : '';
if (src.includes('NEW_SETTING') && !doc.includes('NEW_SETTING')) { console.error('env-check: NEW_SETTING missing in env/example'); process.exit(1); }
console.log('env ok');
`;
const fail = [process.execPath, '-e', 'process.exit(1)'];
function releaseFixCtx(edit?: (p: Record<string, any>) => void) {
  return solo({
    files: { 'scripts/env-check.js': envCheck },
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push(
        {
          id: 'env-check',
          kind: 'check',
          command: [process.execPath, 'scripts/env-check.js'],
          when: { always: true },
        },
        {
          id: 'docs-check',
          kind: 'check',
          command: [process.execPath, '-e', "console.log('docs ok')"],
          when: { paths: ['docs/**'] },
        },
        { id: 'browser-ui', kind: 'check', command: fail, ui: { type: 'browser' } },
        {
          id: 'suite',
          kind: 'test',
          command: fail,
          report: { type: 'junit', path: 'suite.xml' },
        },
      );
      edit?.(p);
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) {
        o.gates = ['unit'];
        o.writeScope = ['src', 'env', 'docs'];
      }
    },
    scenario: {
      writer: [
        rec(
          implement({ 'src/greet.js': greet, 'src/env.js': 'module.exports = "NEW_SETTING";\n' }),
        ),
        rec(implement({ 'env/example': 'NEW_SETTING=1\n' })),
        rec(implement({ 'src/bye.js': bye, 'docs/env.md': 'NEW_SETTING\n' })),
      ],
      reviewer: approve(),
    },
  });
}
type Attempt = NonNullable<ReturnType<ReturnType<typeof solo>['attempts']>[number]>;
const ranGate = (x: Attempt, gate: string) =>
  x.evidence.filter((e) => e.kind === 'test' && e.gate === gate && e.phase === 'integration');
const stages = (x: Attempt) => (x.timings ?? []).map((t) => t.stage);

test('solo (alpha.82): сдача исправления выпуска исполняет дешёвый gate вне поручения; провал — исполнителю с хвостом; ui и test gates — нет', async () => {
  const ctx = releaseFixCtx();
  releaseRound(ctx);
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  assert.equal(first!.failureKind, 'gate', `env-check упал на сдаче: ${first!.error}`);
  assert.equal(ranGate(first!, 'env-check').at(-1)?.passed, false, 'env-check исполнен и упал');
  assert.ok(
    stages(first!).includes('integration-gate-release-fix:env-check'),
    JSON.stringify(stages(first!)),
  );
  assert.ok(
    first!.evidence.some((e) => e.kind === 'test' && e.gate === 'unit' && e.passed),
    'свои gates — раньше',
  );
  for (const x of [first!, second!]) {
    assert.deepEqual(ranGate(x, 'suite'), [], 'test gate вне поручения не исполняется');
    assert.deepEqual(ranGate(x, 'browser-ui'), [], 'ui gate вне поручения не исполняется');
  }
  // Писатель знал о дешёвых проверках; хвост — в продолжении той же сессии.
  assert.match(ctx.prompt(0), /counts as a release fix/, 'текст исполнителю');
  assert.match(ctx.prompt(0), /env-check: \S+ scripts\/env-check\.js/, 'команда env-check названа');
  assert.equal(second!.writerSession?.id, first!.writerSession?.id, 'та же сессия');
  assert.match(ctx.prompt(1), /NEW_SETTING missing in env\/example/, 'хвост провала исполнителю');
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(ranGate(second!, 'env-check').at(-1)?.passed, true, 'env-check снова исполнен');
  const record = JSON.parse(
    readFileSync(
      join(
        dirname(dirname(second!.worktree!)),
        'artifacts',
        second!.id,
        'integration',
        'release-fix-gates.json',
      ),
      'utf8',
    ),
  );
  assert.deepEqual(
    { gates: record.gates, notApplicable: record.notApplicable },
    { gates: [{ gate: 'env-check' }], notApplicable: ['docs-check'] },
    'список и причина — в артефактах; docs/ не задеты — docs-check неприменим',
  );
  assert.deepEqual(ranGate(second!, 'docs-check'), [], 'неприменимый дешёвый gate не исполняется');
  // Следующая работа: env-check (always) — снова; docs-check — правка docs/.
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(ranGate(b!, 'env-check').at(-1)?.passed, true, 'always — всегда');
  assert.equal(ranGate(b!, 'docs-check').at(-1)?.passed, true, 'правка задела when.paths');
});

test('solo (alpha.82): работа до раунда ревью выпуска дешёвые gates вне поручения не исполняет', async () => {
  const ctx = releaseFixCtx();
  await ctx.run();
  const [first] = ctx.attempts('add-greeting');
  assert.equal(first!.status, 'succeeded', first!.error);
  assert.deepEqual(ranGate(first!, 'env-check'), [], 'не исправление — env-check не исполнен');
  assert.equal(
    stages(first!).some((s) => s.startsWith('integration-gate-release-fix:')),
    false,
    JSON.stringify(stages(first!)),
  );
  assert.doesNotMatch(ctx.prompt(0), /counts as a release fix/, 'без текста исправления');
  assert.match(ctx.prompt(0), /heavy suites[^]*env-check:/, 'env-check — среди прочих gates');
});

test('solo (alpha.82): gate с изменённой конфигурацией и дешёвый одновременно исполняется один раз', async () => {
  const e2e = `
const fs = require('fs');
const config = fs.readFileSync(process.argv[process.argv.indexOf('--config') + 1], 'utf8');
if (config.includes('broken')) { console.error('e2e broken'); process.exit(1); }
console.log('e2e ok');
`;
  const ctx = solo({
    files: { 'e2e/run.js': e2e, 'e2e/e2e.config.js': 'ok\n' },
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push({
        id: 'browser',
        kind: 'check',
        command: [process.execPath, 'e2e/run.js', '--config', 'e2e/e2e.config.js'],
      });
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) {
        o.gates = ['unit'];
        o.writeScope = ['src', 'e2e'];
      }
    },
    scenario: {
      writer: [
        rec(implement({ 'src/greet.js': greet, 'e2e/e2e.config.js': 'ok, rewritten\n' })),
        rec(implement({ 'src/bye.js': bye })),
      ],
      reviewer: approve(),
    },
  });
  releaseRound(ctx);
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(ranGate(a!, 'browser').length, 1, 'gate из обоих списков — один раз');
  assert.deepEqual(
    stages(a!).filter((s) => s.endsWith(':browser') && s.startsWith('integration-gate-')),
    ['integration-gate-config-changed:browser'],
    JSON.stringify(stages(a!)),
  );
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(ranGate(b!, 'browser').length, 1, 'без правки конфигурации — как дешёвый');
  assert.ok(
    stages(b!).includes('integration-gate-release-fix:browser'),
    JSON.stringify(stages(b!)),
  );
});

test('поток works (alpha.82): раунд ревью выпуска не добавляет дешёвых gates на сдаче', async () => {
  const ctx = releaseFixCtx((p) => {
    delete p.thinFlow;
  });
  releaseRound(ctx);
  await ctx.run();
  const [first] = ctx.attempts('add-greeting');
  assert.equal(first!.status, 'succeeded', first!.error);
  assert.deepEqual(ranGate(first!, 'env-check'), [], 'works — env-check не исполнен');
  assert.equal(
    stages(first!).some((s) => s.startsWith('integration-gate-release-fix:')),
    false,
    JSON.stringify(stages(first!)),
  );
});

// alpha.83: дешёвый gate с тем же запуском (команда и каталог), что gate
// поручения, на сдаче исправления не повторяется; шаг пишет список и пустым
// — с причиной; gate сдачи вне поручения — одна запись замеров.
test('solo (alpha.83): дешёвый gate с той же командой, что gate поручения, не повторяется; пустой список — артефакт с причиной', async () => {
  const lint = [process.execPath, '-e', "console.log('lint ok')"];
  const ctx = solo({
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push(
        { id: 'lint', kind: 'check', command: lint },
        { id: 'lint-copy', kind: 'check', command: lint },
      );
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) o.gates = ['unit', 'lint'];
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  releaseRound(ctx);
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.deepEqual(ranGate(a!, 'lint-copy'), [], 'тот же запуск — не повторяется');
  assert.equal(ranGate(a!, 'lint').length, 1);
  assert.doesNotMatch(ctx.prompt(0), /lint-copy/, 'исполнителю не назван');
  const record = JSON.parse(
    readFileSync(
      join(
        dirname(dirname(a!.worktree!)),
        'artifacts',
        a!.id,
        'integration',
        'release-fix-gates.json',
      ),
      'utf8',
    ),
  );
  assert.deepEqual(record, {
    reason: 'release fix: cheap gates of the repository',
    gates: [],
    empty: 'every cheap gate of the repository is already in the order',
    sameRunAsOrder: [{ gate: 'lint-copy', of: 'lint' }],
  });
});

// Ревью alpha.83 B3: двойник gate поручения, пропущенного как неприменимый
// (`when.paths` не задет), на сдаче исправления исполняется — его запуска не было.
test('solo (ревью alpha.83 B3): дешёвый двойник неприменимого gate поручения исполняется на сдаче исправления', async () => {
  const lint = [process.execPath, '-e', "console.log('lint ok')"];
  const ctx = solo({
    policy: (p: Record<string, any>) => {
      p.repositories[0].gates.push(
        { id: 'lint', kind: 'check', command: lint, when: { paths: ['docs/**'] } },
        { id: 'lint-copy', kind: 'check', command: lint },
      );
    },
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) o.gates = ['unit', 'lint'];
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  releaseRound(ctx);
  await ctx.run();
  // Первая работа: зелёного SHA у lint нет — он исполняется, двойник — нет.
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(ranGate(a!, 'lint').length, 1);
  assert.deepEqual(ranGate(a!, 'lint-copy'), [], 'тот же запуск исполнен — не повторяется');
  // Вторая: docs/ не задеты, lint прошёл — свой lint неприменим, двойник исполняется.
  const [b] = ctx.attempts('add-farewell');
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.deepEqual(
    ranGate(b!, 'lint'),
    [],
    'docs/ не задеты — свой lint неприменим и неявной предпосылкой не исполняется',
  );
  assert.equal(ranGate(b!, 'lint-copy').at(-1)?.passed, true, 'двойник исполнен');
  assert.ok(
    stages(b!).includes('integration-gate-release-fix:lint-copy'),
    JSON.stringify(stages(b!)),
  );
  const record = JSON.parse(
    readFileSync(
      join(
        dirname(dirname(b!.worktree!)),
        'artifacts',
        b!.id,
        'integration',
        'release-fix-gates.json',
      ),
      'utf8',
    ),
  );
  assert.deepEqual(record.gates, [{ gate: 'lint-copy' }]);
  assert.equal(record.sameRunAsOrder, undefined);
});

test('solo (alpha.83): gate сдачи исправления — одна запись замеров под своей стадией', async () => {
  const ctx = releaseFixCtx();
  releaseRound(ctx);
  await ctx.run();
  const [first, second] = ctx.attempts('add-greeting');
  for (const x of [first!, second!]) {
    const s = stages(x);
    assert.equal(
      s.filter((t) => t === 'integration-gate-release-fix:env-check').length,
      1,
      JSON.stringify(s),
    );
    assert.equal(s.includes('integration-test:env-check'), false, JSON.stringify(s));
    assert.equal(
      s.filter((t) => t === 'integration-test:unit').length,
      1,
      'свой gate — как прежде',
    );
  }
});

// alpha.83: исправление выпуска (работа, впервые зарегистрированная после
// раунда ревью выпуска её репозитория) в solo ревью сдачи не проходит при
// любых метках — сразу за ней идёт раунд выпуска. Признак записан при
// регистрации (`work-seen.releaseFix`); сдача, приёмка движка и проверка
// получателя читают его одинаково.
test('solo (alpha.83): исправление выпуска с меткой auth — без ревью сдачи; признак записан при регистрации; получатель согласован', async () => {
  const ctx = solo({
    graph: (g: Record<string, any>) => {
      for (const o of g.orders) o.labels = ['auth'];
    },
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  releaseRound(ctx);
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  for (const x of [a!, b!])
    assert.equal(
      x.evidence.some((e) => e.kind === 'review'),
      false,
      'исправление выпуска: ревью сдачи нет',
    );
  assert.equal(ctx.calls('codex', 'reviewer'), 1, 'reviewer — только ревью плана');
  const seen = ctx
    .h()
    .engine.read((v) => v.local('work-seen', WORKSPACE_OWNER, 'add-greeting')?.releaseFix);
  assert.equal(seen, 'release-round-1', 'признак — ID раунда при регистрации');
  // Текст писателю: о ревью сдачи молчит; настройка — во все места.
  assert.doesNotMatch(ctx.prompt(0), /sensitive works are reviewed at every handover/);
  assert.match(
    ctx.prompt(0),
    /update in the same handover every place it lives that this release may change/,
  );
  const { result, order } = ctx.h().engine.read((v) => ({
    result: runResult(v.attempts('add-greeting')[0]!, '0.1.0-test'),
    order: v.work('add-greeting')!.order,
  }));
  const context = (releaseFix?: boolean) => ({
    order,
    graphId: ctx.graph.id,
    contracts: [],
    policy: ctx.policy,
    contextDigest: null,
    ...(releaseFix !== undefined ? { releaseFix } : {}),
  });
  const review = (p: string[]) => p.filter((x) => /independent-review/.test(x));
  assert.deepEqual(review(resultProblems(result, context(true))), [], 'получатель знает признак');
  assert.ok(
    review(resultProblems(result, context())).length > 0,
    'без признака у получателя чувствительная работа требует ревью',
  );
});

test('solo (alpha.83): работа, зарегистрированная до раунда ревью выпуска, исправлением не становится — ревью сдачи по метке', async () => {
  const ctx = solo({
    graph: (g: Record<string, any>) => {
      g.orders[0].labels = ['auth'];
      g.orders.pop();
    },
    scenario: { writer: [rec(implement())], reviewer: approve() },
  });
  // Регистрация графа без исполнения: раунд выпуска появляется позже.
  const h = ctx.open();
  h.engine.register(ctx.graph, { trusted: () => false, reachable: () => true });
  h.close();
  releaseRound(ctx);
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(
    ctx.h().engine.read((v) => v.local('work-seen', WORKSPACE_OWNER, 'add-greeting')?.releaseFix),
    undefined,
  );
  assert.ok(
    a!.evidence.some((e) => e.kind === 'review' && e.passed),
    'основная работа с меткой auth — ревью сдачи',
  );
  // Правило «настройку — во все места» — по тому же признаку, что ревью:
  // основная работа его не получает; дешёвые gates раунда — как прежде.
  assert.doesNotMatch(ctx.prompt(0), /update in the same handover every place it lives/);
  assert.match(ctx.prompt(0), /counts as a release fix/);
});
