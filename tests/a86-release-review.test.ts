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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WORKSPACE_OWNER, codeReviewRecordSchema } from '../src/contracts/index.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { RUN_PID_MARKER } from '../src/environment/controller-temp.ts';
import { reviewRelease, type ReleaseReviewInput } from '../src/control/review-release.ts';
import { STORED_PASSES_MAX_MS, pruneStoredPasses } from '../src/control/review-code.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { close, finding, fixtureCalls, verdict } from './review-fixture.ts';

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

/** Gate, который пишет начало и конец (полный прогон или чистый проход) в `gate.log`. */
const loggedGate = (root: string) => [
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
/** Шаг setup, который пишет начало и конец в `setup.log` (два прогона — две пары). */
const loggedSetup = (root: string) => ({
  id: 'stack-up',
  command: [
    process.execPath,
    '-e',
    `const fs = require('fs'), path = require('path');
const log = path.join(${JSON.stringify(root)}, 'setup.log');
fs.appendFileSync(log, JSON.stringify({ at: 'start', t: Date.now() }) + '\\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
fs.appendFileSync(log, JSON.stringify({ at: 'end', t: Date.now() }) + '\\n');`,
  ],
  timeoutMs: 60_000,
});
const events = (file: string) =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { kind?: string; at: string; t: number });
/** Облегчённый режим с портами прогона: проход рядом с полным прогоном безопасен по портам. */
const lightPorts = (p: Record<string, any>) => {
  p.harnessMode = 'light';
  p.attemptEnv = { ports: ['API_PORT'], portRange: { from: 33000, to: 33999 } };
};

