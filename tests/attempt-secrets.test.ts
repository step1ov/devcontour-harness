/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит сырой JSON политики до разбора схемой.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import {
  ATTEMPT_SECRETS_KEY,
  attemptSecrets,
  attemptVariables,
  rejectedAttemptSecrets,
} from '../src/environment/attempt-ports.ts';
import { executionEnvironment } from '../src/environment/lifecycle.ts';
import { executionPolicySchema } from '../src/contracts/index.ts';
import { attemptSecretsNote } from '../src/engine/prompt.ts';
import { example } from './fixtures.ts';
import { approve, greet, implement, runAll, setup } from './runner-fixture.ts';

// alpha.72, P9-1: тестовые секреты попытки (`attemptEnv.secrets`) даёт
// harness — вопрос исполнителя «откуда взять секреты до env-up» не возникает.

test('alpha.72: attemptEnv.secrets — схема: имена переменных, без повторов и пересечения с портами', () => {
  const parse = (attemptEnv: unknown) =>
    executionPolicySchema.safeParse({ ...example('policy'), attemptEnv }).success;
  assert.equal(parse({ secrets: ['POSTGRES_PASSWORD', 'IMGPROXY_KEY'] }), true);
  assert.equal(parse({ secrets: ['A', 'A'] }), false);
  assert.equal(parse({ ports: ['API_PORT'], secrets: ['API_PORT'] }), false);
  assert.equal(parse({ secrets: ['HARNESS_X'] }), false);
  assert.equal(parse({ secrets: ['PATH'] }), false);
  assert.equal(parse({ secrets: ['lower'] }), false);
});

test('alpha.72: значения — случайные на попытку, заданные окружением политики не перекрываются', () => {
  const policy = { secrets: ['POSTGRES_PASSWORD', 'IMGPROXY_KEY', 'GIVEN', 'INHERITED'] };
  const env = { inherit: ['INHERITED'], values: { GIVEN: 'x' }, secrets: {} };
  const a = attemptSecrets(policy, [undefined, env]);
  const b = attemptSecrets(policy, [env]);
  assert.deepEqual(Object.keys(a).sort(), ['IMGPROXY_KEY', 'POSTGRES_PASSWORD']);
  for (const v of Object.values(a)) assert.match(v, /^[0-9a-f]{64}$/);
  assert.notEqual(a.POSTGRES_PASSWORD, b.POSTGRES_PASSWORD, 'у каждой попытки свои');
  assert.notEqual(a.POSTGRES_PASSWORD, a.IMGPROXY_KEY);
  assert.deepEqual(attemptSecrets(undefined), {});
  assert.deepEqual(attemptSecrets({ ports: ['P'] }), {});
  // Переменные попытки несут значения и список имён; без секретов — прежние.
  const vars = attemptVariables('a1', {}, undefined, 'app', undefined, a);
  assert.equal(vars.POSTGRES_PASSWORD, a.POSTGRES_PASSWORD);
  assert.equal(vars[ATTEMPT_SECRETS_KEY], 'IMGPROXY_KEY,POSTGRES_PASSWORD');
  assert.ok(vars.HARNESS_ATTEMPT_ENV_KEYS!.split(',').includes('POSTGRES_PASSWORD'));
  assert.equal(ATTEMPT_SECRETS_KEY in attemptVariables('a1', {}, undefined, 'app'), false);
});

