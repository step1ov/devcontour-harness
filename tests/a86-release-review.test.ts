/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.86, механика раунда ревью выпуска: повтор упавшего шага setup
 * прогона gates (A2) в записи раунда; отказ после проходов не теряет их —
 * повтор того же head их не исполняет снова, отказ setup до конца проходов
 * их останавливает (A3); проход в чистом окружении идёт рядом с полным
 * прогоном, а не после него (A4). Reviewer — fixture executable (fake-codex).
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WORKSPACE_OWNER, codeReviewRecordSchema } from '../src/contracts/index.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease, type ReleaseReviewInput } from '../src/control/review-release.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { fixtureCalls, verdict } from './review-fixture.ts';

const BRIEF = '# Photos\n\nAdd photos.\n';
const NOOP_TEARDOWN = { id: 'down', command: [process.execPath, '-e', '0'], timeoutMs: 60_000 };

function fixture(patch: (p: Record<string, any>, root: string) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-release-')));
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
  const head = commit({ 'src/photos.js': 'exports.photos = [];\n' }, 'photos');
  const scenarioPath = join(root, 'scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  scenario({ reviewer: verdict(true) });
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath, FIXTURE_ROOT: root } };
    p.release = { review: 'required', cleanEnvGates: [] };
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      junit('<testcase classname="app" name="ok"/>'),
    ];
    patch(p, root);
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
    setupRetryBackoffMs: 10,
  };
  const review = (input: Partial<ReleaseReviewInput> = {}) =>
    reviewRelease(ctx, {
      base,
      head,
      inputs: { brief: { path: join(root, 'brief.md'), text: BRIEF } },
      subject: 'a86',
      ...input,
    });
  const reviewerCalls = () =>
    fixtureCalls(scenarioPath, 'codex', 'reviewer') +
    fixtureCalls(scenarioPath, 'claude', 'reviewer');
  return {
    ...env,
    root,
    app,
    git,
    base,
    head,
    policy,
    scenario,
    scenarioPath,
    review,
    reviewerCalls,
    state,
  };
}

/** Шаг setup: ждёт `sleepMs`, затем проходит, только если есть файл `ok` в корне fixture. */
const setupStep = (sleepMs: number) => ({
  id: 'compose-build',
  command: [
    process.execPath,
    '-e',
    `const fs = require('fs'), path = require('path');
const root = process.env.FIXTURE_ROOT;
fs.appendFileSync(path.join(root, 'setup.runs'), 'x');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${sleepMs});
if (!fs.existsSync(path.join(root, 'ok'))) { console.error('pnpm install: ERR_PNPM_META_FETCH_FAIL'); process.exit(1); }`,
  ],
  timeoutMs: 60_000,
});
const setupRuns = (root: string) =>
  existsSync(join(root, 'setup.runs')) ? readFileSync(join(root, 'setup.runs'), 'utf8').length : 0;

test('alpha.86 A2: упавший шаг setup прогона gates ревью выпуска повторяется; прошедший повтор — в записи раунда (gatesRun.setupRetries)', async () => {
  const f = fixture((p) => {
    // Первый запуск занимает метку и падает; повтор проходит.
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'flaky-build',
          command: [
            process.execPath,
            '-e',
            `const fs = require('fs'), path = require('path');
try { fs.mkdirSync(path.join(process.env.FIXTURE_ROOT, 'first')); console.error('registry timeout'); process.exit(1); } catch {}`,
          ],
          timeoutMs: 60_000,
        },
      ],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  assert.equal(r.gatesRun?.passed, true);
  assert.deepEqual(
    r.gatesRun?.setupRetries?.map((x) => ({ ...x, first: x.first.slice(0, 26) })),
    [
      {
        stage: 'setup',
        step: 'flaky-build',
        mode: 'repeat',
        ok: true,
        first: 'Шаг flaky-build: exit=1; t',
      },
    ],
  );
});

