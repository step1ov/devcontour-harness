/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.87, механика раунда ревью выпуска потока agent: находка
 * провалившегося gate называет журнал, отчёт и имена переменных окружения
 * прогона, а сообщение исправлений — правило «журнал до правки» (A1); gate,
 * красный и в записанном полном прогоне на базе цикла, помечен
 * (`redAtBase`, журнал прогона на базе) и всё так же блокирует (A2);
 * читатель итога gates на базе (`baseGatesResult`).
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { codeReviewRecordSchema } from '../src/contracts/index.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import {
  RED_AT_BASE_TEXT,
  reviewRelease,
  type ReleaseReviewInput,
} from '../src/control/review-release.ts';
import { baseGatesResult, redGates } from '../src/control/base-gates.ts';
import { GATE_LOGS_TEXT, fixMessage } from '../src/control/agent.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { verdict } from './review-fixture.ts';

const BRIEF = '# Items\n\nList items.\n';

/** Gate: падает, когда в дереве есть `src/broken`, с отчётом JUnit. */
const failingGate = [
  process.execPath,
  '-e',
  `const fs = require('fs');
if (fs.existsSync('src/broken')) { fs.writeFileSync(process.env.DEVCONTOUR_REPORT_PATH, '<testsuite><testcase classname="app" name="list"><failure message="items: 502"/></testcase></testsuite>'); console.error('items: 502'); process.exit(1); }
${junit('<testcase classname="app" name="ok"/>')}`,
];

function fixture(patch: (p: Record<string, any>) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-round-')));
  const app = join(root, 'app');
  mkdirSync(app);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: app,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();
  const commit = (files: Record<string, string>, message: string) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), text);
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const base = commit({ 'README.md': 'app\n' }, 'init');
  const head = commit({ 'src/items.js': 'exports.items = [];\n', 'src/broken': '1\n' }, 'items');
  const scenarioPath = join(root, 'scenario.json');
  writeFileSync(scenarioPath, JSON.stringify({ reviewer: verdict(true) }));
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = {
      values: { FIXTURE_SCENARIO: scenarioPath, QUEUE_USER: 'harness-user' },
    };
    p.release = { review: 'required', cleanEnvGates: [] };
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = failingGate;
    patch(p);
  });
  const state = join(root, 'state');
  mkdirSync(state);
  const env = engineOf(policy, state);
  const ctx = {
    engine: env.engine,
    policy,
    adapters: {
      codex: cliAdapter('codex', {
        executable: bin('fake-codex'),
        toolProfiles: policy.toolProfiles,
      }),
      claude: cliAdapter('claude', {
        executable: bin('fake-claude'),
        toolProfiles: policy.toolProfiles,
      }),
    },
    stateDir: state,
    repoPath: (path: string) => path,
  };
  const review = (input: Partial<ReleaseReviewInput> = {}) =>
    reviewRelease(ctx, {
      base,
      head,
      inputs: { brief: { path: join(root, 'brief.md'), text: BRIEF } },
      subject: 'a87',
      ...input,
    });
  return { root, app, git, base, head, state, policy, review };
}

/** Записанный итог `harness gates` в каталоге состояния (форма `gates-at/<id>/result.json`). */
function recordRun(
  state: string,
  id: string,
  sha: string,
  gates: { gate: string; status: string; log?: string }[],
  o: { at?: string; failFast?: boolean; interrupted?: string; file?: string } = {},
) {
  const dir = join(state, 'gates-at', id);
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(
    join(dir, o.file ?? 'result.json'),
    JSON.stringify({
      at: o.at ?? '2026-12-01T00:00:00.000Z',
      data: {
        id,
        repositoryId: 'app',
        sha,
        passed: gates.every((g) => g.status === 'passed'),
        failFast: !!o.failFast,
        ...(o.interrupted ? { interrupted: o.interrupted } : {}),
        durationMs: 1,
        gates,
        logs: dir,
      },
    }),
  );
  return dir;
}

