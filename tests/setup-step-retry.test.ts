import './temp-scope.ts';
/**
 * 0.1.0-alpha.86, A2: повтор упавшего шага lifecycle setup/ready (включает
 * ревью выпуска). Один повтор после паузы; сборка `docker compose … build`
 * повторяется по одной службе с `COMPOSE_PARALLEL_LIMIT=1`; без включения
 * и вне setup/ready шаг не повторяется. Docker — fixture executable с
 * именем `docker`, не настоящий демон.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  composeBuildArgv,
  executionEnvironment,
  runSteps,
  withEnvironment,
  type SetupRetry,
  type StepOutcome,
} from '../src/environment/lifecycle.ts';

/**
 * Подставной `docker`: `compose … config --services` — две службы; сборка
 * всех сразу — провал (реестр не отвечает); сборка одной службы — успех.
 * Каждый вызов пишется строкой в `<dir>/docker.log`.
 */
function fakeDocker(): { exe: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'harness-fake-docker-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'docker.log');
  const exe = join(bin, 'docker');
  writeFileSync(
    exe,
    `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + ' | limit=' + (process.env.COMPOSE_PARALLEL_LIMIT ?? '-') + '\\n');
if (args.includes('config')) { console.log('api\\nweb'); process.exit(0); }
const i = args.indexOf('build');
const services = args.slice(i + 1).filter((a) => !a.startsWith('-'));
if (!services.length) { console.error('ERR_PNPM_META_FETCH_FAIL GET https://registry.npmjs.org/sharp: request timed out'); process.exit(1); }
process.exit(0);
`,
  );
  chmodSync(exe, 0o755);
  return {
    exe,
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

const env = () => executionEnvironment([], {}, process.env);

test('alpha.86 A2: composeBuildArgv — начало до build, опции сборки и названные службы; не сборка — undefined', () => {
  assert.deepEqual(
    composeBuildArgv(['docker', 'compose', '-f', '.harness/c.yml', 'build', '--quiet']),
    { head: ['docker', 'compose', '-f', '.harness/c.yml'], options: ['--quiet'], services: [] },
  );
  assert.deepEqual(
    composeBuildArgv([
      '/usr/local/bin/docker',
      'compose',
      '-p',
      'x',
      'build',
      '--build-arg',
      'A=1',
      'api',
      'web',
    ]),
    {
      head: ['/usr/local/bin/docker', 'compose', '-p', 'x'],
      options: ['--build-arg', 'A=1'],
      services: ['api', 'web'],
    },
  );
  assert.deepEqual(composeBuildArgv(['docker-compose', 'build']), {
    head: ['docker-compose'],
    options: [],
    services: [],
  });
  assert.equal(composeBuildArgv(['docker', 'compose', '-f', 'c.yml', 'up', '-d']), undefined);
  assert.equal(composeBuildArgv(['docker', 'build', '.']), undefined);
  assert.equal(composeBuildArgv(['sh', '-c', 'docker compose build']), undefined);
});

test('alpha.86 A2: упавшая сборка compose в setup — повтор после паузы по одной службе с COMPOSE_PARALLEL_LIMIT=1; исход повтора и шаги видны; в receipt провала нет', async () => {
  const docker = fakeDocker();
  const dir = mkdtempSync(join(tmpdir(), 'harness-setup-retry-'));
  const execution = env();
  const retries: SetupRetry[] = [];
  const steps: StepOutcome[] = [];
  execution.onStep = (s) => steps.push(s);
  execution.setupRetry = { backoffMs: 10, onRetry: (r) => retries.push(r) };
  let ran = false;
  await withEnvironment(
    {
      setup: [
        {
          id: 'compose-build',
          command: [docker.exe, 'compose', '-f', 'c.yml', 'build', '--quiet'],
          timeoutMs: 20_000,
        },
      ],
      ready: [],
      teardown: [],
    },
    dir,
    join(dir, 'environment'),
    execution,
    new AbortController().signal,
    () => {
      ran = true;
      return Promise.resolve();
    },
  );
  assert.equal(ran, true, 'фаза прошла после повтора');
  assert.deepEqual(docker.calls(), [
    'compose -f c.yml build --quiet | limit=-',
    'compose -f c.yml config --services | limit=1',
    'compose -f c.yml build --quiet api | limit=1',
    'compose -f c.yml build --quiet web | limit=1',
  ]);
  assert.equal(retries.length, 1);
  assert.deepEqual(
    { ...retries[0], first: undefined },
    {
      stage: 'setup',
      step: 'compose-build',
      mode: 'per-service',
      services: ['api', 'web'],
      ok: true,
      first: undefined,
    },
  );
  assert.match(retries[0]!.first, /^Шаг compose-build: exit=1/);
  assert.deepEqual(
    steps.map((s) => [s.id, s.ok, s.retried ?? false]),
    [
      ['compose-build', false, true],
      ['compose-build.retry-api', true, false],
      ['compose-build.retry-web', true, false],
    ],
  );
  const receipt = JSON.parse(
    readFileSync(join(dir, 'environment', 'environment.json'), 'utf8'),
  ) as { failure?: unknown };
  assert.equal(receipt.failure, undefined, 'провал, снятый повтором, не окончательный');
});

test('alpha.86 A2: повтор тоже упал — отказ называет повтор и первый провал; без setupRetry и вне setup/ready — без повтора', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-setup-retry-'));
  const counter = join(dir, 'count');
  const failing = {
    id: 'env-up',
    command: [
      process.execPath,
      '-e',
      `const fs=require('fs');fs.appendFileSync(${JSON.stringify(counter)},'x');console.error('down');process.exit(3)`,
    ],
    timeoutMs: 20_000,
  };
  const runs = () => (existsSync(counter) ? readFileSync(counter, 'utf8').length : 0);
  const execution = env();
  const retries: SetupRetry[] = [];
  execution.setupRetry = { backoffMs: 10, onRetry: (r) => retries.push(r) };
  const error = await runSteps(
    [failing],
    dir,
    join(dir, 'ready'),
    execution,
    new AbortController().signal,
  ).then(
    () => assert.fail('должен упасть'),
    (e: unknown) => e as Error,
  );
  assert.equal(runs(), 2, 'один повтор');
  assert.match(error.message, /^Шаг env-up\.retry: exit=3/);
  assert.match(
    error.message,
    /повтор после паузы 0 с тоже не прошёл; первый провал: Шаг env-up: exit=3/,
  );
  assert.deepEqual(
    retries.map((r) => [r.stage, r.step, r.mode, r.ok]),
    [['ready', 'env-up', 'repeat', false]],
  );

  // prepare — не setup/ready: без повтора, и без setupRetry — тоже.
  await assert.rejects(
    runSteps([failing], dir, join(dir, 'prepare'), execution, new AbortController().signal),
  );
  assert.equal(runs(), 3);
  await assert.rejects(
    runSteps([failing], dir, join(dir, 'setup'), env(), new AbortController().signal),
  );
  assert.equal(runs(), 4);

  // Отмена во время паузы — без повтора, прежний провал. Исход первого
  // запуска (ревью a86 N3) не помечен повторённым: повтора не было, провал
  // остаётся в упавших шагах.
  const abort = new AbortController();
  const slow = env();
  const seen: StepOutcome[] = [];
  slow.onStep = (step) => seen.push(step);
  slow.setupRetry = { backoffMs: 60_000 };
  const pending = runSteps([failing], dir, join(dir, 'setup'), slow, abort.signal);
  setTimeout(() => abort.abort(new Error('stop')), 300);
  const stopped = await pending.then(
    () => assert.fail('должен упасть'),
    (e: unknown) => e as Error,
  );
  assert.match(stopped.message, /^Шаг env-up: exit=3/);
  assert.equal(runs(), 5);
  assert.deepEqual(
    seen.map((x) => [x.id, x.ok, x.retried ?? false]),
    [['env-up', false, false]],
  );

  // Повтор начался — первый провал помечен повторённым, повтор — нет.
  const marked = env();
  const steps: StepOutcome[] = [];
  marked.onStep = (step) => steps.push(step);
  marked.setupRetry = { backoffMs: 10 };
  await assert.rejects(
    runSteps([failing], dir, join(dir, 'setup'), marked, new AbortController().signal),
  );
  assert.deepEqual(
    steps.map((x) => [x.id, x.ok, x.retried ?? false]),
    [
      ['env-up', false, true],
      ['env-up.retry', false, false],
    ],
  );
});