test('alpha.86 A3: setup упал и после повтора — отказ без раунда; проходы, закончившиеся до отказа, хранятся по запросу: повтор того же head их не исполняет снова, раунд называет попытку', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = {
      setup: [setupStep(1500)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1.*повтор после паузы/s);
  assert.equal(setupRuns(f.root), 2, 'шаг и один повтор');
  const calls = f.reviewerCalls();
  assert.ok(calls >= 1, 'проходы закончились до отказа');
  const rounds = f.engine.read((v) => v.locals('code-reviews', WORKSPACE_OWNER).length);
  assert.equal(rounds, 0, 'раунда нет');
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(readdirSync(passesDir).length, 1, 'итог проходов сохранён');

  // Окружение исправлено: тот же head — проходы не исполняются снова.
  writeFileSync(join(f.root, 'ok'), '');
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.equal(f.reviewerCalls(), calls, 'reviewer не вызывался снова');
  assert.match(r.passesFrom ?? '', /^RR-/);
  assert.equal(r.round, 1);
  assert.equal(readdirSync(passesDir).length, 0, 'раунд записан — итог проходов убран');

  // Новый head — другой запрос: проходы исполняются.
  const next = f.git('rev-parse', 'HEAD');
  const head2 = (() => {
    writeFileSync(join(f.app, 'src/more.js'), 'exports.more = 1;\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'more');
    return f.git('rev-parse', 'HEAD');
  })();
  assert.notEqual(head2, next);
  const r2 = await f.review({ head: head2 });
  assert.equal(r2.passesFrom, undefined);
  assert.ok(f.reviewerCalls() > calls);
});

test('alpha.86 A3: setup упал раньше конца проходов — проходы остановлены, итог не хранится', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = { setup: [setupStep(0)], ready: [], teardown: [NOOP_TEARDOWN] };
  });
  f.scenario({ reviewer: { ...verdict(true), sleepMs: 20_000 } });
  const started = Date.now();
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
  assert.ok(Date.now() - started < 15_000, `проход остановлен: ${Date.now() - started} мс`);
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(existsSync(passesDir) ? readdirSync(passesDir).length : 0, 0);
});

test('alpha.86 A4: проход в чистом окружении начинается рядом с полным прогоном, а не после него', async () => {
  const f = fixture((p, root) => {
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      `const fs = require('fs'), path = require('path');
const kind = process.env.DEVCONTOUR_RUN_ID ? 'full' : 'clean';
const log = path.join(${JSON.stringify(root)}, 'gate.log');
fs.appendFileSync(log, JSON.stringify({ kind, at: 'start', t: Date.now() }) + '\\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
fs.appendFileSync(log, JSON.stringify({ kind, at: 'end', t: Date.now() }) + '\\n');
${junit('<testcase classname="app" name="ok"/>')}`,
    ];
  });
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.deepEqual(r.cleanEnv && { gates: r.cleanEnv.gates, passed: r.cleanEnv.passed }, {
    gates: ['unit'],
    passed: true,
  });
  const events = readFileSync(join(f.root, 'gate.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { kind: string; at: string; t: number });
  const at = (kind: string, a: string) => events.find((e) => e.kind === kind && e.at === a)!.t;
  assert.ok(
    at('clean', 'start') < at('full', 'end'),
    `чистый проход начат до конца полного прогона: ${JSON.stringify(events)}`,
  );
});

test('alpha.86 A2–A4 только в потоке agent: ревью выпуска без договора из файлов (pair, lead) шаг setup не повторяет и проходы не хранит', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = { setup: [setupStep(800)], ready: [], teardown: [NOOP_TEARDOWN] };
  });
  await assert.rejects(
    f.review({ inputs: undefined, subject: undefined }),
    (e: unknown) => e instanceof Error && !/повтор после паузы/.test(e.message),
  );
  assert.equal(setupRuns(f.root), 1, 'без повтора');
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(existsSync(passesDir) ? readdirSync(passesDir).length : 0, 0);
});