test('alpha.72: окружение шага маскирует тестовые секреты и называет их в HARNESS_SECRET_NAMES', () => {
  const secrets = attemptSecrets({ secrets: ['DB_PASSWORD'] });
  const value = secrets.DB_PASSWORD!;
  const execution = executionEnvironment(
    [{ inherit: [], values: {}, secrets: { API_TOKEN: 'SRC_TOKEN' } }],
    attemptVariables('a1', {}, undefined, 'app', undefined, secrets),
    { PATH: '/bin', SRC_TOKEN: 'token-value-123' },
  );
  assert.equal(execution.env.DB_PASSWORD, value);
  assert.equal(execution.env.HARNESS_SECRET_NAMES, 'API_TOKEN,DB_PASSWORD');
  assert.equal(execution.redact(`pw=${value} t=token-value-123`).includes(value), false);
  assert.equal(execution.redact(`t=token-value-123`).includes('token-value-123'), false);
  // Очистка в новом процессе: те же переменные из receipt — та же маска.
  const again = executionEnvironment(
    [],
    { DB_PASSWORD: value, [ATTEMPT_SECRETS_KEY]: 'DB_PASSWORD' },
    { PATH: '/bin' },
  );
  assert.equal(again.redact(value).includes(value), false);
  assert.equal(again.env.HARNESS_SECRET_NAMES, 'DB_PASSWORD');
});

test('alpha.72: подсказка исполнителю называет тестовые секреты и запрещает постоянные пароли', () => {
  const note = attemptSecretsNote(['DB_PASSWORD', 'JWT_SECRET']);
  assert.match(note, /DB_PASSWORD, JWT_SECRET/);
  assert.match(note, /random value .* per attempt/);
  assert.match(note, /do not ask how to provide them/);
  assert.match(note, /attemptEnv\.secrets/);
});