test('alpha.86 A4: проход в чистом окружении идёт рядом с полным прогоном, когда это безопасно (свои порты прогона, compose без общих имён); его setup — после setup полного прогона', async () => {
  const f = fixture((p, root) => {
    lightPorts(p);
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = loggedGate(root);
    p.repositories[0].lifecycle = {
      setup: [loggedSetup(root)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.deepEqual(r.cleanEnv && { gates: r.cleanEnv.gates, passed: r.cleanEnv.passed }, {
    gates: ['unit'],
    passed: true,
  });
  const gate = events(join(f.root, 'gate.log'));
  const at = (kind: string, a: string) => gate.find((e) => e.kind === kind && e.at === a)!.t;
  assert.ok(
    at('clean', 'start') < at('full', 'end'),
    `чистый проход начат до конца полного прогона: ${JSON.stringify(gate)}`,
  );
  // Два подъёма стека не идут разом: второй setup — после конца первого.
  const setup = events(join(f.root, 'setup.log'));
  const starts = setup.filter((e) => e.at === 'start').map((e) => e.t);
  const ends = setup.filter((e) => e.at === 'end').map((e) => e.t);
  assert.equal(starts.length, 2, JSON.stringify(setup));
  assert.ok(starts[1]! >= ends[0]!, `setup прохода после setup прогона: ${JSON.stringify(setup)}`);
});

for (const [what, patch, compose] of [
  ['не облегчённый режим (порты хоста не свои у прогона)', () => {}, undefined],
  [
    'compose с container_name',
    lightPorts,
    'services:\n  db:\n    image: postgres:16\n    container_name: app-db\n',
  ],
  [
    'compose с портом хоста числом',
    lightPorts,
    'services:\n  db:\n    image: postgres:16\n    ports:\n      - "5432:5432"\n',
  ],
  ['compose с именем проекта', lightPorts, 'name: app\nservices:\n  db:\n    image: postgres:16\n'],
  [
    'compose с портом хоста из переменной, которая не порт прогона',
    lightPorts,
    'services:\n  db:\n    image: postgres:16\n    ports:\n      - "${DB_PORT}:5432"\n',
  ],
] as [string, (p: Record<string, any>) => void, string | undefined][])
  test(`alpha.86 A4: ${what} — проход в чистом окружении после полного прогона, как в alpha.85`, async () => {
    const f = fixture((p, root) => {
      patch(p);
      p.release.cleanEnvGates = ['unit'];
      p.repositories[0].gates[0].command = loggedGate(root);
    });
    const head = compose
      ? (() => {
          writeFileSync(join(f.app, 'compose.yaml'), compose);
          f.git('add', '-A');
          f.git('commit', '-qm', 'compose');
          return f.git('rev-parse', 'HEAD');
        })()
      : f.head;
    const r = await f.review({ head });
    assert.equal(r.approved, true, r.summary);
    assert.equal(r.cleanEnv?.passed, true);
    const gate = events(join(f.root, 'gate.log'));
    const at = (kind: string, a: string) => gate.find((e) => e.kind === kind && e.at === a)!.t;
    assert.ok(
      at('clean', 'start') >= at('full', 'end'),
      `чистый проход после полного прогона: ${JSON.stringify(gate)}`,
    );
  });

test('alpha.88 P22c-1: name: верхнего уровня в файле, который поднимает только harness env-up (его -p перекрывает name:), — проход в чистом окружении рядом с полным прогоном', async () => {
  const f = fixture((p, root) => {
    lightPorts(p);
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = loggedGate(root);
    // Поддельный harness: имя исполняемого файла `harness`, шаг ничего не поднимает.
    const fake = join(root, 'bin', 'harness');
    mkdirSync(dirname(fake), { recursive: true });
    writeFileSync(fake, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'compose-services',
          command: [fake, 'env-up', '--file', 'infra/compose.acceptance.yml', '--wait', '120'],
          timeoutMs: 60_000,
        },
      ],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  mkdirSync(join(f.app, 'infra'), { recursive: true });
  writeFileSync(
    join(f.app, 'infra', 'compose.acceptance.yml'),
    "name: 'app-dev'\nservices:\n  db:\n    image: postgres:16\n",
  );
  f.git('add', '-A');
  f.git('commit', '-qm', 'compose');
  const r = await f.review({ head: f.git('rev-parse', 'HEAD') });
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.cleanEnv?.passed, true);
  const gate = events(join(f.root, 'gate.log'));
  const at = (kind: string, a: string) => gate.find((e) => e.kind === kind && e.at === a)!.t;
  assert.ok(
    at('clean', 'start') < at('full', 'end'),
    `чистый проход начат до конца полного прогона: ${JSON.stringify(gate)}`,
  );
});

for (const [what, steps, file] of [
  [
    'тот же файл называет и шаг docker compose',
    (fake: string, docker: string) => ({
      setup: [[fake, 'env-up', '--file', 'infra/compose.acceptance.yml']],
      teardown: [[docker, 'compose', '-f', 'infra/compose.acceptance.yml', 'down']],
    }),
    'infra/compose.acceptance.yml',
  ],
  [
    'env-up без --file поднимает умолчание корня',
    (fake: string) => ({ setup: [[fake, 'env-up']], teardown: [] as string[][] }),
    'compose.yaml',
  ],
] as [
  string,
  (fake: string, docker: string) => { setup: string[][]; teardown: string[][] },
  string,
][])
  test(`alpha.88 P22c-1: name: верхнего уровня, ${what}, — проход в чистом окружении после полного прогона`, async () => {
    const f = fixture((p, root) => {
      lightPorts(p);
      p.release.cleanEnvGates = ['unit'];
      p.repositories[0].gates[0].command = loggedGate(root);
      // Поддельные harness и docker: шаги ничего не поднимают.
      const fake = join(root, 'bin', 'harness');
      const docker = join(root, 'bin', 'docker');
      mkdirSync(dirname(fake), { recursive: true });
      for (const exe of [fake, docker])
        writeFileSync(exe, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
      const s = steps(fake, docker);
      const step = (id: string) => (command: string[], i: number) => ({
        id: `${id}-${i}`,
        command,
        timeoutMs: 60_000,
      });
      p.repositories[0].lifecycle = {
        setup: s.setup.map(step('up')),
        ready: [],
        teardown: s.teardown.length ? s.teardown.map(step('down')) : [NOOP_TEARDOWN],
      };
    });
    mkdirSync(dirname(join(f.app, file)), { recursive: true });
    writeFileSync(join(f.app, file), "name: 'app-dev'\nservices:\n  db:\n    image: postgres:16\n");
    f.git('add', '-A');
    f.git('commit', '-qm', 'compose');
    const r = await f.review({ head: f.git('rev-parse', 'HEAD') });
    assert.equal(r.approved, true, r.summary);
    assert.equal(r.cleanEnv?.passed, true);
    const gate = events(join(f.root, 'gate.log'));
    const at = (kind: string, a: string) => gate.find((e) => e.kind === kind && e.at === a)!.t;
    assert.ok(
      at('clean', 'start') >= at('full', 'end'),
      `чистый проход после полного прогона: ${JSON.stringify(gate)}`,
    );
  });

/** Ревью выпуска pair и ведущего: без договора из файлов и без предмета цикла agent. */
const frozenFlow = { inputs: undefined, subject: undefined } as const;

test('pair и ведущий: ревью выпуска без договора из файлов шаг setup не повторяет, проходы не хранит и не берёт', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = { setup: [setupStep(800)], ready: [], teardown: [NOOP_TEARDOWN] };
  });
  await assert.rejects(
    f.review(frozenFlow),
    (e: unknown) => e instanceof Error && !/повтор после паузы/.test(e.message),
  );
  assert.equal(setupRuns(f.root), 1, 'без повтора');
  const calls = f.reviewerCalls();
  assert.ok(calls >= 1, 'проходы закончились до отказа');
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(existsSync(passesDir) ? readdirSync(passesDir).length : 0, 0, 'итог не хранится');
  // Окружение исправлено: тот же head — проходы исполняются снова.
  writeFileSync(join(f.root, 'ok'), '');
  const r = await f.review(frozenFlow);
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.passesFrom, undefined);
  assert.ok(f.reviewerCalls() > calls, 'reviewer вызван снова');
});

test('pair и ведущий: проход в чистом окружении после полного прогона и без повтора setup, даже когда параллельный был бы безопасен', async () => {
  const f = fixture((p, root) => {
    lightPorts(p);
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = loggedGate(root);
    // Второй запуск шага (setup прохода в чистом окружении) падает; повтор прошёл бы.
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'stack-up',
          command: [
            process.execPath,
            '-e',
            `const fs = require('fs'), path = require('path');
const root = ${JSON.stringify(root)};
fs.appendFileSync(path.join(root, 'setup.runs'), 'x');
const n = fs.readFileSync(path.join(root, 'setup.runs'), 'utf8').length;
fs.appendFileSync(path.join(root, 'setup.log'), JSON.stringify({ at: 'start', t: Date.now() }) + '\\n');
if (n === 2) { console.error('registry timeout'); process.exit(1); }`,
          ],
          timeoutMs: 60_000,
        },
      ],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  const r = await f.review(frozenFlow);
  assert.equal(r.round, 1);
  assert.equal(setupRuns(f.root), 2, 'setup полного прогона и прохода, без повтора');
  assert.equal(r.gatesRun?.setupRetries, undefined);
  assert.equal(r.cleanEnv?.setupRetries, undefined, JSON.stringify(r.cleanEnv));
  assert.equal(r.cleanEnv?.passed, false, JSON.stringify(r.cleanEnv));
  const gate = events(join(f.root, 'gate.log'));
  const fullEnd = gate.find((e) => e.kind === 'full' && e.at === 'end')!.t;
  const setup = events(join(f.root, 'setup.log'));
  assert.equal(setup.length, 2, JSON.stringify(setup));
  assert.ok(
    setup[1]!.t >= fullEnd,
    `проход в чистом окружении начат после полного прогона: ${JSON.stringify({ gate, setup })}`,
  );
});

test('alpha.86: проход, прерванный отказом setup (медленный второй независимый проход), не хранится — повтор того же head исполняет проходы снова', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = {
      setup: [setupStep(1500)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  // Два независимых первых прохода: один быстрый, другой идёт до отмены.
  f.scenario({ reviewer: [verdict(true), { ...verdict(true), sleepMs: 20_000 }, verdict(true)] });
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(
    existsSync(passesDir) ? readdirSync(passesDir).length : 0,
    0,
    'неполный набор проходов не хранится',
  );
  const calls = f.reviewerCalls();
  assert.equal(calls, 2);
  writeFileSync(join(f.root, 'ok'), '');
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.passesFrom, undefined);
  assert.equal(r.independent?.used, 2, JSON.stringify(r.independent));
  assert.ok(f.reviewerCalls() > calls, 'проходы исполнены снова');
});

test('alpha.86: второй проход (опровержение), прерванный отказом setup при passes.release: always, не хранится — повтор исполняет его снова', async () => {
  const f = fixture((p) => {
    p.review.passes = { release: 'always', releaseFirstPasses: 1 };
    p.repositories[0].lifecycle = {
      setup: [setupStep(1500)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  f.scenario({
    reviewer: verdict(true),
    refuter: [
      { result: { summary: 'slow', verdicts: [], missed: [] }, sleepMs: 20_000 },
      { result: { summary: 'fixture: all confirmed', verdicts: [], missed: [] } },
    ],
  });
  const started = Date.now();
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
  assert.ok(Date.now() - started < 15_000, `второй проход остановлен: ${Date.now() - started} мс`);
  assert.equal(
    fixtureCalls(f.scenarioPath, 'codex', 'refuter') +
      fixtureCalls(f.scenarioPath, 'claude', 'refuter'),
    1,
  );
  const passesDir = join(f.state, 'review-release', 'passes');
  assert.equal(existsSync(passesDir) ? readdirSync(passesDir).length : 0, 0);
  writeFileSync(join(f.root, 'ok'), '');
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.passesFrom, undefined);
  assert.equal(r.passes?.status, 'ran', JSON.stringify(r.passes));
  assert.equal(
    fixtureCalls(f.scenarioPath, 'codex', 'refuter') +
      fixtureCalls(f.scenarioPath, 'claude', 'refuter'),
    2,
  );
});

test('alpha.86: файл итога проходов вне схемы не берётся и убирается — проходы исполняются', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = {
      setup: [setupStep(1500)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
  const passesDir = join(f.state, 'review-release', 'passes');
  const [file] = readdirSync(passesDir);
  assert.ok(file);
  const stored = JSON.parse(readFileSync(join(passesDir, file), 'utf8')) as Record<string, unknown>;
  stored.independent = { count: 3, used: 9 };
  writeFileSync(join(passesDir, file), JSON.stringify(stored));
  const calls = f.reviewerCalls();
  writeFileSync(join(f.root, 'ok'), '');
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.passesFrom, undefined);
  assert.ok(f.reviewerCalls() > calls);
  assert.equal(readdirSync(passesDir).length, 0);
});

test('alpha.86: тот же head и предмет с другой постановкой, ответами или прежними находками проходы не берёт; с теми же — берёт', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = {
      setup: [setupStep(300)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  f.scenario({ reviewer: verdict(false, { findings: [finding('Фото без alt-текста')] }) });
  const brief = (text: string) => ({ brief: { path: join(f.root, 'brief.md'), text } });
  /** Попытка отказана setup; `reused` — проходы взяты из хранимого итога (reviewer не вызывался). */
  const refusedAttempt = async (inputs: ReleaseReviewInput['inputs'], reused: boolean) => {
    const calls = f.reviewerCalls();
    await assert.rejects(f.review({ inputs }), /Шаг compose-build\.retry: exit=1/);
    if (reused) assert.equal(f.reviewerCalls(), calls, 'проходы взяты из итога');
    else assert.ok(f.reviewerCalls() > calls, 'проходы исполнены снова');
  };
  await refusedAttempt(brief(BRIEF), false);
  // Тот же запрос — итог берётся (проверка чувствительности теста).
  await refusedAttempt(brief(BRIEF), true);
  await refusedAttempt(brief(BRIEF + '\nAlso captions.\n'), false);
  await refusedAttempt(
    { ...brief(BRIEF), answers: { path: join(f.root, 'answers.md'), text: '# Answers\n\nYes.\n' } },
    false,
  );
  // Прежние находки: раунд 1 записан с блокирующей находкой; раунд 2 на том же head — свой запрос.
  writeFileSync(join(f.root, 'ok'), '');
  const r1 = await f.review();
  assert.equal(r1.round, 1);
  assert.equal(r1.approved, false);
  assert.match(r1.passesFrom ?? '', /^RR-/, 'раунд 1 — из итога первой попытки');
  const calls = f.reviewerCalls();
  f.scenario({ reviewer: verdict(true, { previous: [close(0)] }) });
  const r2 = await f.review();
  assert.equal(r2.round, 2);
  assert.equal(r2.passesFrom, undefined);
  assert.ok(f.reviewerCalls() > calls);
});

test('alpha.86: повтор упавшего шага setup прохода в чистом окружении — в записи раунда (cleanEnv.setupRetries)', async () => {
  const f = fixture((p) => {
    p.release.cleanEnvGates = ['unit'];
    // Каждый прогон (полный и чистый) падает на первом запуске шага; повтор проходит.
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'flaky-build',
          command: [
            process.execPath,
            '-e',
            `const fs = require('fs'), path = require('path');
try { fs.mkdirSync(path.join(process.env.FIXTURE_ROOT, 'first-' + process.env.DEVCONTOUR_RUN_ID)); console.error('registry timeout'); process.exit(1); } catch {}`,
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
  assert.equal(r.cleanEnv?.passed, true, JSON.stringify(r.cleanEnv));
  assert.deepEqual(
    r.cleanEnv?.setupRetries?.map((x) => [x.stage, x.step, x.mode, x.ok]),
    [['setup', 'flaky-build', 'repeat', true]],
  );
  assert.equal(r.gatesRun?.setupRetries?.length, 1);
  // Метка процесса прогона снята в конце каждого прогона.
  const runs = readdirSync(join(f.state, 'gates-at')).filter((n) => /^GA-/.test(n));
  assert.ok(runs.length >= 2, runs.join(', '));
  for (const run of runs)
    assert.equal(existsSync(join(f.state, 'gates-at', run, RUN_PID_MARKER)), false);
});

test('прогон gates держит метку процесса (pid и время начала), пока идут его gates; в конце метка снята', async () => {
  const f = fixture((p, root) => {
    // Gate читает метки прогонов состояния, пока идёт.
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      `const fs = require('fs'), path = require('path');
const runs = path.join(${JSON.stringify(join(root, 'state', 'gates-at'))});
const seen = fs.readdirSync(runs).flatMap((n) => {
  try { return [fs.readFileSync(path.join(runs, n, ${JSON.stringify(RUN_PID_MARKER)}), 'utf8')]; } catch { return []; }
});
fs.writeFileSync(path.join(${JSON.stringify(root)}, 'markers.json'), JSON.stringify(seen));
${junit('<testcase classname="app" name="ok"/>')}`,
    ];
  });
  const started = Date.now();
  const r = await f.review();
  assert.equal(r.approved, true, r.summary);
  const seen = JSON.parse(readFileSync(join(f.root, 'markers.json'), 'utf8')) as string[];
  assert.equal(seen.length, 1, JSON.stringify(seen));
  const [pid, at] = seen[0]!.trim().split(' ').map(Number);
  assert.equal(pid, process.pid);
  assert.ok(at! >= started && at! <= Date.now(), seen[0]);
  for (const run of readdirSync(join(f.state, 'gates-at')).filter((n) => /^GA-/.test(n)))
    assert.equal(existsSync(join(f.state, 'gates-at', run, RUN_PID_MARKER)), false);
});

for (const [what, patch, reviewer, refuter] of [
  [
    'второй проход вернул отказ',
    (p: Record<string, any>) => (p.review.passes = { release: 'always', releaseFirstPasses: 1 }),
    verdict(true),
    { exit: 1, stderr: 'upstream 502' },
  ],
  [
    'один из двух независимых первых проходов вернул отказ',
    (p: Record<string, any>) => (p.review.passes = { release: 'off', releaseFirstPasses: 2 }),
    [verdict(true), { exit: 1, stderr: 'upstream 502' }],
    undefined,
  ],
] as [string, (p: Record<string, any>) => void, unknown, unknown][])
  test(`итог проходов хранится, только когда все проходы закончились итогом ok: ${what} — не хранится, повтор исполняет проходы снова`, async () => {
    const f = fixture((p) => {
      patch(p);
      p.repositories[0].lifecycle = {
        setup: [setupStep(1500)],
        ready: [],
        teardown: [NOOP_TEARDOWN],
      };
    });
    f.scenario({ reviewer, ...(refuter ? { refuter } : {}) });
    await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
    const calls = f.reviewerCalls();
    assert.ok(calls >= 1);
    const passesDir = join(f.state, 'review-release', 'passes');
    assert.equal(existsSync(passesDir) ? readdirSync(passesDir).length : 0, 0, 'итог не хранится');
    writeFileSync(join(f.root, 'ok'), '');
    f.scenario({ reviewer: verdict(true) });
    const r = await f.review();
    assert.equal(r.passesFrom, undefined);
    assert.ok(f.reviewerCalls() > calls, 'проходы исполнены снова');
  });

test('уборка итогов проходов при старте agent drive: давние, цикла, которого нет, и head, которого нет, — сняты; прочие целы', async () => {
  const f = fixture((p) => {
    p.repositories[0].lifecycle = {
      setup: [setupStep(1500)],
      ready: [],
      teardown: [NOOP_TEARDOWN],
    };
  });
  // Настоящий итог отказанной попытки: цикл `a86`, head fixture.
  await assert.rejects(f.review(), /Шаг compose-build\.retry: exit=1/);
  const dir = join(f.state, 'review-release', 'passes');
  const [real] = readdirSync(dir);
  assert.ok(real);
  const stored = JSON.parse(readFileSync(join(dir, real), 'utf8')) as Record<string, unknown>;
  assert.deepEqual([stored.loop, stored.head, stored.repositoryPath], ['a86', f.head, f.app]);
  const put = (name: string, patch: Record<string, unknown>) =>
    writeFileSync(join(dir, name), JSON.stringify({ ...stored, ...patch }));
  put('old.json', {});
  const old = new Date(Date.now() - STORED_PASSES_MAX_MS - 60_000);
  utimesSync(join(dir, 'old.json'), old, old);
  put('gone-loop.json', { loop: 'gone' });
  put('gone-head.json', { head: 'f'.repeat(40) });
  put('gone-repo.json', { repositoryPath: join(f.root, 'missing') });
  put('no-loop.json', { loop: undefined });
  const loops = new Set(['a86']);
  assert.equal(await pruneStoredPasses(f.state, { loopExists: (id) => loops.has(id) }), 4);
  assert.deepEqual(readdirSync(dir).sort(), [real, 'no-loop.json'].sort());
  // Цикл снят — его итоги тоже.
  loops.clear();
  assert.equal(await pruneStoredPasses(f.state, { loopExists: (id) => loops.has(id) }), 1);
  assert.deepEqual(readdirSync(dir), ['no-loop.json']);
});

test('проход в чистом окружении рядом с полным прогоном и с compose, чей порт хоста — переменная порта прогона (attemptEnv.ports)', async () => {
  const f = fixture((p, root) => {
    lightPorts(p);
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = loggedGate(root);
  });
  writeFileSync(
    join(f.app, 'compose.yaml'),
    'services:\n  api:\n    image: node:22\n    ports:\n      - "${API_PORT}:3000"\n',
  );
  f.git('add', '-A');
  f.git('commit', '-qm', 'compose');
  const r = await f.review({ head: f.git('rev-parse', 'HEAD') });
  assert.equal(r.approved, true, r.summary);
  assert.equal(r.cleanEnv?.passed, true);
  const gate = events(join(f.root, 'gate.log'));
  const at = (kind: string, a: string) => gate.find((e) => e.kind === kind && e.at === a)!.t;
  assert.ok(
    at('clean', 'start') < at('full', 'end'),
    `чистый проход начат до конца полного прогона: ${JSON.stringify(gate)}`,
  );
});
