/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяют схемы политики и цикла.
 */
/**
 * 0.1.0-alpha.87, A5: принудительные провалы путей alpha.86 через весь цикл
 * `harness agent drive` (агент — fixture, reviewer — fake-codex, docker —
 * подставной исполняемый файл для шагов lifecycle и подставной `DockerRun`
 * для уборки): сборка compose падает, повтор по одной службе падает тоже —
 * отказ раунда (выход 21), проходы reviewer прерваны; следующий отказ после
 * конца проходов их хранит; повтор на том же head берёт их (`passesFrom`) и
 * пишет повтор setup (`setupRetries`); уборка снимает образы прогонов gates
 * этого состояния. Второй сценарий — группировка: настройка, введённая
 * выпуском и не данная защищённой конфигурацией, — одна находка окружения и
 * одна группа в сообщении исправлений; зелёные gates делают её заметкой.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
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
import { fileURLToPath } from 'node:url';
import {
  WORKSPACE_OWNER,
  agentLoopSchema,
  codeReviewRecordSchema,
  sha256,
  type CodeReviewRecord,
} from '../src/contracts/index.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease } from '../src/control/review-release.ts';
import {
  AGENT_DRIVE_EXIT_CODES,
  agentDrive,
  harnessReviewPort,
  readInputFile,
  type AgentDriveInput,
} from '../src/control/agent-drive.ts';
import { readLoop } from '../src/control/agent.ts';
import { GATES_PASSED_NOTE_TEXT, PROTECTED_SETTING_TEXT } from '../src/control/setting-check.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
import { composeProjectName } from '../src/environment/attempt-ports.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { fixtureCalls, verdict } from './review-fixture.ts';

const fakeAgent = fileURLToPath(new URL('./fixtures/agent-drive/fake-agent.mjs', import.meta.url));
const BRIEF = '# Items\n\nStore item photos.\n';

/**
 * Подставной docker для шагов lifecycle: `compose … config --services` — две
 * службы; `compose … build` — пауза из файла `build-sleep`, провал без файла
 * `build-ok`; `compose … build <служба>` — провал без файла `service-ok`.
 * Каждый вызов — строка argv в `docker.log`.
 */
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const root = ${'${ROOT}'};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(root, 'docker.log'), JSON.stringify(args) + '\\n');
const has = (f) => fs.existsSync(path.join(root, f));
if (args.includes('config') && args.includes('--services')) { process.stdout.write('api\\nweb\\n'); process.exit(0); }
const b = args.indexOf('build');
if (b < 0) process.exit(0);
const services = args.slice(b + 1).filter((a) => !a.startsWith('-'));
if (!services.length) {
  const ms = has('build-sleep') ? Number(fs.readFileSync(path.join(root, 'build-sleep'), 'utf8')) : 0;
  if (ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (has('build-ok')) process.exit(0);
  console.error('failed to solve: parallel build: registry timeout');
  process.exit(1);
}
if (has('service-ok')) process.exit(0);
console.error('failed to solve: ' + services[0] + ': registry timeout');
process.exit(1);
`;

function fixture(
  patch: (p: Record<string, any>, root: string) => void = () => {},
  tree: Record<string, string> = { 'README.md': 'app\n' },
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-forced-')));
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
  git('init', '-q', '-b', 'main');
  for (const [file, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(app, file)), { recursive: true });
    writeFileSync(join(app, file), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'init');
  const base = git('rev-parse', 'HEAD');
  const scenarioPath = join(root, 'review-scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  scenario({ reviewer: verdict(true) });
  const agentScenario = join(root, 'agent-scenario.json');
  const steps = (s: { files?: Record<string, string> }[]) =>
    writeFileSync(agentScenario, JSON.stringify({ steps: s }));
  steps([{ files: { 'src/items.js': 'export const items = [];\n' } }]);
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath } };
    p.release = { review: 'required', cleanEnvGates: [] };
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      junit('<testcase classname="app" name="ok"/>'),
    ];
    patch(p, root);
  });
  const targetRef = policy.repositories[0]!.targetRef;
  git('update-ref', targetRef, base);
  const state = join(root, 'state');
  mkdirSync(state);
  const env = engineOf(policy, state);
  env.clock.now = Date.now();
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
  const port = harnessReviewPort(() => ({
    engine: env.engine,
    reviewRelease: (input) => reviewRelease(ctx, input),
    close() {},
  }));
  const briefPath = join(root, 'brief.md');
  writeFileSync(briefPath, BRIEF);
  const policyPath = join(root, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(policy, null, 2));
  /** Раунд → сценарий reviewer по открытым находкам reviewer прежнего раунда. */
  const rounds: { reviewer?: (round: number, open: string[]) => unknown } = {};
  const lastRecord = () =>
    env.engine.read((v) =>
      v
        .locals('code-reviews', WORKSPACE_OWNER)
        .map((r) => r.value)
        .filter((r) => r.kind === 'release')
        .sort((a, b) => a.round - b.round)
        .at(-1),
    );
  const logs: string[] = [];
  const onLog = (l: string) => {
    logs.push(l);
    const m = /^ревью выпуска раунда (\d+)/.exec(l);
    if (m && rounds.reviewer) {
      const open = (lastRecord()?.findings ?? [])
        .filter(
          (x) =>
            x.status === 'open' && x.severity === 'blocking' && !x.rule?.startsWith('controller-'),
        )
        .map((x) => x.id);
      scenario(rounds.reviewer(Number(m[1]), open));
    }
  };
  const drive = (extra: Partial<AgentDriveInput> = {}) =>
    agentDrive({
      stateDir: state,
      policy,
      policyPath,
      baseDir: root,
      brief: readInputFile(briefPath, '--brief'),
      harness: ['false'],
      review: port,
      doctor: () => Promise.resolve({ ok: true, detail: 'ok' }),
      agent: [process.execPath, fakeAgent],
      env: { ...process.env, AGENT_SCENARIO: agentScenario },
      docker: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
      onLog,
      ...extra,
    });
  const loop = () =>
    readLoop(state, sha256(policy.repositories[0]!.id + '\0' + BRIEF).slice(0, 12))!;
  const record = (id: string) =>
    env.engine.read((v) =>
      v
        .locals('code-reviews', WORKSPACE_OWNER)
        .map((r) => r.value)
        .find((r) => r.id === id),
    ) as CodeReviewRecord;
  const prompt = (n: number) =>
    (JSON.parse(readFileSync(`${agentScenario}.call.${n}.json`, 'utf8')) as { prompt: string })
      .prompt;
  return {
    root,
    app,
    git,
    base,
    state,
    policy,
    scenario,
    scenarioPath,
    steps,
    drive,
    loop,
    record,
    rounds,
    logs,
    prompt,
  };
}

test('alpha.87 A5: сборка compose падает и по одной службе — отказ (21), проходы прерваны; отказ после проходов их хранит; повтор берёт их и пишет повтор setup; уборка снимает образы прогонов этого состояния', async () => {
  const f = fixture((p, root) => {
    const docker = join(root, 'bin', 'docker');
    mkdirSync(dirname(docker), { recursive: true });
    writeFileSync(docker, FAKE_DOCKER.replace('${ROOT}', JSON.stringify(root)));
    chmodSync(docker, 0o755);
    p.repositories[0].lifecycle = {
      setup: [{ id: 'compose-build', command: [docker, 'compose', 'build'], timeoutMs: 60_000 }],
      ready: [],
      teardown: [{ id: 'down', command: [process.execPath, '-e', '0'], timeoutMs: 60_000 }],
    };
  });
  const passesDir = join(f.state, 'review-release', 'passes');
  const stored = () => (existsSync(passesDir) ? readdirSync(passesDir).length : 0);
  const reviewerCalls = () => fixtureCalls(f.scenarioPath, 'codex', 'reviewer');
  const dockerLog = () =>
    readFileSync(join(f.root, 'docker.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);

  // 1. Сборка падает сразу, проходы ещё идут: отказ, проходы прерваны.
  f.scenario({ reviewer: { ...verdict(true), sleepMs: 20_000 } });
  const started = Date.now();
  const first = await f.drive();
  assert.equal(first.outcome, 'no-progress', first.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[first.outcome], 21);
  assert.ok(Date.now() - started < 18_000, `проходы прерваны: ${Date.now() - started} мс`);
  assert.match(first.message, /ревью выпуска не дало раунда: .*сборка по одной службе/s);
  assert.deepEqual(
    dockerLog(),
    [
      ['compose', 'build'],
      ['compose', 'config', '--services'],
      ['compose', 'build', 'api'],
    ],
    'полная сборка, службы, повтор по одной службе до первого провала',
  );
  assert.equal(stored(), 0, 'прерванные проходы не хранятся');
  let loop = f.loop();
  assert.equal(agentLoopSchema.safeParse(loop).success, true);
  assert.deepEqual([loop.phase, loop.rounds.length, loop.refused?.length], ['review', 0, 1]);

  // 2. Сборка дольше проходов: отказ снова, но проходы закончились — хранятся.
  f.scenario({ reviewer: verdict(true) });
  writeFileSync(join(f.root, 'build-sleep'), '2500');
  const second = await f.drive();
  assert.equal(second.outcome, 'no-progress', second.message);
  assert.equal(stored(), 1, 'итог проходов хранится');
  const calls = reviewerCalls();
  assert.ok(calls >= 1);

  // 3. Полная сборка падает, по одной службе — проходит: раунд берёт проходы.
  writeFileSync(join(f.root, 'service-ok'), '');
  const images: string[] = [];
  const removed: string[] = [];
  const foreign = `${composeProjectName('GA-00000000-other-state', 'app')}-api`;
  const docker: DockerRun = (args) => {
    if (args[0] === 'image' && args[1] === 'rm') removed.push(...args.slice(2));
    let stdout = '';
    if (args[0] === 'image' && args[1] === 'ls' && !args.includes('-q')) {
      const runs = readdirSync(join(f.state, 'gates-at')).filter((d) => d.startsWith('GA-'));
      images.splice(0, images.length, ...runs.map((r) => `${composeProjectName(r, 'app')}-api`));
      stdout = [...images, foreign].map((n) => `abcdef012345\t${n}\tlatest`).join('\n') + '\n';
    }
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  const third = await f.drive({ docker });
  assert.equal(third.outcome, 'release-done', third.message);
  assert.equal(reviewerCalls(), calls, 'reviewer не вызывался снова');
  loop = f.loop();
  assert.equal(loop.rounds.length, 1);
  assert.equal(loop.refused?.length, 2);
  const r = f.record(loop.rounds[0]!.recordId);
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  assert.match(r.passesFrom ?? '', /^RR-/, 'проходы взяты из отказанной попытки');
  assert.deepEqual(
    r.gatesRun?.setupRetries?.map((x) => [x.stage, x.step, x.mode, x.services, x.ok]),
    [['setup', 'compose-build', 'per-service', ['api', 'web'], true]],
  );
  assert.equal(stored(), 0, 'раунд записан — итог проходов убран');
  // Уборка: образы прогонов gates этого состояния сняты по ссылке, чужой цел.
  const roundImage = `${composeProjectName(r.gatesRun.id, 'app')}-api:latest`;
  assert.ok(removed.includes(roundImage), `образ прогона раунда снят: ${removed.join(', ')}`);
  assert.ok(!removed.includes(`${foreign}:latest`), 'образ другого состояния цел');
  assert.deepEqual(
    [...removed].sort(),
    images.map((n) => `${n}:latest`).sort(),
    'сняты образы всех прогонов этого состояния',
  );
});

const KEY = 'ITEM_STORAGE_ENDPOINT';
const FAMILY = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'DATABASE_URL'];
const PROTECTED = ['.github/', '.harness/', 'scripts/worktrees/'];
const SOURCE = 'infra/deploy/.env.example';
const READER = 'apps/api/src/item-storage.config.ts';
const envText = (keys: string[]) => keys.map((k) => `${k}=x`).join('\n') + '\n';
const composeOf = (keys: string[], extra = '') =>
  'services:\n  backend:\n    environment:\n' +
  keys.map((k) => `      ${k}: \${${k}}\n`).join('') +
  extra;

test('alpha.87 A5: настройка выпуска без защищённой конфигурации — одна находка окружения и одна группа в сообщении исправлений; зелёные gates — заметка, выпуск готов', async () => {
  // Gate красный, пока код продукта требует настройку, которой окружение gates не даёт.
  const gate = `const cfg = '${READER}'; if (require('fs').existsSync(cfg) && !require('fs').readFileSync(cfg, 'utf8').includes('optional')) { console.error('POST /items: 500; backend: ${KEY} is not set'); process.exit(1); } ${junit('<testcase classname="app" name="ok"/>')}`;
  const f = fixture(
    (p) => {
      p.repositories[0].protectedPaths = PROTECTED;
      const gates = p.repositories[0].gates as Record<string, any>[];
      gates[0]!.command = [process.execPath, '-e', gate];
      gates.push({ ...structuredClone(gates[0]), id: 'api' });
    },
    {
      'README.md': 'app\n',
      [SOURCE]: envText(FAMILY),
      'docker-compose.yml': composeOf(FAMILY),
      '.harness/compose.acceptance.yml': composeOf(FAMILY),
      '.harness/policy.json': JSON.stringify({
        environment: Object.fromEntries(FAMILY.map((k) => [k, 'x'])),
      }),
      'scripts/worktrees/environment.mjs': `export const backend = { ${FAMILY.map((k) => `${k}: 1`).join(', ')} };\n`,
      'docs/setup.md': FAMILY.join(', ') + '\n',
      'turbo.json': '{"tasks":{"dev":{"env":["S3_ENDPOINT"]}}}\n',
      'apps/api/src/storage.config.ts': FAMILY.slice(0, 2)
        .map((k) => `export const ${k.toLowerCase()} = process.env.${k};\n`)
        .join(''),
    },
  );
  // Ход 1 — код без настройки; ход 2 (исправления раунда 1) вводит настройку;
  // ход 3 делает её необязательной. Сверка настроек идёт со второго раунда
  // (изменения с head прошлого раунда).
  f.steps([
    { files: { 'apps/api/src/items.ts': 'export const items = [];\n' } },
    {
      files: {
        [SOURCE]: envText([...FAMILY, KEY]),
        'docker-compose.yml': composeOf(FAMILY, `      ${KEY}: \${${KEY}}\n`),
        [READER]: `export const endpoint = process.env.${KEY};\n`,
      },
    },
    {
      files: {
        [READER]: `// optional: falls back to the existing S3_ENDPOINT\nexport const endpoint = process.env.${KEY} ?? process.env.S3_ENDPOINT;\n`,
        'docs/setup.md': [...FAMILY, KEY].join(', ') + '\n',
      },
    },
  ]);
  const reviewerFinding = (path: string, rule: string, message: string) => ({
    severity: 'blocking',
    message,
    path,
    line: 1,
    rule,
    consequence: null,
    evidence: null,
    reproduction: null,
  });
  const closeAll = (open: string[]) => open.map((id) => ({ id, status: 'closed', basis: 'fixed' }));
  f.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: verdict(false, {
            findings: [
              reviewerFinding(
                'apps/api/src/items.ts',
                'Storage address',
                'Item URLs in apps/api/src/items.ts use the internal storage address.',
              ),
            ],
          }),
        }
      : round === 2
        ? {
            reviewer: verdict(false, {
              previous: closeAll(open),
              findings: [
                reviewerFinding(
                  READER,
                  'New-setting check',
                  `The new ${KEY} has no default and the backend fails without it.`,
                ),
              ],
            }),
          }
        : { reviewer: verdict(true, { previous: closeAll(open) }) };
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  const loop = f.loop();
  assert.deepEqual(
    loop.rounds.map((r) => r.decision),
    ['fix', 'fix', 'done'],
    f.logs.join('\n'),
  );
  const second = f.record(loop.rounds[1]!.recordId);
  const open = second.findings.filter((x) => x.status === 'open' && x.severity === 'blocking');
  const environment = open.filter((x) => x.message.startsWith(PROTECTED_SETTING_TEXT));
  assert.equal(environment.length, 1, JSON.stringify(open, null, 1));
  assert.equal(environment[0]!.path, READER);
  assert.ok(
    open.some((x) => x.rule === 'controller-gate:unit'),
    'gate, называющий настройку',
  );
  assert.ok(
    open.every((x) => x.rootCause === KEY),
    JSON.stringify(open.map((x) => [x.rule, x.rootCause])),
  );
  // Сообщение исправлений раунда 2 (запрос третьего хода): одна запись группы.
  const fix = f.prompt(2);
  assert.match(fix, /found 1 blocking defect in your branch/);
  assert.match(
    fix,
    new RegExp(
      `1\\. One root cause: ${KEY}, introduced by this release, is named by ${open.length} findings`,
    ),
  );
  assert.ok(!/\n2\. /.test(fix.split('Findings:\n')[1] ?? ''), 'одна запись списка');
  // Раунд 3: gates зелёные — находка окружения осталась заметкой, выпуск готов.
  const done = f.record(loop.rounds[2]!.recordId);
  assert.equal(done.approved, true, done.summary);
  const note = done.findings.find((x) => x.id === environment[0]!.id)!;
  assert.deepEqual([note.status, note.severity], ['open', 'note']);
  assert.ok(note.message.endsWith(GATES_PASSED_NOTE_TEXT), note.message);
});