test('alpha.87 baseGatesResult: последний полный прогон на SHA; выборочный, прерванный, fail-fast, чистый проход и другой SHA — не он', () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-base-')));
  const sha = 'a'.repeat(40);
  assert.equal(baseGatesResult(state, sha), null, 'нет gates-at — нет итога');
  const full = [
    { gate: 'unit', status: 'failed', log: '/logs/unit.log' },
    { gate: 'lint', status: 'passed' },
  ];
  recordRun(state, 'GA-1', sha, full, { at: '2026-12-01T00:00:00.000Z' });
  const later = recordRun(
    state,
    'GA-2',
    sha,
    full.map((g) => ({ ...g, status: 'passed' })),
    {
      at: '2026-12-01T01:00:00.000Z',
    },
  );
  // Позже, но не полные или не годные.
  recordRun(state, 'GA-3', sha, [{ gate: 'unit', status: 'failed' }], {
    at: '2026-12-02T00:00:00.000Z',
  });
  recordRun(state, 'GA-4', sha, full, { at: '2026-12-02T00:00:00.000Z', interrupted: 'cancel' });
  recordRun(state, 'GA-5', sha, full, { at: '2026-12-02T00:00:00.000Z', failFast: true });
  recordRun(state, 'GA-6', sha, full, { at: '2026-12-02T00:00:00.000Z', file: 'clean-env.json' });
  recordRun(state, 'GA-7', 'b'.repeat(40), full, { at: '2026-12-03T00:00:00.000Z' });
  mkdirSync(join(state, 'gates-at', 'GA-8'));
  writeFileSync(join(state, 'gates-at', 'GA-8', 'result.json'), '{not json');
  mkdirSync(join(state, 'gates-at', 'clean-env-cache'));
  const r = baseGatesResult(state, sha);
  assert.deepEqual(r, {
    runId: 'GA-2',
    logPath: later,
    gates: [
      { id: 'unit', status: 'passed', logPath: '/logs/unit.log' },
      { id: 'lint', status: 'passed' },
    ],
  });
  assert.deepEqual(redGates(r), []);
  // Явный набор gates: прогон должен назвать каждый.
  assert.equal(baseGatesResult(state, sha, { gates: ['unit', 'lint', 'e2e'] }), null);
  // Более поздний полный и красный прогон — он.
  recordRun(state, 'GA-9', sha, full, { at: '2026-12-04T00:00:00.000Z' });
  const red = baseGatesResult(state, sha);
  assert.equal(red?.runId, 'GA-9');
  assert.deepEqual(
    redGates(red).map((g) => [g.id, g.logPath]),
    [['unit', '/logs/unit.log']],
  );
});

test('alpha.87 A1: находка провалившегося gate называет журнал, отчёт и имена переменных прогона (без значений); сообщение исправлений — правило «журнал до правки»', async () => {
  const f = fixture((p) => {
    p.harnessMode = 'light';
    p.attemptEnv = { ports: ['QUEUE_PORT'], portRange: { from: 34000, to: 34999 } };
  });
  const r = await f.review();
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  assert.equal(r.approved, false);
  const gate = r.findings.find((x) => x.rule === 'controller-gate:unit')!;
  assert.ok(gate, JSON.stringify(r.findings, null, 1));
  assert.equal(gate.severity, 'blocking');
  const log = /Log: (\S+)\.(?: |$)/.exec(gate.message)?.[1];
  assert.ok(log && existsSync(log), gate.message);
  assert.ok(log.startsWith(join(f.state, 'gates-at', r.gatesRun!.id)), log);
  const report = /Test report: (\S+\.xml)\./.exec(gate.message)?.[1];
  assert.ok(report && existsSync(report), gate.message);
  const names = /values withheld\): ([^.]+)\./.exec(gate.message)?.[1]?.split(', ') ?? [];
  for (const n of ['FIXTURE_SCENARIO', 'QUEUE_USER', 'QUEUE_PORT', 'COMPOSE_PROJECT_NAME'])
    assert.ok(names.includes(n), `${n}: ${gate.message}`);
  assert.ok(!gate.message.includes('harness-user'), 'значения переменных не называются');
  assert.equal(gate.redAtBase, undefined, 'на базе записанного прогона нет — пометки нет');
  assert.equal(r.gatesRun?.redAtBase, undefined);
  assert.match(gate.message, /Fix the code so that the gate passes/);
  const text = fixMessage(r, BRIEF);
  assert.ok(text.includes(GATE_LOGS_TEXT), text);
  assert.ok(text.includes(`Log: ${log}.`), 'журнал gate — в сообщении исправлений');
  // Без находок gate — правила нет.
  assert.ok(
    !fixMessage({ ...r, findings: r.findings.filter((x) => x !== gate) }, BRIEF).includes(
      GATE_LOGS_TEXT,
    ),
  );
});

test('alpha.87 A2: gate, красный и в записанном полном прогоне на базе цикла, помечен с журналом базы и всё так же блокирует; зелёный на базе — без пометки', async () => {
  const f = fixture((p) => {
    const gates = p.repositories[0].gates as Record<string, any>[];
    gates.push({ ...structuredClone(gates[0]), id: 'api' });
  });
  const baseLog = join(f.state, 'gates-at', 'GA-base', 'artifacts', 'unit.log');
  recordRun(f.state, 'GA-base', f.base, [
    { gate: 'unit', status: 'failed', log: baseLog },
    { gate: 'api', status: 'passed' },
  ]);
  const r = await f.review();
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  assert.equal(r.approved, false, 'красный на базе gate блокирует (DA87-1)');
  const unit = r.findings.find((x) => x.rule === 'controller-gate:unit')!;
  const api = r.findings.find((x) => x.rule === 'controller-gate:api')!;
  assert.deepEqual(
    [unit.severity, unit.status, unit.redAtBase, unit.baseLog],
    ['blocking', 'open', true, baseLog],
  );
  assert.ok(unit.message.includes(`${RED_AT_BASE_TEXT} (${baseLog}; run GA-base`), unit.message);
  assert.match(
    unit.message,
    /setup\/environment problem to fix in test support, not a defect in your feature/,
  );
  assert.doesNotMatch(unit.message, /Fix the code so that the gate passes/);
  assert.equal(api.severity, 'blocking');
  assert.equal(api.redAtBase, undefined, 'зелёный на базе — без пометки');
  assert.doesNotMatch(api.message, new RegExp(RED_AT_BASE_TEXT));
  assert.deepEqual(r.gatesRun?.redAtBase, [{ gate: 'unit', run: 'GA-base', log: baseLog }]);
  const text = fixMessage(r, BRIEF);
  assert.ok(text.includes(`${RED_AT_BASE_TEXT} (${baseLog}`), 'пометка — в сообщении исправлений');

  // Pair и ведущий (без договора из файлов): пометки нет.
  const lead = await f.review({ inputs: undefined, subject: undefined });
  const leadUnit = lead.findings.find((x) => x.rule === 'controller-gate:unit')!;
  assert.equal(leadUnit.redAtBase, undefined);
  assert.equal(lead.gatesRun?.redAtBase, undefined);
});