test(
  'alpha.72: попытка облегчённого режима — gate получает тестовые секреты переменной и файлом 0600, журналы их не хранят',
  { timeout: 120_000 },
  async () => {
    const gate = `
const fs = require('fs');
const e = process.env;
const problems = [];
if (!/^[0-9a-f]{64}$/.test(e.DB_PASSWORD || '')) problems.push('secret ' + (e.DB_PASSWORD || '').length);
if (e.PRESET !== 'from-policy') problems.push('preset');
if (!(e.HARNESS_SECRET_NAMES || '').split(',').includes('DB_PASSWORD')) problems.push('names');
try {
  const file = JSON.parse(fs.readFileSync(e.HARNESS_ATTEMPT_ENV_FILE, 'utf8'));
  if (file.DB_PASSWORD !== e.DB_PASSWORD) problems.push('env-file value');
  if ('PRESET' in file) problems.push('env-file preset');
  if ((fs.statSync(e.HARNESS_ATTEMPT_ENV_FILE).mode & 0o077) !== 0) problems.push('env-file mode');
} catch (x) { problems.push('env-file ' + x.message); }
// Значение в выводе gate — журнал его маскирует.
console.log('secret is ' + e.DB_PASSWORD);
fs.writeFileSync(process.env.DEVCONTOUR_REPORT_PATH,
  '<testsuite><testcase classname="light" name="secrets">' + (problems.length ? '<failure message="' + problems.join(';').replace(/[<&"]/g, '') + '"/>' : '') + '</testcase></testsuite>');
`;
    const ctx = setup({
      scenario: { writer: implement(), reviewer: approve() },
      files: { 'test/secrets.js': gate },
      policy: (p) => {
        p.harnessMode = 'light';
        p.maxAttempts = 1;
        p.attemptEnv = { secrets: ['DB_PASSWORD', 'PRESET'] };
        (p.environment as { values: Record<string, string> }).values.PRESET = 'from-policy';
        const repo = (p.repositories as Record<string, any>[])[0]!;
        repo.gates[0].command = [process.execPath, 'test/secrets.js'];
        repo.lifecycle = {
          setup: [{ id: 'up', command: ['true'] }],
          teardown: [{ id: 'down', command: ['true'] }],
        };
      },
    });
    await runAll(ctx);
    const a = ctx.engine.read((v) => v.attempts('add-greeting')[0]!);
    assert.equal(a.status, 'succeeded', a.error);
    const files = (name: string) =>
      execFileSync('find', [ctx.state, '-name', name], { encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter(Boolean);
    const [envFile] = files('attempt-env.json');
    assert.ok(envFile, 'файл окружения попытки есть');
    assert.equal(statSync(envFile).mode & 0o777, 0o600);
    const value = (JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>)
      .DB_PASSWORD!;
    assert.match(value, /^[0-9a-f]{64}$/);
    // Receipt окружения хранит секрет для очистки в новом процессе.
    // Receipts — только владельцу (ревью M2).
    assert.ok(files('environment.json').length > 0, 'receipt есть');
    for (const r of files('environment.json')) assert.equal(statSync(r).mode & 0o777, 0o600, r);
    for (const r of files('environment.json'))
      assert.equal(
        (JSON.parse(readFileSync(r, 'utf8')) as { attemptEnv?: Record<string, string> }).attemptEnv
          ?.DB_PASSWORD,
        value,
      );
    // Кроме файла окружения и receipt, значение нигде не записано: вывод
    // gate, evidence и состояние его маскируют.
    const leaks = execFileSync('grep', ['-rlF', value, ctx.state], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean)
      .filter((f) => !['attempt-env.json', 'environment.json'].includes(basename(f)));
    assert.deepEqual(leaks, []);
    // Вывод gate записан (маской), то есть проверка не пустая.
    assert.ok(
      execFileSync('grep', ['-rlF', 'secret is', ctx.state], { encoding: 'utf8' }).trim(),
      'вывод gate сохранён',
    );
  },
);

// alpha.79, P14a-1: значение харнесса — 64 hex; проверка, отвергшая тестовый
// секрет попытки по имени, — ход ведущего, а не засчитанный провал gate.
test('P14a-1: отвергнутый тестовый секрет узнаётся по строке ошибки, а не по названию теста', () => {
  const names = ['IMGPROXY_KEY', 'IMGPROXY_SALT', 'DB_PASSWORD'];
  // stderr — любая строка, кроме названия теста.
  assert.deepEqual(
    rejectedAttemptSecrets('ZodError: Invalid IMGPROXY_KEY: expected 64 hex characters', '', names),
    ['IMGPROXY_KEY'],
  );
  assert.deepEqual(rejectedAttemptSecrets('`DB_PASSWORD`: should be set', '', names), [
    'DB_PASSWORD',
  ]);
  // stdout — только строка с признаком ошибки.
  assert.deepEqual(
    rejectedAttemptSecrets('', 'Error: IMGPROXY_SALT must be 64 hexadecimal characters', names),
    ['IMGPROXY_SALT'],
  );
  assert.deepEqual(rejectedAttemptSecrets('', 'IMGPROXY_SALT must be 64 hex', names), []);
  // Названия тестов (прошедших и упавших) — не отказ.
  for (const title of [
    'not ok 3 - IMGPROXY_KEY must be 64 hex characters',
    'ok 2 - rejects Invalid IMGPROXY_KEY',
    '  ✓ Invalid IMGPROXY_KEY is rejected (2 ms)',
    '  ✗ IMGPROXY_KEY must be 64 hex',
    "test('IMGPROXY_KEY must be rotated', () => { throw new Error('x') })",
  ])
    assert.deepEqual(rejectedAttemptSecrets(title, title, names), [], title);
  // Имя без отказа, чужая переменная и часть другого имени — не отказ.
  assert.deepEqual(rejectedAttemptSecrets('using IMGPROXY_KEY from env', '', names), []);
  assert.deepEqual(rejectedAttemptSecrets('Invalid OTHER_KEY', '', names), []);
  assert.deepEqual(rejectedAttemptSecrets('Invalid IMGPROXY_KEY_ID', '', names), []);
});

/** Попытка облегчённого режима с gate `test/secret-format.js` и тестовым секретом IMGPROXY_KEY. */
async function secretGateRun(gate: string, writerFiles?: Record<string, string>) {
  const ctx = setup({
    scenario: { writer: implement(writerFiles), reviewer: approve() },
    files: { 'test/secret-format.js': gate },
    policy: (p) => {
      p.harnessMode = 'light';
      p.maxAttempts = 2;
      p.attemptEnv = { secrets: ['IMGPROXY_KEY'] };
      const repo = (p.repositories as Record<string, any>[])[0]!;
      repo.gates[0].command = [process.execPath, 'test/secret-format.js'];
    },
  });
  await runAll(ctx);
  const [a] = ctx.engine.read((v) => v.attempts('add-greeting'));
  const payload = ctx.store
    .events()
    .filter((e) => e.type === 'attempt.diagnosed')
    .at(-1)?.payload as { cause?: string; counted?: boolean } | undefined;
  return { a: a!, work: ctx.engine.read((v) => v.work('add-greeting')!), payload };
}

test(
  'P14a-1: валидатор правки исполнителя отверг тестовый секрет — обычный засчитанный провал с заметкой о формате; название упавшего теста — тоже засчитан',
  { timeout: 120_000 },
  async () => {
    // Свой валидатор исполнителя (файл правки называет переменную): дефект кода.
    const own = await secretGateRun(`require('../src/config.js');`, {
      'src/greet.js': greet,
      'src/config.js': `if (!/^[0-9a-f]{96}$/.test(process.env.IMGPROXY_KEY || '')) { console.error('Error: Invalid IMGPROXY_KEY: expected 96 hex'); process.exit(1); }\n`,
    });
    assert.equal(own.a.failureKind, 'gate', own.a.error);
    assert.equal(own.a.leadCause, undefined);
    assert.match(
      own.a.error!,
      /IMGPROXY_KEY in the attempt env is a harness-generated value \(64 hex characters\)/,
    );
    assert.equal(own.payload?.counted, true);
    // Настоящий упавший тест, в названии которого есть переменная (stdout TAP), — засчитан.
    const titled = await secretGateRun(
      `console.log('not ok 1 - IMGPROXY_KEY must be rotated after login'); console.error('AssertionError: expected 2 to equal 3'); process.exit(1);`,
    );
    assert.equal(titled.a.failureKind, 'gate', titled.a.error);
    assert.equal(titled.payload?.counted, true);
    assert.doesNotMatch(titled.a.error!, /тестовый секрет попытки/);
  },
);

test(
  'P14a-1: gate, отвергший тестовый секрет попытки, — gate-environment ведущему, попытка не засчитана',
  { timeout: 120_000 },
  async () => {
    const gate = `
const e = process.env;
if (!/^[0-9a-f]{64}$/.test(e.IMGPROXY_KEY || '')) { console.error('bad length ' + (e.IMGPROXY_KEY || '').length); process.exit(2); }
console.error('ZodError: Invalid IMGPROXY_KEY: expected 96 hexadecimal characters');
process.exit(1);
`;
    const ctx = setup({
      scenario: { writer: implement(), reviewer: approve() },
      files: { 'test/secret-format.js': gate },
      policy: (p) => {
        p.harnessMode = 'light';
        p.maxAttempts = 2;
        p.attemptEnv = { secrets: ['IMGPROXY_KEY'] };
        const repo = (p.repositories as Record<string, any>[])[0]!;
        repo.gates[0].command = [process.execPath, 'test/secret-format.js'];
      },
    });
    await runAll(ctx);
    const [a] = ctx.engine.read((v) => v.attempts('add-greeting'));
    assert.equal(a!.status, 'failed');
    assert.equal(a!.failureKind, 'needs-lead', a!.error);
    assert.equal(a!.leadCause, 'gate-environment');
    assert.match(a!.error!, /тестовый секрет попытки IMGPROXY_KEY/);
    assert.match(a!.error!, /retry --by lead/);
    const work = ctx.engine.read((v) => v.work('add-greeting')!);
    assert.equal(work.attempt, 0, 'попытка не засчитана');
    const diagnosed = ctx.store
      .events()
      .filter((e) => e.type === 'attempt.diagnosed')
      .at(-1);
    const payload = diagnosed?.payload as { cause?: string; counted?: boolean } | undefined;
    assert.deepEqual(
      { cause: payload?.cause, counted: payload?.counted },
      { cause: 'gate-environment', counted: false },
    );
  },
);