/** Gate: в полном прогоне (переменные прогона есть) — 6 с, в чистом окружении — 0.3 с. */
const slowFullGate = [
  process.execPath,
  '-e',
  `const ms = process.env.DEVCONTOUR_RUN_ID ? 6000 : 300;
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
${junit('<testcase classname="app" name="ok"/>')}`,
];

test('alpha.87 A3: в параллельном режиме cleanEnv.durationMs — собственное время прохода, ожидание полного прогона — cleanEnv.waitMs', async () => {
  const f = fixture((p) => {
    p.harnessMode = 'light';
    p.attemptEnv = { ports: ['QUEUE_PORT'], portRange: { from: 34000, to: 34999 } };
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = slowFullGate;
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'stack-up',
          command: [
            process.execPath,
            '-e',
            'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700)',
          ],
          timeoutMs: 60_000,
        },
      ],
      ready: [],
      teardown: [{ id: 'down', command: [process.execPath, '-e', '0'], timeoutMs: 60_000 }],
    };
  });
  // Голова без поломки: gates зелёные, проход судится.
  const head = (() => {
    f.git('rm', '-q', 'src/broken');
    f.git('commit', '-qm', 'fixed');
    return f.git('rev-parse', 'HEAD');
  })();
  const r = await f.review({ head });
  assert.equal(r.approved, true, r.summary);
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  const clean = r.cleanEnv!;
  assert.equal(clean.passed, true);
  const full = r.gatesRun!.durationMs;
  assert.ok(full >= 6000, `полный прогон: ${full}`);
  // Свой setup (0.7 с) и gate (0.3 с), без ожидания 6-секундного gate полного
  // прогона (уборка стека — у обоих своя, она входит в оба времени).
  assert.ok(clean.durationMs >= 900, `проход: ${clean.durationMs}`);
  assert.ok(
    clean.durationMs <= full - 4000,
    `проход без ожидания прогона: ${clean.durationMs} при прогоне ${full}`,
  );
  assert.ok((clean.waitMs ?? 0) >= 600, `ожидание setup полного прогона: ${clean.waitMs}`);
  assert.ok(clean.durationMs + clean.waitMs! <= r.gatesRun!.wallMs + 1000);
});

test('alpha.87 A4: turns[].usage — прирост, итог сессии — sessionUsage; записи прежней версии (только накопленный usage) и смешанные читаются тем же итогом', async () => {
  const { turnUsageIncrements } = await import('../src/control/agent.ts');
  const u = (input: number, output: number) => ({
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedUsd: null,
    complete: true,
    source: 'codex-turn-events' as const,
  });
  const sum = (xs: ({ inputTokens: number | null } | undefined)[]) =>
    xs.reduce((s, x) => s + (x?.inputTokens ?? 0), 0);
  // Прежняя запись: накопленные итоги.
  const old = [
    { resumed: false, sessionId: 't', usage: u(100, 10) },
    { resumed: true, sessionId: 't', usage: u(250, 25) },
    { resumed: true, sessionId: 't', usage: u(300, 30) },
  ];
  // Новая запись: приросты и итоги сессии.
  const fresh = [
    { resumed: false, sessionId: 't', usage: u(100, 10), sessionUsage: u(100, 10) },
    { resumed: true, sessionId: 't', usage: u(150, 15), sessionUsage: u(250, 25) },
    { resumed: true, sessionId: 't', usage: u(50, 5), sessionUsage: u(300, 30) },
  ];
  // Смешанная: прежние ходы, затем ход новой версии, затем снова без sessionUsage.
  const mixed = [old[0]!, old[1]!, fresh[2]!];
  assert.equal(sum(turnUsageIncrements(old)), 300);
  assert.equal(sum(turnUsageIncrements(fresh)), 300);
  assert.equal(sum(turnUsageIncrements(mixed)), 300);
  assert.deepEqual(
    turnUsageIncrements(fresh).map((x) => x?.inputTokens),
    [100, 150, 50],
  );
});
