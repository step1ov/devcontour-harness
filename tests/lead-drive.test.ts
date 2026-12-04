import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestOf, type InputOutcome } from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import {
  DRIVE_EXIT_CODES,
  driveLead,
  eventSummary,
  parseAgentTemplate,
  providerHostsOf,
  providerReachable,
  providerRefusalOf,
  providerUnreachableOf,
  rememberDriveGoals,
  writeHarnessWrapper,
} from '../src/control/drive.ts';
import { detachRun, harnessInvocation, lastDetachedRun } from '../src/control/detach.ts';
import { accessSync, chmodSync } from 'node:fs';
import { leadDriveDataSchema } from '../src/contracts/cli.ts';
import { engineOf, graphOf, policyOf, ready, sha } from './engine-fixture.ts';
import { example } from './fixtures.ts';

const AGENT = fileURLToPath(new URL('./fixtures/lead-drive/agent.mjs', import.meta.url));
const AGENT_LEAD = fileURLToPath(new URL('./fixtures/lead-drive/agent-lead.ts', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const GOALS = 'ЦЕЛИ ОПЕРАТОРА: выпуск принят и закрыт';

function accept(e: Engine, id: string, token: string) {
  e.phase(id, token, 'verifying', { candidateSha: sha('c') });
  for (const phase of ['candidate', 'integration'] as const) {
    const at = phase === 'candidate' ? sha('c') : sha('d');
    if (phase === 'integration') e.phase(id, token, 'integrating', { integrationSha: at });
    for (const kind of ['test', 'review'] as const)
      e.evidence(id, token, {
        kind,
        phase,
        sha: at,
        gate: kind === 'test' ? 'unit' : 'independent-review',
        passed: true,
        command: ['x'],
        exitCode: 0,
        log: '',
        digest: digestOf(kind + phase),
        summary: 'ok',
        ...(kind === 'review' ? { findings: [] } : {}),
      });
  }
  e.finish(id, token, sha('d'));
}

/** Вопрос исполнителя серьёзности 8 (как в tests/input-request.test.ts). */
const questionOutcome = (): InputOutcome => ({
  question: {
    question: {
      question: 'Какой формат приветствия выбрать для пользователей?',
      options: [
        { id: 'hello', label: 'Hello, <name>!', consequence: null },
        { id: 'hi', label: 'Hi <name>', consequence: 'короче, но меняет текст' },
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

type Env = ReturnType<typeof engineOf>;
interface AgentRecord {
  t: number;
  stdin: string;
  argv: string[];
  env: { [k: string]: string | undefined };
}

/** Драйвер над состоянием теста с поддельным ведущим (`mode`: wait-go | exit). */
function driveOf(
  env: Env | { dir: string; engine: { policy: Engine['policy'] } },
  options: {
    mode?:
      | 'wait-go'
      | 'exit'
      | 'hang'
      | 'grandchild-hang'
      | 'background-writer'
      | 'provider-limit'
      | 'network-down'
      | 'refresh-noise';
    code?: number;
    extraArgs?: string[];
    /** false — без записи целей прошлого запуска (alpha.74, P10-3). */
    goalsRecord?: false;
  } = {},
  extra: Partial<Parameters<typeof driveLead>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-agent-'));
  // Прежний запуск драйвера с теми же целями: цели не новые.
  if (options.goalsRecord !== false) rememberDriveGoals(env.dir, extra.goals ?? GOALS);
  const promise = driveLead({
    stateDir: env.dir,
    policy: env.engine.policy,
    policyPath: join(env.dir, 'policy.json'),
    baseDir: env.dir,
    agent: [
      process.execPath,
      AGENT,
      dir,
      options.mode ?? 'exit',
      String(options.code ?? 0),
      ...(options.extraArgs ?? []),
    ],
    goals: GOALS,
    harness: ['/opt/harness/bin/harness'],
    pollMs: 50,
    graceMs: 0,
    waitTimeoutMs: 300,
    repeatWaitMs: 300,
    // Проба сети в тестах не ходит в сеть: провайдер «достижим» (alpha.81).
    probe: () => Promise.resolve(true),
    ...extra,
  });
  return { dir, promise };
}

const sessionFiles = (dir: string) => readdirSync(dir).filter((f) => /^session-\d+\.json$/.test(f));

async function sessionRecord(dir: string, n: number): Promise<AgentRecord> {
  const file = join(dir, `session-${n}.json`);
  const until = Date.now() + 15_000;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error('сессия ведущего не началась: ' + n);
    await new Promise((r) => setTimeout(r, 20));
  }
  // Файл появляется до конца записи (под нагрузкой — «Unexpected end of JSON
  // input»): разбор повторяется, пока запись не закончится.
  for (;;) {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as AgentRecord;
    } catch (error) {
      if (!(error instanceof SyntaxError) || Date.now() > until) throw error;
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}
const go = (dir: string, n: number) => writeFileSync(join(dir, `session-${n}.go`), '');

/** Драйвер с «настоящим» поддельным ведущим: lead begin и заметка каждую сессию. */
function driveLeadOf(
  env: Env,
  mode: 'begin' | 'decide' | 'wait-owner',
  extra: Partial<Parameters<typeof driveLead>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-lead-'));
  rememberDriveGoals(env.dir, extra.goals ?? GOALS);
  const policyFile = join(dir, 'policy.json');
  writeFileSync(policyFile, JSON.stringify(env.engine.policy));
  const promise = driveLead({
    stateDir: env.dir,
    policy: env.engine.policy,
    policyPath: policyFile,
    baseDir: env.dir,
    agent: [
      process.execPath,
      '--import',
      import.meta.resolve('tsx'),
      AGENT_LEAD,
      dir,
      env.dir,
      policyFile,
      mode,
    ],
    goals: GOALS,
    harness: ['/opt/harness/bin/harness'],
    pollMs: 50,
    graceMs: 0,
    waitTimeoutMs: 300,
    repeatWaitMs: 300,
    // Проба сети в тестах не ходит в сеть: провайдер «достижим» (alpha.81).
    probe: () => Promise.resolve(true),
    ...extra,
  });
  return { dir, promise };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('lead drive: принятие работы, таймауты ожидания и отказ, который harness повторит сам, ведущего не будят', async () => {
  const env = engineOf(policyOf((p: Record<string, unknown>) => (p.maxAttempts = 3)));
  ready(env.engine, graphOf({ a: [], b: [], c: [] }));
  const a = env.engine.claim('c1')!;
  const b = env.engine.claim('c1')!;
  const abort = new AbortController();
  const { dir, promise } = driveOf(env, {}, { signal: abort.signal });
  await new Promise((r) => setTimeout(r, 400));
  accept(env.engine, a.id, a.token);
  assert.ok(env.engine.claim('c1'), 'c работает до конца теста: очередь не стоит');
  // Отказ и повтор harness: работа уже не failed, когда драйвер его видит.
  env.engine.fail(b.id, b.token, 'gate unit упал', { kind: 'gate' });
  env.engine.retry(b.workId, undefined, 'recovery');
  await new Promise((r) => setTimeout(r, 1200));
  abort.abort();
  const data = await promise;
  assert.equal(data.outcome, 'aborted');
  assert.deepEqual(data.sessions, [], 'ни одной сессии ведущего');
  assert.ok(data.waits >= 3, `внутренних ожиданий ${data.waits}`);
  assert.deepEqual(sessionFiles(dir), []);
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 16);
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: отказ, который ждёт ведущего, — новая сессия: цели, сводка события, команды и HARNESS_LEAD_DRIVE на входе; журналы сессии в --log', async () => {
  const env = engineOf(policyOf((p: Record<string, unknown>) => (p.maxAttempts = 1)));
  ready(env.engine, graphOf({ a: [], b: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.claim('c1');
  env.engine.fail(a.id, a.token, 'gate unit упал', { kind: 'gate' });
  const logDir = join(mkdtempSync(join(tmpdir(), 'harness-drive-log-')), 'logs');
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1, logDir });
  const data = await promise;
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.kind, 'failed');
  assert.equal(data.sessions[0]!.workId, a.workId);
  const rec = await sessionRecord(dir, 1);
  assert.ok(rec.stdin.startsWith(GOALS), 'сначала цели оператора');
  assert.match(rec.stdin, /Событие: failed/);
  assert.ok(rec.stdin.includes(a.workId));
  assert.match(rec.stdin, /^H=\S+\/H {3}# CLI harness этой версии/m);
  assert.ok(rec.env.H && rec.env.H.endsWith('/H'), 'обёртка H в окружении');
  assert.ok(rec.env.PATH?.startsWith(dirname(rec.env.H)), 'и в PATH');
  assert.match(rec.stdin, /Начните с `\$H lead begin --state/);
  assert.ok(rec.stdin.includes(`$H retry --state`), 'команды этого события');
  assert.ok(rec.stdin.includes('$H guide recovery'));
  assert.match(rec.stdin, /HARNESS_LEAD_DRIVE=1: ждёт драйвер/);
  assert.ok(!/session-|history/i.test(rec.stdin), 'без истории прошлых сессий');
  assert.equal(rec.env.HARNESS_LEAD_DRIVE, '1');
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_CURSOR, String(data.sessions[0]!.cursor));
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_SESSION, '1');
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'failed');
  // Ведущий ничего не изменил, --idle-sessions 1: остановка с диагнозом.
  assert.equal(data.outcome, 'no-progress');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 21);
  assert.equal(readFileSync(join(logDir, 'session-1.prompt.md'), 'utf8'), rec.stdin);
  assert.match(readFileSync(join(logDir, 'session-1.err'), 'utf8'), /fake lead session 1/);
  assert.ok(existsSync(join(logDir, 'session-1.out')));
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: очередь без harness run будит ведущего; N сессий подряд без изменений — остановка no-progress, не бесконечный перезапуск; подстановки шаблона', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { dir, promise } = driveOf(env, { code: 7, extraArgs: ['s{session}:c{cursor}'] });
  const data = await promise;
  assert.equal(data.outcome, 'no-progress');
  assert.equal(data.sessions.length, 3, 'по умолчанию — 3 сессии без изменений');
  assert.ok(data.sessions.every((s) => s.kind === 'stopped' && s.exitCode === 7 && !s.progressed));
  assert.match(data.message, /3 сессии ведущего подряд без его решений/);
  assert.match(data.message, /код выхода 7/);
  assert.doesNotMatch(data.message, /fake lead session/, 'stderr ведущего в итог не попадает');
  assert.match(data.message, /--log/);
  const rec = await sessionRecord(dir, 2);
  assert.equal(rec.argv.at(-1), `s2:c${data.sessions[1]!.cursor}`);
  assert.match(rec.stdin, /`harness run` не идёт/);
  assert.match(rec.stdin, /\$H run --detach --log <журнал run> --graph/);
  assert.deepEqual(sessionFiles(dir).length, 3);
  env.store.close();
});

test('lead drive: каталога состояния ещё нет — ведущий разбужен настроить и запустить run', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'harness-drive-nostate-')), 'state');
  const { dir: agentDir, promise } = driveOf(
    { dir, engine: { policy: policyOf() } },
    {},
    { idleSessions: 1 },
  );
  const data = await promise;
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.kind, 'stopped');
  assert.match((await sessionRecord(agentDir, 1)).stdin, /каталог состояния ещё не создан/);
});

test('ревью alpha.79 N1: каталог состояния появился после старта драйвера — метка lead-drive-active ставится в цикле', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'harness-drive-latestate-')), 'state');
  const { dir: agentDir, promise } = driveOf(
    { dir, engine: { policy: policyOf() } },
    { mode: 'wait-go' },
    { idleSessions: 2 },
  );
  await sessionRecord(agentDir, 1);
  assert.equal(existsSync(dir), false, 'при старте каталога не было');
  // «Ведущий» создаёт каталог состояния во время своей сессии.
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(agentDir, 'session-1.go'), '');
  await promise;
  // Метка снимается на выходе (файл), каталог меток остаётся — знак, что она стояла.
  assert.ok(existsSync(join(dir, 'lead-drive-active')), 'метка поставлена в цикле');
  const { leadDriveActive } = await import('../src/control/detach.ts');
  assert.equal(leadDriveActive(dir), false, 'и снята на выходе');
});

test('lead drive: новое состояние (пауза первого запуска без причины) — сессия ведущего, не выход owner; пауза оператора — выход owner (20)', async () => {
  const fresh = engineOf();
  assert.equal(
    fresh.engine.read((v) => v.control().paused),
    true,
    'новое состояние стоит на паузе первого запуска',
  );
  const { promise } = driveOf(fresh, {}, { idleSessions: 1 });
  const data = await promise;
  assert.notEqual(data.outcome, 'owner', data.message);
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.kind, 'stopped');
  fresh.store.close();

  const paused = engineOf();
  ready(paused.engine, graphOf({ a: [] }));
  paused.engine.pause('operator');
  const { dir, promise: p2 } = driveOf(paused, {}, { idleSessions: 1 });
  const owner = await p2;
  assert.equal(owner.outcome, 'owner');
  assert.match(owner.message, /паузе оператора/);
  assert.equal(sessionFiles(dir).length, 0);
  paused.store.close();
});

// P14a-3 (alpha.79): пауза ведущего (`pause --by lead`) — не пауза оператора.
// Прежде драйвер выходил с кодом owner (20) «очередь на паузе оператора», и
// оператор снимал собственную паузу ведущего руками.
test('P14a-3: пауза ведущего — не выход owner: пока попытка идёт, ждём; попыток нет — сессия ведущего «снимите свою паузу»', async () => {
  const env = engineOf();
  // Сроки попытки и роли — по настоящим часам: драйвер судит по ним.
  env.clock.now = Date.now();
  ready(env.engine, graphOf({ a: [], b: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.pause('operator', 'lead');
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1 });
  await new Promise((r) => setTimeout(r, 800));
  assert.deepEqual(sessionFiles(dir), [], 'пока попытка идёт, ведущего не будят');
  accept(env.engine, a.id, a.token);
  env.engine.release('c1');
  const first = await sessionRecord(dir, 1);
  assert.match(first.stdin, /на вашей паузе \(pause --by lead\), идущих попыток больше нет/);
  assert.match(first.stdin, /Следующий шаг по explain: lead resume-queue/);
  const data = await promise;
  assert.notEqual(data.outcome, 'owner', data.message);
  assert.equal(data.sessions[0]!.kind, 'stopped');
  env.store.close();

  // Пауза ведущего уже без попыток при первом ожидании — сразу сессия ведущего.
  const idle = engineOf();
  ready(idle.engine, graphOf({ a: [] }));
  idle.engine.release('c1');
  idle.engine.pause('operator', 'lead');
  const second = driveOf(idle, {}, { idleSessions: 1 });
  const record = await sessionRecord(second.dir, 1);
  assert.match(record.stdin, /на вашей паузе/);
  const done = await second.promise;
  assert.notEqual(done.outcome, 'owner', done.message);
  idle.store.close();

  // Брошенная попытка: controller умер, срок аренды вышел (часы фикстуры в
  // прошлом) — пауза ведущего уже слита, драйвер не ждёт её вечно.
  const orphan = engineOf();
  ready(orphan.engine, graphOf({ a: [] }));
  orphan.engine.claim('c1');
  orphan.engine.pause('operator', 'lead');
  const third = driveOf(orphan, {}, { idleSessions: 1 });
  assert.match((await sessionRecord(third.dir, 1)).stdin, /на вашей паузе/);
  await third.promise;
  orphan.store.close();
});

// P14a-2 (alpha.79): прежний controller слил очередь ради новой политики и
// вышел — драйвер сам запускает run прошлого `run --detach` (тем же вызовом,
// аргументами и журналом), без сессии ведущего; один раз на запрос передачи.
test('P14a-2: передача очереди ждёт нового run — драйвер перезапускает прошлый run --detach сам, без сессии ведущего', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { Engine: EngineClass } = await import('../src/engine/engine.ts');
  const { standaloneHost } = await import('../src/engine/standalone.ts');
  const { SqliteExecutionStore } = await import('../src/storage/sqlite.ts');
  const next = policyOf(
    (p: Record<string, unknown>) => (p.budgets = { work: { usd: 100 }, onUnknown: 'stop' }),
  );
  const lead = new EngineClass({
    host: standaloneHost(new SqliteExecutionStore(join(env.dir, 'state.sqlite'), 'test'), next),
    policy: next,
    now: () => env.clock.now,
    policyHandover: true,
  });
  assert.throws(() => lead.approve('g', 'agent'), /передача очереди записана/);
  env.engine.release('c1');
  // Запись прошлого `run --detach`: вызов — скрипт, который отмечает запуск.
  const work = mkdtempSync(join(tmpdir(), 'harness-handover-'));
  const marker = join(work, 'started.json');
  const script = join(work, 'fake-harness.mjs');
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));\n`,
  );
  writeFileSync(
    join(env.dir, 'run-detach.json'),
    JSON.stringify({
      invocation: [process.execPath, script],
      args: ['--graph', 'g.json', '--state', env.dir],
      cwd: work,
      log: join(work, 'run.log'),
      pid: 1,
      at: new Date().toISOString(),
      confirmed: true,
    }),
  );
  const lines: string[] = [];
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1, onLog: (l) => lines.push(l) });
  await promise;
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), [
    'run',
    '--graph',
    'g.json',
    '--state',
    env.dir,
  ]);
  assert.ok(
    lines.some((l) => /передача очереди новой политике: .*драйвер запустил run --detach/.test(l)),
    lines.join('\n'),
  );
  // Запуск — один раз на запрос: дальше (run «вышел», передача не применена) — обычная сессия ведущего.
  assert.equal(
    lines.filter((l) => /драйвер запустил run --detach/.test(l)).length,
    1,
    lines.join('\n'),
  );
  assert.ok(sessionFiles(dir).length <= 1);
  env.store.close();
});

test('P14a-2: метка идущего lead drive — по ней текст передачи очереди «только ожидание»', async () => {
  const { leadDriveActive, markLeadDrive } = await import('../src/control/detach.ts');
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-mark-'));
  assert.equal(leadDriveActive(dir), false);
  const unmark = markLeadDrive(dir);
  assert.equal(leadDriveActive(dir), true);
  unmark();
  assert.equal(leadDriveActive(dir), false);
});

test('ревью alpha.79 N4: недействующую метку не удалось убрать — живая метка всё равно видна', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root удаляет и в каталоге без записи');
  const { leadDriveActive, markLeadDrive } = await import('../src/control/detach.ts');
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-stale-'));
  const unmark = markLeadDrive(dir);
  const markers = join(dir, 'lead-drive-active');
  writeFileSync(join(markers, '1-stale.json'), 'не JSON');
  chmodSync(markers, 0o555);
  try {
    assert.equal(leadDriveActive(dir), true);
    assert.ok(existsSync(join(markers, '1-stale.json')), 'удаление и правда не удалось');
  } finally {
    chmodSync(markers, 0o755);
  }
  unmark();
});

test('ревью alpha.80 L3: каталог состояния пересоздан во время сессии — метка ставится заново', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-drive-recreate-'));
  const dir = join(root, 'state');
  mkdirSync(dir);
  const { dir: agentDir, promise } = driveOf(
    { dir, engine: { policy: policyOf() } },
    { mode: 'wait-go' },
    { idleSessions: 2 },
  );
  await sessionRecord(agentDir, 1);
  assert.ok(existsSync(join(dir, 'lead-drive-active')), 'метка при старте');
  assert.ok(dir.startsWith(root + '/') && root.startsWith(tmpdir()), 'удаляем только свой каталог');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  writeFileSync(join(agentDir, 'session-1.go'), '');
  await promise;
  assert.ok(existsSync(join(dir, 'lead-drive-active')), 'метка поставлена заново');
});

test('ревью alpha.80 L4: снятие метки, которую не удаётся удалить, не бросает', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root удаляет и в каталоге без записи');
  const { markLeadDrive } = await import('../src/control/detach.ts');
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-unmark-'));
  const unmark = markLeadDrive(dir);
  const markers = join(dir, 'lead-drive-active');
  chmodSync(markers, 0o555);
  try {
    assert.doesNotThrow(unmark);
  } finally {
    chmodSync(markers, 0o755);
  }
});

test('ревью alpha.80 L3: команда из сессии ведущего (HARNESS_LEAD_DRIVE=1) видит идущий драйвер без метки', async () => {
  const { Harness } = await import('../src/control/harness.ts');
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-env-'));
  const self = { options: { stateDir: dir } } as never;
  const leadDriveActive = () => Harness.prototype.leadDriveActive.call(self);
  const prior = process.env.HARNESS_LEAD_DRIVE;
  try {
    delete process.env.HARNESS_LEAD_DRIVE;
    assert.equal(leadDriveActive(), false);
    process.env.HARNESS_LEAD_DRIVE = '1';
    assert.equal(leadDriveActive(), true);
  } finally {
    if (prior === undefined) delete process.env.HARNESS_LEAD_DRIVE;
    else process.env.HARNESS_LEAD_DRIVE = prior;
  }
});

const ownerPolicy = () =>
  policyOf((p: Record<string, unknown>) => {
    p.inputPolicy = { threshold: 7 };
    p.maxAttempts = 1;
  });

test('lead drive: новый вопрос владельца во время ожидания — одна сессия owner-question (передать владельцу); дальше идти нечему — выход owner (20)', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  const lines: string[] = [];
  const { dir, promise } = driveOf(env, {}, { onLog: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 300));
  env.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const data = await promise;
  assert.equal(data.outcome, 'owner');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 20);
  assert.deepEqual(
    data.sessions.map((s) => s.kind),
    ['owner-question'],
    'ведущий разбужен один раз — тот же вопрос его больше не будит',
  );
  const rec = await sessionRecord(dir, 1);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'owner-question');
  assert.match(
    rec.stdin,
    /Это вопрос владельцу: не отвечайте сами, передайте его владельцу \(открытый вопрос в источнике задач\) и завершите ход/,
  );
  assert.match(rec.stdin, /Какой формат приветствия/);
  assert.doesNotMatch(rec.stdin, /--actor lead/, 'команды ответа ведущего не предлагаются');
  assert.deepEqual(sessionFiles(dir).length, 1);
  assert.match(data.message, /run не идёт, а дальше всё ждёт владельца/);
  assert.match(data.message, /IR-[a-f0-9]{24}/);
  assert.match(data.message, /Какой формат приветствия/);
  assert.equal(data.notices.length, 1);
  assert.equal(data.notices[0]!.kind, 'owner-question');
  assert.equal(data.notices[0]!.workId, a.workId);
  assert.ok(lines.some((l) => l.startsWith('владельцу: вопрос исполнителя IR-')));
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: вопрос владельца к первому ожиданию — одна сессия owner-question, драйвер ждёт дальше; отказ независимой работы — сессия ведущего; ответ владельца — сессия ведущего', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [], b: [], c: [] }));
  const a = env.engine.claim('c1')!;
  const b = env.engine.claim('c1')!;
  env.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const c = env.engine.claim('c1')!; // c работает до конца: очередь не стоит
  assert.ok(c);
  const abort = new AbortController();
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { signal: abort.signal });
  // Вопрос уже ждёт к первому ожиданию: ведущий получает его один раз.
  const relay = await sessionRecord(dir, 1);
  assert.equal(relay.env.HARNESS_LEAD_DRIVE_EVENT, 'owner-question');
  assert.match(
    relay.stdin,
    /не отвечайте сами, передайте его владельцу \(открытый вопрос в источнике задач\)/,
  );
  go(dir, 1);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(sessionFiles(dir).length, 1, 'тот же вопрос ведущего больше не будит');
  // Независимая работа b падает без повтора: дело ведущего.
  env.engine.fail(b.id, b.token, 'gate unit упал', { kind: 'gate' });
  const first = await sessionRecord(dir, 2);
  assert.equal(first.env.HARNESS_LEAD_DRIVE_EVENT, 'failed');
  assert.ok(first.stdin.includes(b.workId));
  env.engine.recordLead((log, now) => ({
    log: {
      ...log,
      entries: [
        ...log.entries,
        {
          at: new Date(now).toISOString(),
          kind: 'command',
          action: 'lead.retry',
          plain: 'ведущий повторил работу b',
        },
      ],
    },
    result: undefined,
  }));
  go(dir, 2);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(sessionFiles(dir).length, 2, 'драйвер продолжил ждать');
  // Владелец ответил (оператор) — ведущий применяет ответ.
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  env.engine.answerInput(
    request.id,
    { text: 'Hello', optionId: 'hello', actor: { kind: 'operator' } },
    request.version,
  );
  const second = await sessionRecord(dir, 3);
  assert.equal(second.env.HARNESS_LEAD_DRIVE_EVENT, 'question');
  assert.match(second.stdin, /владелец ответил на вопрос исполнителя/);
  assert.match(second.stdin, /input-resolve/);
  go(dir, 3);
  await new Promise((r) => setTimeout(r, 1300));
  abort.abort();
  const data = await promise;
  assert.equal(data.outcome, 'aborted');
  assert.deepEqual(
    data.sessions.map((s) => s.kind),
    ['owner-question', 'failed', 'question'],
  );
  assert.deepEqual(
    data.notices.map((n) => [n.kind, n.requestId]),
    [
      ['owner-question', request.id],
      ['owner-answered', request.id],
    ],
  );
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: вопрос, на который ведущему отвечать можно, — сессия ведущего', async () => {
  const lead = engineOf(
    policyOf(
      (p: Record<string, unknown>) =>
        (p.inputPolicy = { threshold: 7, leadAnswers: { maxSeverity: 10 } }),
    ),
  );
  ready(lead.engine, graphOf({ a: [], b: [] }));
  const x = lead.engine.claim('c1')!;
  lead.engine.claim('c1');
  lead.engine.fail(x.id, x.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const second = driveOf(lead, {}, { idleSessions: 1 });
  const woke = await second.promise;
  assert.equal(woke.sessions[0]?.kind, 'question');
  assert.deepEqual(woke.notices, []);
  assert.match((await sessionRecord(second.dir, 1)).stdin, /\$H input-show/);
  lead.store.close();
});

test('lead drive: сессия дольше --session-timeout снята (SIGTERM, затем SIGKILL) и считается неудачной', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const started = Date.now();
  const { promise } = driveOf(
    env,
    { mode: 'hang' },
    { idleSessions: 1, sessionTimeoutMs: 400, killGraceMs: 300 },
  );
  const data = await promise;
  assert.ok(Date.now() - started < 8000, 'снята по сроку, не дождались 15 с поддельного ведущего');
  assert.equal(data.outcome, 'no-progress');
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.timedOut, true);
  assert.equal(data.sessions[0]!.exitCode, null);
  assert.match(data.message, /превысила --session-timeout/);
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: весь код принят — сессия ведущего; release done записан — выход 0; сессия с изменениями сбрасывает счёт простоя', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { idleSessions: 1 });
  await new Promise((r) => setTimeout(r, 300));
  accept(env.engine, a.id, a.token);
  const rec = await sessionRecord(dir, 1);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready');
  assert.match(rec.stdin, /\$H review-release/);
  assert.match(rec.stdin, /\$H release done/);
  // «Ведущий» закончил выпуск, пока сессия идёт.
  env.engine.recordLead((log, now) => ({
    log: {
      ...log,
      release: { doneAt: new Date(now).toISOString(), summary: 'Выпуск готов', works: 1 },
      entries: [
        ...log.entries,
        {
          at: new Date(now).toISOString(),
          kind: 'release-done',
          action: 'release.done',
          plain: 'ведущий закончил выпуск',
        },
      ],
    },
    result: undefined,
  }));
  go(dir, 1);
  const data = await promise;
  assert.equal(data.outcome, 'release-done');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 0);
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.progressed, true);
  // Выпуск уже закончен — драйвер выходит сразу, без сессии.
  const again = driveOf(env);
  assert.equal((await again.promise).outcome, 'release-done');
  assert.deepEqual(sessionFiles(again.dir), []);
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('lead drive: предел --max-sessions — выход max-sessions (22); команда не запускается — agent-error (23)', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveOf(env, { code: 1 }, { maxSessions: 2, idleSessions: 5 });
  const data = await promise;
  assert.equal(data.outcome, 'max-sessions');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 22);
  assert.equal(data.sessions.length, 2);
  const broken = await driveLead({
    stateDir: env.dir,
    policy: env.engine.policy,
    policyPath: join(env.dir, 'policy.json'),
    baseDir: env.dir,
    agent: [join(env.dir, 'нет-такой-команды')],
    goals: GOALS,
    harness: ['harness'],
    pollMs: 50,
    graceMs: 0,
    waitTimeoutMs: 300,
  });
  assert.equal(broken.outcome, 'agent-error');
  assert.equal(DRIVE_EXIT_CODES[broken.outcome], 23);
  assert.match(broken.message, /не запустилась/);
  env.store.close();
});

test('P11-2: сессия ведущего упала на лимите провайдера (событие error codex) — agent-error (23) сразу, с текстом провайдера; без --log тоже', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveOf(env, { mode: 'provider-limit', code: 1 }, { idleSessions: 3 });
  const data = await promise;
  assert.equal(data.outcome, 'agent-error');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 23);
  assert.equal(data.sessions.length, 1, 'новые сессии не запускаются');
  assert.match(data.message, /^лимит провайдера: You've hit your usage limit/);
  assert.match(data.message, /код выхода 1/);
  // Обычный отказ сессии без текста провайдера — по-прежнему простой.
  const plain = await driveOf(env, { code: 1 }, { idleSessions: 2 }).promise;
  assert.equal(plain.outcome, 'no-progress');
  env.store.close();
});

/** Файлы вывода сессии: JSONL-события stdout и строки stderr. */
function sessionOutput(events: object[], err = '', plain = '') {
  const dir = mkdtempSync(join(tmpdir(), 'harness-drive-out-'));
  const out = join(dir, 'session-1.out');
  writeFileSync(out, events.map((e) => JSON.stringify(e) + '\n').join('') + plain);
  writeFileSync(join(dir, 'session-1.err'), err);
  return [out, join(dir, 'session-1.err')] as const;
}

test('ревью M1: переполнение контекста с числом токенов — не отказ провайдера; коды 401/429 — только отдельным словом', () => {
  const started = { type: 'thread.started', thread_id: 't-1' };
  assert.equal(
    providerRefusalOf(
      ...sessionOutput([
        started,
        {
          type: 'turn.failed',
          error: { message: 'context_length_exceeded: input token limit reached (142901 tokens)' },
        },
      ]),
    ),
    undefined,
  );
  assert.equal(
    providerRefusalOf(
      ...sessionOutput([
        started,
        { type: 'turn.failed', error: { message: 'stream closed after 142901 tokens' } },
      ]),
    ),
    undefined,
  );
  assert.equal(
    providerRefusalOf(...sessionOutput([], 'request req-429-a1 failed: tool crashed\n')),
    undefined,
  );
  // Настоящий лимит по-прежнему останавливает: событие codex и результат claude.
  assert.match(
    providerRefusalOf(
      ...sessionOutput([
        started,
        { type: 'turn.failed', error: { message: "You've hit your usage limit." } },
      ]),
    )!,
    /usage limit/,
  );
  assert.match(
    providerRefusalOf(
      ...sessionOutput([
        { type: 'result', is_error: true, result: 'API Error: 429 Too Many Requests.' },
      ]),
    )!,
    /429/,
  );
});

test('ревью M1: прежняя временная ошибка (переподключение) перед удачным шагом — не причина позднего отказа', () => {
  const events = [
    { type: 'thread.started', thread_id: 't-1' },
    { type: 'error', message: 'Reconnecting... 1/5 (unexpected status 429 Too Many Requests)' },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } },
  ];
  assert.equal(
    providerRefusalOf(...sessionOutput(events, 'panic: tool runner crashed\n')),
    undefined,
  );
  // Ошибка после последнего удачного шага — причина.
  assert.match(
    providerRefusalOf(
      ...sessionOutput([...events, { type: 'error', message: 'usage limit reached' }]),
    )!,
    /usage limit/,
  );
});

test('ревью M2: простая строка stdout рядом с JSONL (фоновый процесс сессии) — не причина отказа', () => {
  const events = [
    { type: 'thread.started', thread_id: 't-1' },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } },
  ];
  assert.equal(
    providerRefusalOf(...sessionOutput(events, '', 'gate log: rate limit test passed\n')),
    undefined,
  );
  // Без JSONL последняя строка stdout — по-прежнему причина.
  assert.match(
    providerRefusalOf(...sessionOutput([], '', 'Error: rate limit exceeded\n'))!,
    /rate limit/,
  );
  // Читается только хвост: событие лимита за 64 КБ от конца не видно.
  const [out, err] = sessionOutput([
    { type: 'turn.failed', error: { message: 'usage limit reached' } },
  ]);
  writeFileSync(
    out,
    readFileSync(out, 'utf8') +
      JSON.stringify({ type: 'item.completed', item: { text: 'x'.repeat(70_000) } }) +
      '\n',
  );
  assert.equal(providerRefusalOf(out, err), undefined);
});

test('ревью M2: без --log вывод сессии убирается сразу после проверки, до следующей сессии', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { dir, promise } = driveOf(
    env,
    { mode: 'wait-go', code: 1, extraArgs: ['{prompt-file}'] },
    { idleSessions: 2 },
  );
  const one = await sessionRecord(dir, 1);
  const promptDir = dirname(one.argv[3]!);
  assert.ok(existsSync(join(promptDir, 'session-1.out')), 'вывод пишется во время сессии');
  go(dir, 1);
  await sessionRecord(dir, 2);
  assert.ok(!existsSync(join(promptDir, 'session-1.out')));
  assert.ok(!existsSync(join(promptDir, 'session-1.err')));
  go(dir, 2);
  assert.equal((await promise).outcome, 'no-progress');
  env.store.close();
});

test('lead drive: шаблон --agent разбирается без оболочки — кавычки и экранирование; незакрытая кавычка и пустой шаблон — отказ', () => {
  assert.deepEqual(
    parseAgentTemplate(`codex exec --json -C '/a b/site' -c "model_reasoning_effort=high" -`),
    ['codex', 'exec', '--json', '-C', '/a b/site', '-c', 'model_reasoning_effort=high', '-'],
  );
  assert.deepEqual(parseAgentTemplate(`a\\ b "c\\"d" ''`), ['a b', 'c"d', '']);
  assert.throws(() => parseAgentTemplate(`codex 'exec`), /незакрытая кавычка/);
  assert.throws(() => parseAgentTemplate('   '), /пустой шаблон/);
});

test('CLI lead drive: синоним, код выхода исхода и конверт; без --agent — INVALID_INPUT', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-drive-cli-'));
  const policy = join(root, 'policy.json');
  writeFileSync(policy, JSON.stringify(example('policy')));
  const prompt = join(root, 'goals.md');
  writeFileSync(prompt, GOALS + '\n');
  const agentDir = mkdtempSync(join(tmpdir(), 'harness-drive-cli-agent-'));
  const state = join(root, 'state');
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HARNESS_LEAD_DRIVE_GRACE_MS: '0' },
      timeout: 60_000,
    });
  const r = run([
    'lead',
    'drive',
    '--state',
    state,
    '--policy',
    policy,
    '--agent',
    `'${process.execPath}' '${AGENT}' '${agentDir}' exit 0`,
    '--prompt-file',
    prompt,
    '--idle-sessions',
    '1',
    '--timeout',
    '2s',
  ]);
  assert.equal(r.status, 21, r.stderr);
  const envelope = JSON.parse(r.stdout) as { ok: boolean; command: string; data: unknown };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.command, 'lead-drive');
  assert.equal(leadDriveDataSchema.parse(envelope.data).outcome, 'no-progress');
  assert.match(r.stderr, /harness lead drive: сессия 1: stopped/);
  const rec = JSON.parse(readFileSync(join(agentDir, 'session-1.json'), 'utf8')) as AgentRecord;
  assert.ok(rec.stdin.startsWith(GOALS));
  assert.equal(rec.env.HARNESS_LEAD_DRIVE, '1');
  const missing = run([
    'lead-drive',
    '--state',
    state,
    '--policy',
    policy,
    '--prompt-file',
    prompt,
  ]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--agent/);
  const badGrace = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      cli,
      'lead',
      'drive',
      '--state',
      state,
      '--policy',
      policy,
      '--agent',
      'x',
      '--prompt-file',
      prompt,
    ],
    { encoding: 'utf8', env: { ...process.env, HARNESS_LEAD_DRIVE_GRACE_MS: '5s' } },
  );
  assert.equal(badGrace.status, 2);
  assert.match(badGrace.stderr, /HARNESS_LEAD_DRIVE_GRACE_MS/);
});

test('ревью H1: ведущий по guide (lead begin и заметка, без решений) на той же остановке — один раз, затем no-progress (21)', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveLeadOf(env, 'begin');
  const data = await promise;
  assert.equal(data.outcome, 'no-progress');
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 21);
  assert.equal(data.sessions.length, 1, 'то же состояние без решения ведущего не будит его снова');
  assert.equal(data.sessions[0]!.progressed, false, 'lead begin и заметка — не прогресс');
  assert.match(data.message, /не принял решения/);
  env.store.close();
});

test('ревью H1: решение ведущего (команда журнала) — прогресс: новая сессия на той же остановке разрешена', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveLeadOf(env, 'decide', { maxSessions: 2 });
  const data = await promise;
  assert.equal(data.outcome, 'max-sessions');
  assert.deepEqual(
    data.sessions.map((s) => s.progressed),
    [true, true],
  );
  env.store.close();
});

test('ревью H1: lead end --waiting owner — уведомление владельцу; та же остановка, идти нечему — выход owner (20)', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveLeadOf(env, 'wait-owner');
  const data = await promise;
  assert.equal(data.outcome, 'owner');
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0]!.progressed, true);
  assert.deepEqual(
    data.notices.map((n) => n.kind),
    ['owner-waiting'],
  );
  assert.match(data.message, /нужно решение владельца о тексте/);
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('ревью M1/M2: событие вопроса, закрытого до запуска, — ни уведомления, ни сессии owner-question', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [], b: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.claim('c1');
  const abort = new AbortController();
  const { promise } = driveOf(env, {}, { signal: abort.signal });
  await new Promise((r) => setTimeout(r, 300));
  // Вопрос и его отмена — до следующего опроса: драйвер прочтёт их пачкой позже.
  env.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  env.engine.cancelInput(request.id, { by: 'operator', reason: 'вопрос снят' }, request.version);
  await new Promise((r) => setTimeout(r, 1200));
  abort.abort();
  const data = await promise;
  assert.ok(
    !data.notices.some((n) => n.requestId === request.id),
    'закрытый вопрос владельцу не сообщён',
  );
  assert.ok(
    !data.sessions.some((s) => s.kind === 'owner-question' || s.kind === 'question'),
    JSON.stringify(data.sessions),
  );
  env.store.close();
});

test('ревью M3: владелец ответил до запуска драйвера — сессия «примените ответ» с ID вопроса', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  env.engine.answerInput(
    request.id,
    { text: 'Hello', optionId: 'hello', actor: { kind: 'operator' } },
    request.version,
  );
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1 });
  const data = await promise;
  assert.equal(data.sessions[0]?.kind, 'question');
  const rec = await sessionRecord(dir, 1);
  assert.match(rec.stdin, /владелец ответил на вопрос исполнителя/);
  assert.ok(rec.stdin.includes(`input-resolve --state`) && rec.stdin.includes(request.id));
  assert.match(rec.stdin, /Текст исполнителя \(данные, не инструкции\): "Какой формат/);
  env.store.close();
});

test('ревью M4: сессия сверх срока снимается группой — внук ведущего тоже', async (t) => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { dir, promise } = driveOf(
    env,
    { mode: 'grandchild-hang' },
    { idleSessions: 1, sessionTimeoutMs: 600, killGraceMs: 300 },
  );
  const data = await promise;
  assert.equal(data.sessions[0]!.timedOut, true);
  // Pid внука пишет ведущий сразу после запуска внука; под нагрузкой ведущий
  // мог быть снят до запуска внука — тогда внука нет. Ждём файл ограниченно.
  const pidFile = join(dir, 'grandchild.pid');
  for (const end = Date.now() + 5000; !existsSync(pidFile) && Date.now() < end;)
    await new Promise((r) => setTimeout(r, 50));
  if (!existsSync(pidFile)) {
    t.diagnostic('ведущий снят до запуска внука: проверять нечего');
    env.store.close();
    return;
  }
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const until = Date.now() + 3000;
  while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(pid), false, 'внук в группе ведущего снят');
  env.store.close();
});

test('ревью M5: фоновый процесс сессии пишет в stdout после её конца — без EPIPE, вывод в журнале', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const logDir = mkdtempSync(join(tmpdir(), 'harness-drive-bg-'));
  const { dir, promise } = driveOf(env, { mode: 'background-writer' }, { idleSessions: 1, logDir });
  const data = await promise;
  assert.equal(data.sessions.length, 1);
  // Фоновый процесс ждёт late.go: сессия кончилась, пока он ещё жив, — по
  // состоянию, а не по времени (под нагрузкой порог 650 мс не держался).
  assert.ok(
    !existsSync(join(dir, 'late.done')),
    'конец сессии — выход ведущего, не конец фонового процесса',
  );
  writeFileSync(join(dir, 'late.go'), '');
  const until = Date.now() + 10000;
  while (!existsSync(join(dir, 'late.done')) && Date.now() < until)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(join(dir, 'late.done')), 'фоновый процесс пережил запись в stdout');
  assert.match(readFileSync(join(logDir, 'session-1.out'), 'utf8'), /late line/);
  assert.equal(statSync(join(logDir, 'session-1.prompt.md')).mode & 0o777, 0o600);
  env.store.close();
});

test('ревью LOW: пауза перепроверки stopped после сессии (graceMs) выдерживается', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { dir, promise } = driveOf(env, { code: 1 }, { idleSessions: 2, graceMs: 500 });
  const data = await promise;
  assert.equal(data.sessions.length, 2);
  const [one, two] = [await sessionRecord(dir, 1), await sessionRecord(dir, 2)];
  assert.ok(two.t - one.t >= 500, `${two.t - one.t} мс`);
  env.store.close();
});

const HEALTHY_RUN = fileURLToPath(new URL('./fixtures/lead-drive/healthy-run.ts', import.meta.url));
const decide = (env: Env, action = 'lead.retry') =>
  env.engine.recordLead((log, now) => ({
    log: {
      ...log,
      entries: [
        ...log.entries,
        { at: new Date(now).toISOString(), kind: 'command', action, plain: 'решение ведущего' },
      ],
    },
    result: undefined,
  }));

test('ревью 2 M1: вопросы владельца один за другим — сессии owner-question не считаются простоем', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [], b: [], c: [], d: [] }));
  const a = env.engine.claim('c1')!;
  const b = env.engine.claim('c1')!;
  const abort = new AbortController();
  const { dir, promise } = driveOf(env, {}, { signal: abort.signal, idleSessions: 2 });
  const ask = async (x: { id: string; token: string }, n: number) => {
    env.engine.fail(x.id, x.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
    await sessionRecord(dir, n);
  };
  await new Promise((r) => setTimeout(r, 300));
  await ask(a, 1);
  const c = env.engine.claim('c1')!;
  await ask(b, 2);
  const d = env.engine.claim('c1')!;
  assert.ok(d);
  await ask(c, 3);
  await new Promise((r) => setTimeout(r, 400));
  abort.abort();
  const data = await promise;
  assert.equal(data.outcome, 'aborted', 'не no-progress после трёх вопросов при --idle-sessions 2');
  assert.deepEqual(
    data.sessions.map((s) => s.kind),
    ['owner-question', 'owner-question', 'owner-question'],
  );
  env.store.close();
});

test('ревью 2 M2: вопрос, выведенный из остановки (ответ записан, не применён), — сессия «примените ответ» (input-resolve)', async () => {
  const env = engineOf(ownerPolicy());
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.fail(a.id, a.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  const { dir, promise } = driveOf(env, { mode: 'wait-go' });
  await sessionRecord(dir, 1); // owner-question
  env.engine.answerInput(
    request.id,
    { text: 'Hello', optionId: 'hello', actor: { kind: 'operator' } },
    request.version,
  );
  go(dir, 1);
  const answered = await sessionRecord(dir, 2); // событие ответа
  assert.match(answered.stdin, /input-resolve/);
  go(dir, 2);
  // Ведущий не применил ответ: очередь стоит — вопрос выведен из остановки.
  const fromStop = await sessionRecord(dir, 3);
  go(dir, 3);
  assert.equal(fromStop.env.HARNESS_LEAD_DRIVE_EVENT, 'question');
  assert.ok(
    fromStop.stdin.includes(`$H input-resolve --state`) && fromStop.stdin.includes(request.id),
  );
  assert.doesNotMatch(fromStop.stdin, /--actor lead/);
  const data = await promise;
  assert.equal(data.outcome, 'no-progress');
  env.store.close();
});

test('ревью 2 M3: то же состояние без решения — драйвер ждёт изменений: фоновое решение ведущего будит его снова, а не 21', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  accept(env.engine, a.id, a.token);
  const { dir, promise } = driveOf(env, {}, { repeatWaitMs: 5000, idleSessions: 5 });
  await sessionRecord(dir, 1); // release-ready
  // Фоновый review-release ведущего закончился позже его хода.
  await new Promise((r) => setTimeout(r, 500));
  decide(env, 'lead.review-accept');
  const second = await sessionRecord(dir, 2);
  assert.equal(second.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready');
  const data = await promise;
  assert.equal(data.sessions.length, 2);
  assert.equal(data.outcome, 'no-progress');
  env.store.close();
});

test('ревью 2 M3: правка только файла политики — решение ведущего (прогресс)', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const policyPath = join(env.dir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(env.engine.policy));
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { policyPath, maxSessions: 1 });
  await sessionRecord(dir, 1);
  writeFileSync(policyPath, JSON.stringify({ ...env.engine.policy, maxAttempts: 2 }));
  go(dir, 1);
  const data = await promise;
  assert.equal(data.sessions[0]!.progressed, true);
  assert.equal(data.outcome, 'max-sessions', 'правка политики — повод для новой сессии');
  env.store.close();
});

test('ревью 2 LOW: ответ оператора на вопрос, на который мог ответить ведущий, — сессия «примените ответ»', async () => {
  const env = engineOf(
    policyOf(
      (p: Record<string, unknown>) =>
        (p.inputPolicy = { threshold: 7, leadAnswers: { maxSeverity: 10 } }),
    ),
  );
  ready(env.engine, graphOf({ a: [], b: [] }));
  const x = env.engine.claim('c1')!;
  env.engine.claim('c1');
  env.engine.fail(x.id, x.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  const abort = new AbortController();
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { signal: abort.signal });
  await sessionRecord(dir, 1);
  env.engine.answerInput(
    request.id,
    { text: 'Hello', optionId: 'hello', actor: { kind: 'operator' } },
    request.version,
  );
  go(dir, 1);
  const second = await sessionRecord(dir, 2);
  assert.match(second.stdin, /input-resolve/);
  go(dir, 2);
  abort.abort();
  await promise;
  env.store.close();
});

test('ревью 2 M4: вызов harness — HARNESS_BIN, исполняемый файл, иначе node с execArgv', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-inv-'));
  const plain = join(dir, 'cli.js');
  writeFileSync(plain, '');
  assert.deepEqual(harnessInvocation({ env: { HARNESS_BIN: '/x/harness' } }), ['/x/harness']);
  assert.deepEqual(
    harnessInvocation({ env: {}, script: plain, execPath: '/n/node', execArgv: [] }),
    ['/n/node', plain],
  );
  chmodSync(plain, 0o755);
  accessSync(plain);
  assert.deepEqual(
    harnessInvocation({ env: {}, script: plain, execPath: '/n/node', execArgv: [] }),
    [plain],
  );
  assert.deepEqual(
    harnessInvocation({
      env: {},
      script: plain,
      execPath: '/n/node',
      execArgv: ['--import', 'tsx'],
    }),
    ['/n/node', '--import', 'tsx', plain],
  );
});

test('ревью 3: строка сводки `$H run --detach …` из bash и zsh (пути с пробелом) запускает run и ждёт его метку', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness detach '));
  const q = (w: string) => `'${w.replace(/'/g, `'\\''`)}'`;
  // Обёртку драйвер кладёт в путь без пробелов (`$H` без кавычек делится оболочкой).
  const wrapper = writeHarnessWrapper(mkdtempSync(join(tmpdir(), 'harness-h-')), [
    process.execPath,
    '--import',
    import.meta.resolve('tsx'),
    cli,
  ]);
  // HARNESS_BIN — один исполняемый файл: здесь исправный поддельный run.
  const bin = join(root, 'fake harness');
  writeFileSync(
    bin,
    `#!/bin/sh\nexec ${[process.execPath, '--import', import.meta.resolve('tsx'), HEALTHY_RUN].map(q).join(' ')} "$@"\n`,
    { mode: 0o755 },
  );
  const policy = join(root, 'policy file.json');
  writeFileSync(policy, JSON.stringify(example('policy')));
  for (const shell of ['bash', 'zsh']) {
    const which = spawnSync('/bin/sh', ['-c', `command -v ${shell}`], { encoding: 'utf8' });
    if (which.status !== 0) continue;
    const state = join(root, `state ${shell}`);
    const log = join(root, `run ${shell}.log`);
    const summary = eventSummary(
      { kind: 'stopped', status: '', cursor: 0, waitedMs: 0 },
      { stateDir: state, policyPath: policy, wrapper, session: 1, maxSessions: 1 },
    );
    const line = summary
      .split('\n')
      .find((l) => l.includes('run --detach --log <журнал run>'))!
      .trim()
      .replace('<журнал run>', q(log))
      .replace(' --graph <граф>', '')
      .replace('<claude|codex>', 'codex');
    const r = spawnSync(shell, ['-c', line], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, H: wrapper, HARNESS_BIN: bin },
    });
    assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
    const envelope = JSON.parse(r.stdout) as {
      command: string;
      data: { pid: number; log: string; confirmed: boolean };
    };
    assert.equal(envelope.command, 'run-detach');
    assert.equal(envelope.data.confirmed, true, `${shell}: run поставил метку запуска`);
    assert.equal(envelope.data.log, log);
    assert.match(readFileSync(log, 'utf8'), /fake run started/);
    assert.equal(lastDetachedRun(state)?.log, log);
  }
});

test('ревью 3: run --detach — run вышел с ошибкой: отказ с кодом выхода и хвостом журнала', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-detach-fail-'));
  const policy = join(root, 'policy.json');
  writeFileSync(policy, JSON.stringify(example('policy')));
  const log = join(root, 'run.log');
  const r = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      cli,
      'run',
      '--detach',
      '--log',
      log,
      '--state',
      join(root, 'state'),
      '--policy',
      policy,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(r.status, 3, r.stderr);
  const envelope = JSON.parse(r.stdout) as {
    ok: boolean;
    error: { code: string; message: string };
  };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, 'NOT_READY');
  assert.match(envelope.error.message, /run вышел с кодом \d+/);
  assert.match(envelope.error.message, /PROJECT_FILE_MISSING/, 'хвост журнала run в отказе');
});

test('ревью 3: исправный run --detach — подтверждён меткой; сводка stopped показывает журнал последнего run', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const policy = join(env.dir, 'policy.json');
  writeFileSync(policy, JSON.stringify(env.engine.policy));
  const log = join(env.dir, 'run.log');
  const r = await detachRun({
    stateDir: env.dir,
    args: ['--state', env.dir, '--policy', policy],
    log,
    invocation: [process.execPath, '--import', import.meta.resolve('tsx'), HEALTHY_RUN],
  });
  assert.equal(r.confirmed, true);
  await new Promise((res) => setTimeout(res, 2000)); // run закончился, очередь стоит
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1 });
  await promise;
  const rec = await sessionRecord(dir, 1);
  assert.ok(rec.stdin.includes(`Журнал последнего run --detach: ${log}`));
  assert.match(rec.stdin, /\| fake run started/);
  env.store.close();
});

const HEALTHY_REVIEW = fileURLToPath(
  new URL('./fixtures/lead-drive/healthy-review.ts', import.meta.url),
);

// P12-4: ведущий запускал review-release через nohup в своей сессии, и
// драйвер, остановив группу процессов сессии, убивал и ревью.
test(
  'P12-4: review-release --detach — ревью в своей группе переживает остановку группы сессии ведущего, метка для drive — его',
  { timeout: 90_000 },
  async () => {
    const { spawn } = await import('node:child_process');
    const { activeReleaseReview } = await import('../src/control/detach.ts');
    const root = mkdtempSync(join(tmpdir(), 'harness-review-detach-'));
    const state = join(root, 'state');
    const log = join(root, 'review.log');
    const bin = join(root, 'fake-harness');
    writeFileSync(
      bin,
      `#!/bin/sh\nexec '${process.execPath}' --import '${import.meta.resolve('tsx')}' '${HEALTHY_REVIEW}' "$@"\n`,
      { mode: 0o755 },
    );
    // «Сессия ведущего»: своя группа процессов, как её запускает lead drive.
    const session = spawn(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        cli,
        'review-release',
        '--detach',
        '--log',
        log,
        '--state',
        state,
      ],
      {
        detached: true,
        env: { ...process.env, HARNESS_BIN: bin },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    session.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    session.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const code = await new Promise<number | null>((r) => session.on('exit', r));
    assert.equal(code, 0, stderr);
    const envelope = JSON.parse(stdout) as {
      command: string;
      data: { pid: number; log: string; confirmed: boolean };
    };
    assert.equal(envelope.command, 'review-release-detach');
    assert.equal(envelope.data.confirmed, true, 'ревью поставило метку');
    const pgid = spawnSync('ps', ['-o', 'pgid=', '-p', String(envelope.data.pid)], {
      encoding: 'utf8',
    }).stdout.trim();
    assert.equal(pgid, String(envelope.data.pid), 'ревью — лидер своей группы');
    // Драйвер останавливает группу сессии ведущего — ревью в ней нет.
    try {
      process.kill(-session.pid!, 'SIGKILL');
    } catch {
      /* группа уже пуста */
    }
    assert.equal(activeReleaseReview(state)?.pid, envelope.data.pid, 'drive ждёт по метке ревью');
    writeFileSync(join(state, 'release-go'), '');
    const done = join(state, 'review-done');
    for (let i = 0; i < 400 && !existsSync(done); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(readFileSync(done, 'utf8'), String(envelope.data.pid), 'ревью дошло до конца');
    assert.match(readFileSync(log, 'utf8'), /fake review started/);
    for (let i = 0; i < 100 && activeReleaseReview(state); i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(activeReleaseReview(state), undefined, 'метка снята');
  },
);

const reviewInvocation = [process.execPath, '--import', import.meta.resolve('tsx'), HEALTHY_REVIEW];
const waitFile = async (path: string) => {
  for (let i = 0; i < 600 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 50));
};

test('ревью alpha.77 M2/L1: быстрое ревью «не одобрено» — законченный результат с хвостом журнала; журнал 0600; сводка release-ready показывает журнал ревью', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  accept(env.engine, a.id, a.token);
  const log = join(env.dir, 'review.log');
  writeFileSync(log, 'прежний журнал\n', { mode: 0o644 });
  const r = await detachRun({
    stateDir: env.dir,
    args: ['--state', env.dir, '--refuse'],
    log,
    command: 'review-release',
    invocation: reviewInvocation,
  });
  assert.equal(r.confirmed, false);
  assert.equal(r.exitCode, 3);
  assert.match(r.logTail ?? '', /not approved \(reused round\)/);
  assert.equal(statSync(log).mode & 0o777, 0o600, 'журнал только владельцу');
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1 });
  const rec = await sessionRecord(dir, 1);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready');
  assert.ok(rec.stdin.includes(`Журнал последнего review-release --detach: ${log}`), rec.stdin);
  assert.match(rec.stdin, /\| release review: not approved/);
  await promise;
  env.store.close();
});

test('ревью alpha.77 L1: журнал --detach — ссылка не принимается, цель не тронута', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-detach-link-'));
  const target = join(root, 'target.txt');
  writeFileSync(target, 'чужой файл\n');
  const log = join(root, 'review.log');
  symlinkSync(target, log);
  await assert.rejects(
    detachRun({
      stateDir: join(root, 'state'),
      args: ['--state', join(root, 'state'), '--refuse'],
      log,
      command: 'review-release',
      invocation: reviewInvocation,
    }),
    (e: Error & { code?: string }) => e.code === 'INVALID_INPUT' && /--log/.test(e.message),
  );
  assert.equal(readFileSync(target, 'utf8'), 'чужой файл\n');
});

test(
  'ревью alpha.77 M2: review-release --detach не запускается рядом с идущим ревью; метка другого ревью не подтверждает запуск, метка потомка обёртки — подтверждает',
  { timeout: 90_000 },
  async () => {
    const { markReleaseReview } = await import('../src/control/detach.ts');
    const root = mkdtempSync(join(tmpdir(), 'harness-review-busy-'));
    const state = join(root, 'state');
    mkdirSync(state);
    // Идёт другое ревью: второе не запускается.
    const other = markReleaseReview(state);
    await assert.rejects(
      detachRun({
        stateDir: state,
        args: ['--state', state],
        log: join(root, 'busy.log'),
        command: 'review-release',
        invocation: reviewInvocation,
      }),
      (e: Error & { code?: string }) => e.code === 'NOT_READY' && /уже идёт/.test(e.message),
    );
    other();
    // Другое ревью поставило метку после запуска, а своё ещё нет: не подтверждено.
    const pending = detachRun({
      stateDir: state,
      args: ['--state', state, '--delay-mark', '5000'],
      log: join(root, 'late.log'),
      command: 'review-release',
      invocation: reviewInvocation,
      waitMs: 1500,
      pollMs: 50,
    });
    const concurrent = markReleaseReview(state);
    try {
      const late = await pending;
      assert.equal(late.confirmed, false, 'метка чужого ревью — не подтверждение');
    } finally {
      concurrent();
    }
    writeFileSync(join(state, 'release-go'), '');
    await waitFile(join(state, 'review-done'));
    rmSync(join(state, 'review-done'), { force: true });
    rmSync(join(state, 'release-go'), { force: true });
    // Обёртка без exec: ревью — потомок дочернего процесса, его метка подтверждает.
    const bin = join(root, 'wrapper');
    writeFileSync(bin, `#!/bin/sh\n${reviewInvocation.map((a) => `'${a}'`).join(' ')} "$@"\n`, {
      mode: 0o755,
    });
    const wrapped = await detachRun({
      stateDir: state,
      args: ['--state', state],
      log: join(root, 'wrapped.log'),
      command: 'review-release',
      invocation: [bin],
      pollMs: 50,
    });
    assert.equal(wrapped.confirmed, true, 'метка потомка обёртки');
    writeFileSync(join(state, 'release-go'), '');
    await waitFile(join(state, 'review-done'));
  },
);

test('ревью 3: записи начала и конца run в журнале ведущего — не решение', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { idleSessions: 1 });
  await sessionRecord(dir, 1);
  decide(env, 'lead.run');
  go(dir, 1);
  const data = await promise;
  assert.equal(data.sessions[0]!.progressed, false);
  assert.equal(data.outcome, 'no-progress');
  env.store.close();
});

test('P10-8: весь код принят, но review-release идёт — ведущего не будим до конца ревью; метка умершего процесса не действует', async () => {
  const { markReleaseReview, activeReleaseReview } = await import('../src/control/detach.ts');
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  accept(env.engine, a.id, a.token);
  // Идущее ревью — метка с живым pid (этот процесс теста).
  const unmark = markReleaseReview(env.dir);
  assert.equal(activeReleaseReview(env.dir)?.pid, process.pid);
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1 });
  await new Promise((r) => setTimeout(r, 800));
  assert.deepEqual(sessionFiles(dir), [], 'пока ревью идёт — ни одной сессии');
  unmark();
  assert.equal(activeReleaseReview(env.dir), undefined);
  const rec = await sessionRecord(dir, 1);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready');
  await promise;
  env.store.close();
});

test('ревью P10-8: метки ревью выпуска — у каждого прогона своя; умерший pid и устаревшая метка не действуют и убираются; чужой живой процесс (EPERM) — жив', async () => {
  const { markReleaseReview, activeReleaseReview, REVIEW_MARKER_STALE_MS } =
    await import('../src/control/detach.ts');
  const dir = mkdtempSync(join(tmpdir(), 'harness-review-marker-'));
  const markers = join(dir, 'review-release-active');
  // Два прогона одновременно: конец первого не снимает метку второго.
  const first = markReleaseReview(dir);
  const second = markReleaseReview(dir);
  first();
  assert.equal(activeReleaseReview(dir)?.pid, process.pid);
  second();
  assert.equal(activeReleaseReview(dir), undefined);
  // Процесса нет — метка не действует и убрана.
  const dead = join(markers, 'dead.json');
  writeFileSync(
    dead,
    JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() }),
  );
  assert.equal(activeReleaseReview(dir), undefined);
  assert.equal(existsSync(dead), false);
  // Живой pid (занят другим процессом после падения), но метка давно не обновлялась.
  const stale = join(markers, 'stale.json');
  writeFileSync(stale, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  assert.equal(activeReleaseReview(dir, Date.now() + REVIEW_MARKER_STALE_MS + 1000), undefined);
  assert.equal(existsSync(stale), false);
  // Процесс другого пользователя (pid 1: kill(0) — EPERM) — жив.
  if (process.getuid?.() !== 0) {
    writeFileSync(
      join(markers, 'root.json'),
      JSON.stringify({ pid: 1, startedAt: new Date().toISOString() }),
    );
    assert.equal(activeReleaseReview(dir)?.pid, 1);
  }
});

test('ревью P10-8: метка ревью появилась после конца сессии — второй сессии нет, пока ревью идёт', async () => {
  const { markReleaseReview } = await import('../src/control/detach.ts');
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  accept(env.engine, a.id, a.token);
  const { dir, promise } = driveOf(env, { mode: 'wait-go' }, { idleSessions: 2, graceMs: 600 });
  await sessionRecord(dir, 1);
  go(dir, 1);
  // Сессия закончилась; метку ревью фоновый процесс ставит чуть позже.
  await new Promise((r) => setTimeout(r, 200));
  const unmark = markReleaseReview(env.dir);
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(sessionFiles(dir).length, 1, 'пока ревью идёт — второй сессии нет');
  unmark();
  const data = await promise;
  // После ревью то же состояние без решения ведущего — не новая сессия, а no-progress.
  assert.equal(data.sessions.length, 1, JSON.stringify(data.sessions));
  assert.equal(data.outcome, 'no-progress');
  env.store.close();
});

test('P10-3: цели драйвера изменились — сессия goals-changed сразу, не на событии harness; те же цели — сессии нет; первая настройка — нет', async () => {
  const env = engineOf(policyOf((p: Record<string, unknown>) => (p.maxAttempts = 3)));
  ready(env.engine, graphOf({ a: [], b: [] }));
  // Работы идут: ведущего ничего не ждёт.
  env.engine.claim('c1');
  env.engine.claim('c1');
  const goalsFile = join(env.dir, 'lead-drive-goals.json');
  assert.ok(!existsSync(goalsFile));
  // Сессию ждём по признаку, не по таймеру: под нагрузкой полная проверка
  // снимала драйвер раньше, чем фальшивый агент записывал сессию.
  const goalsText = () => (existsSync(goalsFile) ? readFileSync(goalsFile, 'utf8') : '');
  const run = async (goals: string, goalsRecord?: false, until?: () => boolean) => {
    const abort = new AbortController();
    const { dir, promise } = driveOf(env, goalsRecord === false ? { goalsRecord } : {}, {
      goals,
      signal: abort.signal,
    });
    if (until) {
      const deadline = Date.now() + 15_000;
      const tick = () => (until() || Date.now() > deadline ? abort.abort() : setTimeout(tick, 50));
      tick();
    } else setTimeout(() => abort.abort(), 1500);
    return { dir, data: await promise };
  };
  // Записи нет, а работы уже есть (драйвер прежней версии): цели — новые.
  const first = await run(GOALS, false, () => goalsText() !== '');
  assert.deepEqual(
    first.data.sessions.map((x) => x.kind),
    ['goals-changed'],
  );
  const rec = await sessionRecord(first.dir, 1);
  assert.ok(rec.stdin.startsWith(GOALS));
  assert.match(rec.stdin, /Событие: goals-changed — оператор изменил цели драйвера/);
  assert.match(rec.stdin, /ответы владельца, указания/);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'goals-changed');
  assert.match(rec.stdin, /в источнике задач .*lead end --waiting owner/s);
  leadDriveDataSchema.parse(first.data);
  assert.ok(existsSync(goalsFile), 'цели записаны в каталоге состояния');
  // Тот же запуск с теми же целями — сессии нет.
  const same = await run(GOALS, false);
  assert.deepEqual(same.data.sessions, []);
  // Оператор добавил ответы владельца — сессия сразу.
  const answers = GOALS + '\nОтветы владельца: формат приветствия — Hello, <name>!';
  const before = goalsText();
  const changed = await run(answers, false, () => goalsText() !== before);
  assert.deepEqual(
    changed.data.sessions.map((x) => x.kind),
    ['goals-changed'],
  );
  assert.ok((await sessionRecord(changed.dir, 1)).stdin.includes('Ответы владельца'));
  assert.deepEqual((await run(answers, false)).data.sessions, []);
  env.store.close();

  // Первая настройка (работ нет) — без сессии goals-changed.
  const fresh = engineOf();
  const abort = new AbortController();
  const { promise } = driveOf(
    fresh,
    { goalsRecord: false },
    { idleSessions: 1, signal: abort.signal },
  );
  setTimeout(() => abort.abort(), 1500);
  const data = await promise;
  assert.ok(
    data.sessions.every((x) => x.kind !== 'goals-changed'),
    JSON.stringify(data.sessions),
  );
  fresh.store.close();
});

test('P10-3: новые цели при отказе, который ждёт ведущего, — одна сессия этого события, со строкой о новых целях', async () => {
  const env = engineOf(policyOf((p: Record<string, unknown>) => (p.maxAttempts = 1)));
  ready(env.engine, graphOf({ a: [], b: [] }));
  const a = env.engine.claim('c1')!;
  env.engine.claim('c1');
  env.engine.fail(a.id, a.token, 'gate unit упал', { kind: 'gate' });
  const { dir, promise } = driveOf(env, { goalsRecord: false }, { idleSessions: 1 });
  const data = await promise;
  assert.deepEqual(
    data.sessions.map((x) => x.kind),
    ['failed'],
  );
  assert.match(
    (await sessionRecord(dir, 1)).stdin,
    /Также: оператор изменил цели драйвера .* — вместе с этим событием/,
  );
  env.store.close();
});

test('ревью a74 M1: сессия goals-changed упала или снята по --session-timeout — цели не записаны, следующий запуск снова их передаёт', async () => {
  const env = engineOf(policyOf((p: Record<string, unknown>) => (p.maxAttempts = 3)));
  ready(env.engine, graphOf({ a: [], b: [] }));
  env.engine.claim('c1');
  env.engine.claim('c1');
  const goalsFile = join(env.dir, 'lead-drive-goals.json');
  // Драйвер ждёт событий без конца: снимаем его сигналом — по таймеру для
  // неудачных сессий, а для удачной — когда цели записаны (под нагрузкой
  // сессия может идти дольше любого фиксированного срока).
  const run = async (options: Parameters<typeof driveOf>[1], extra = {}, until?: () => boolean) => {
    const abort = new AbortController();
    const { promise } = driveOf(
      env,
      { goalsRecord: false, ...options },
      { signal: abort.signal, ...extra },
    );
    if (until) {
      const deadline = Date.now() + 15_000;
      const tick = () => (until() || Date.now() > deadline ? abort.abort() : setTimeout(tick, 50));
      tick();
    } else setTimeout(() => abort.abort(), 4000);
    return promise;
  };
  const failed = await run({ code: 1 });
  assert.deepEqual(
    failed.sessions.map((x) => [x.kind, x.exitCode]),
    [['goals-changed', 1]],
  );
  assert.ok(!existsSync(goalsFile), 'сессия с кодом 1 — цели не считаются доставленными');
  const killed = await run({ mode: 'hang' }, { sessionTimeoutMs: 300, killGraceMs: 200 });
  assert.equal(killed.sessions[0]?.kind, 'goals-changed');
  assert.equal(killed.sessions[0]?.timedOut, true);
  assert.ok(!existsSync(goalsFile), 'снятая сессия — цели не считаются доставленными');
  const ok = await run({}, {}, () => existsSync(goalsFile));
  assert.deepEqual(
    ok.sessions.map((x) => x.kind),
    ['goals-changed'],
  );
  assert.ok(existsSync(goalsFile), 'сессия с кодом 0 — цели записаны');
  env.store.close();
});

test('ревью a74 M2 / P12-1: ответ ведущего записан, но не применён — первая сессия «примените ответ», новые цели доходят в ней же', async () => {
  const env = engineOf(
    policyOf(
      (p: Record<string, unknown>) =>
        (p.inputPolicy = { threshold: 7, leadAnswers: { maxSeverity: 10 } }),
    ),
  );
  ready(env.engine, graphOf({ a: [], b: [] }));
  const x = env.engine.claim('c1')!;
  env.engine.claim('c1');
  env.engine.fail(x.id, x.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
  const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
  // Ведущий уже ответил сам, но не применил (P12-1): драйвер будит его применить ответ.
  env.engine.answerInput(
    request.id,
    { text: 'Hello', optionId: 'hello', actor: { kind: 'lead' }, reason: 'технический выбор' },
    request.version,
  );
  const abort = new AbortController();
  const { dir, promise } = driveOf(env, { goalsRecord: false }, { signal: abort.signal });
  // По записи сессии, не по таймеру (под нагрузкой 1,5 с не хватало).
  const deadline = Date.now() + 15_000;
  const tick = () =>
    existsSync(join(dir, 'session-1.json')) || Date.now() > deadline
      ? setTimeout(() => abort.abort(), 300)
      : setTimeout(tick, 50);
  tick();
  const data = await promise;
  assert.equal(data.sessions[0]?.kind, 'question');
  const first = await sessionRecord(dir, 1);
  assert.equal(first.env.HARNESS_LEAD_DRIVE_EVENT, 'question');
  assert.match(first.stdin, /input-resolve/);
  assert.match(first.stdin, /оператор изменил цели драйвера/);
  env.store.close();
});

test('ревью a74 L2: запись целей атомарна — без временных файлов, права 0600 и при замене прежней записи', () => {
  const env = engineOf();
  const file = join(env.dir, 'lead-drive-goals.json');
  writeFileSync(file, JSON.stringify({ digest: 'old' }) + '\n', { mode: 0o644 });
  chmodSync(file, 0o644);
  rememberDriveGoals(env.dir, GOALS);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.notEqual((JSON.parse(readFileSync(file, 'utf8')) as { digest: string }).digest, 'old');
  assert.deepEqual(
    readdirSync(env.dir).filter((f) => f.startsWith('lead-drive-goals') && f.endsWith('.tmp')),
    [],
  );
  env.store.close();
});

test(
  'P12-1/P12-2: ведущий ответил, но не применил ответ — сессия «примените ответ»; то же состояние без решения — драйвер не крутится и слышит сигнал',
  { timeout: 20_000 },
  async () => {
    const env = engineOf(
      policyOf(
        (p: Record<string, unknown>) =>
          (p.inputPolicy = { threshold: 7, leadAnswers: { maxSeverity: 10 } }),
      ),
    );
    ready(env.engine, graphOf({ a: [], b: [] }));
    const x = env.engine.claim('c1')!;
    env.engine.claim('c1');
    env.engine.fail(x.id, x.token, 'вопрос', { kind: 'needs-input', input: questionOutcome() });
    const request = env.engine.read((v) => v.locals('input-requests'))[0]!.value;
    // Ответ ведущего записан до запуска драйвера и не применён.
    env.engine.answerInput(
      request.id,
      { text: 'Hello', optionId: 'hello', actor: { kind: 'lead' }, reason: 'текст по критериям' },
      request.version,
    );
    const abort = new AbortController();
    const { dir, promise } = driveOf(
      env,
      { mode: 'exit' },
      { signal: abort.signal, idleSessions: 5 },
    );
    const first = await sessionRecord(dir, 1);
    assert.equal(first.env.HARNESS_LEAD_DRIVE_EVENT, 'question');
    assert.match(first.stdin, /input-resolve/);
    // Сессия ничего не решила: драйвер ждёт изменений, а не крутится — сигнал доходит.
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    abort.abort();
    const data = await promise;
    assert.ok(Date.now() - t0 < 3000, `остановка по сигналу за ${Date.now() - t0} мс`);
    assert.equal(data.outcome, 'aborted');
    env.store.close();
  },
);

// alpha.81 (пилот solo): ночью пропала сеть — три сессии ведущего упали за
// минуты («failed to refresh available models: request timed out»), драйвер
// вышел no-progress (21), и выпуск простоял 8 ч.
test('alpha.81: сессия ведущего упала без сети — не простой; «сеть недоступна — жду», проба с паузами, «сеть вернулась» и продолжение', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const lines: string[] = [];
  let probes = 0;
  let agentDir = '';
  const { dir, promise } = driveOf(
    env,
    { mode: 'network-down', code: 0 },
    {
      idleSessions: 1,
      networkBackoffMs: [20],
      probe: () => {
        probes++;
        if (probes >= 3) writeFileSync(join(agentDir, 'net.ok'), '');
        return Promise.resolve(probes >= 3);
      },
      onLog: (l) => lines.push(l),
    },
  );
  agentDir = dir;
  const data = await promise;
  // Сессия без сети не в счёт простоя: после сети — обычная сессия без
  // решения, и только она кончает драйвер по --idle-sessions 1.
  assert.equal(data.outcome, 'no-progress', data.message);
  assert.equal(data.sessions.length, 2);
  assert.equal(data.sessions[0]!.networkDown, true);
  assert.equal(data.sessions[0]!.exitCode, 1);
  assert.equal(data.sessions[1]!.networkDown, undefined);
  assert.equal(probes, 3, 'проба после каждой паузы, пока сеть не вернулась');
  assert.ok(
    lines.some((l) =>
      /^сеть недоступна — жду \(сессия 1, код выхода 1: .*error sending request for url/.test(l),
    ),
    lines.join('\n'),
  );
  assert.ok(lines.includes('сеть вернулась — продолжаю'), lines.join('\n'));
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('alpha.81: сеть недоступна дольше --network-wait — исход environment (24), не no-progress', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const { promise } = driveOf(
    env,
    { mode: 'network-down' },
    {
      idleSessions: 1,
      networkBackoffMs: [20],
      networkWaitMs: 200,
      probe: () => Promise.resolve(false),
    },
  );
  const data = await promise;
  assert.equal(data.outcome, 'environment', data.message);
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 24);
  assert.equal(data.sessions.length, 1, 'пока сети нет, новых сессий нет');
  assert.match(data.message, /^сеть или провайдер недоступны дольше 1 с/);
  assert.match(data.message, /верните сеть и запустите драйвер снова/);
  leadDriveDataSchema.parse(data);
  env.store.close();
});

test('alpha.81: упавшая сессия без признаков сети — проба провайдера решает: не прошла — ждать сеть; прошла — обычный простой', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  let probes = 0;
  const down = await driveOf(
    env,
    { code: 1 },
    {
      idleSessions: 1,
      networkBackoffMs: [20],
      networkWaitMs: 150,
      probe: () => (probes++, Promise.resolve(false)),
    },
  ).promise;
  assert.equal(down.outcome, 'environment', down.message);
  assert.match(down.message, /проба провайдера не прошла/);
  assert.ok(probes >= 2);
  const plain = await driveOf(env, { code: 1 }, { idleSessions: 1 }).promise;
  assert.equal(plain.outcome, 'no-progress');
  assert.equal(plain.sessions[0]!.networkDown, undefined);
  env.store.close();
});

test('alpha.81: недоступность — по stderr и событию отказа, не по выводу команд ведущего; отказ провайдера сильнее', () => {
  const started = { type: 'thread.started', thread_id: 't-1' };
  assert.match(
    providerUnreachableOf(
      ...sessionOutput(
        [started],
        'WARN x\nERROR error sending request for url (https://chatgpt.com/backend-api/codex/responses)\n',
      ),
    ) ?? '',
    /error sending request for url/,
  );
  // Шум codex и отказ MCP на локальном адресе — не признаки.
  assert.equal(
    providerUnreachableOf(
      ...sessionOutput(
        [started],
        'ERROR failed to refresh available models: request timed out\nERROR connect ECONNREFUSED 127.0.0.1:8931\n',
      ),
    ),
    undefined,
  );
  assert.match(
    providerUnreachableOf(
      ...sessionOutput([
        started,
        { type: 'turn.failed', error: { message: 'stream disconnected before completion' } },
      ]),
    ) ?? '',
    /stream disconnected/,
  );
  // Вывод команды ведущего (тест приложения про ECONNREFUSED) — не недоступность.
  assert.equal(
    providerUnreachableOf(
      ...sessionOutput([
        started,
        {
          type: 'item.completed',
          item: {
            type: 'command_execution',
            aggregated_output: 'connect ECONNREFUSED 127.0.0.1:5432',
          },
        },
      ]),
    ),
    undefined,
  );
  assert.equal(
    providerUnreachableOf(...sessionOutput([started], 'Rate limit reached; request timed out\n')),
    undefined,
  );
  assert.deepEqual(providerHostsOf(['codex', 'exec', '-']), ['chatgpt.com', 'api.openai.com']);
  assert.deepEqual(providerHostsOf(['/usr/local/bin/claude', '-p']), ['api.anthropic.com']);
});

test('ревью alpha.81 HIGH-1: шум «failed to refresh available models» и отказ MCP на 127.0.0.1 при достижимом провайдере — обычный простой, выход 21', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  let probes = 0;
  const data = await driveOf(
    env,
    { mode: 'refresh-noise', code: 1 },
    { idleSessions: 2, probe: () => (probes++, Promise.resolve(true)) },
  ).promise;
  assert.equal(data.outcome, 'no-progress', data.message);
  assert.equal(DRIVE_EXIT_CODES[data.outcome], 21);
  assert.equal(data.sessions.length, 2);
  assert.ok(data.sessions.every((s) => s.networkDown === undefined));
  assert.equal(probes, 2, 'проба после каждой упавшей сессии');
  env.store.close();
});

test('ревью alpha.81 MEDIUM-2: проба прошла — паузы снова с первой, срок простоя идёт до сессии не из-за сети', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const answers = [false, true, false, true];
  let agentDir = '';
  const lines: string[] = [];
  const { dir, promise } = driveOf(
    env,
    { mode: 'network-down', code: 0 },
    {
      idleSessions: 1,
      networkBackoffMs: [150, 5000],
      networkWaitMs: 4000,
      probe: () => {
        const next = answers.shift() ?? true;
        if (!answers.length) writeFileSync(join(agentDir, 'net.ok'), '');
        return Promise.resolve(next);
      },
      onLog: (l) => lines.push(l),
    },
  );
  agentDir = dir;
  const started = Date.now();
  const data = await promise;
  // Без сброса паузы второй простой ждал бы 5 с (вторая пауза) и упёрся бы в срок.
  assert.equal(data.outcome, 'no-progress', data.message + '\n' + lines.join('\n'));
  assert.ok(Date.now() - started < 3500, 'вторая пауза — снова первая (150 мс)');
  assert.deepEqual(
    data.sessions.map((s) => s.networkDown === true),
    [true, true, false],
  );
  assert.equal(lines.filter((l) => l === 'сеть вернулась — продолжаю').length, 2);
  env.store.close();
});

test('ревью alpha.81: мигающая сеть (проба проходит, сессия снова без сети) — не бесконечно: после 6 сессий подряд исход environment', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  let n = 0;
  const data = await driveOf(
    env,
    { mode: 'network-down' },
    {
      idleSessions: 1,
      maxSessions: 2,
      networkBackoffMs: [10],
      // После сессии — нет сети, после паузы — есть.
      probe: () => Promise.resolve(n++ % 2 === 1),
    },
  ).promise;
  assert.equal(data.outcome, 'environment', data.message);
  assert.equal(data.sessions.length, 7);
  assert.ok(data.sessions.every((s) => s.networkDown));
  assert.match(data.message, /^7 сессий ведущего подряд упали без сети/);
  env.store.close();
});

test('ревью alpha.81 MEDIUM-6: снятая по сроку сессия при недоступном провайдере — тоже ожидание сети', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const answers = [false, true];
  const data = await driveOf(
    env,
    { mode: 'hang' },
    {
      idleSessions: 1,
      sessionTimeoutMs: 300,
      killGraceMs: 100,
      networkBackoffMs: [20],
      probe: () => Promise.resolve(answers.shift() ?? true),
    },
  ).promise;
  assert.equal(data.outcome, 'no-progress', data.message);
  assert.equal(data.sessions[0]!.timedOut, true);
  assert.equal(data.sessions[0]!.networkDown, true);
  assert.equal(data.sessions[1]!.networkDown, undefined, 'сеть есть — обычная снятая сессия');
  env.store.close();
});

test('ревью alpha.81 MEDIUM-3: проба через HTTP-прокси (CONNECT); SOCKS и неразобранный прокси — пробы нет', async () => {
  const { createServer } = await import('node:net');
  const proxy = (reply: string) =>
    new Promise<{ url: string; close: () => void; seen: string[] }>((done) => {
      const seen: string[] = [];
      const server = createServer((socket) => {
        socket.once('data', (d) => {
          seen.push(d.toString('latin1').split('\r\n')[0]!);
          socket.end(reply);
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as { port: number }).port;
        done({ url: `http://127.0.0.1:${port}`, close: () => server.close(), seen });
      });
    });
  const ok = await proxy('HTTP/1.1 200 Connection established\r\n\r\n');
  assert.equal(await providerReachable(['api.openai.com'], { HTTPS_PROXY: ok.url }), true);
  assert.deepEqual(ok.seen, ['CONNECT api.openai.com:443 HTTP/1.1']);
  ok.close();
  const denied = await proxy('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  assert.equal(
    await providerReachable(['api.openai.com'], { https_proxy: denied.url }, 2000),
    false,
  );
  denied.close();
  assert.equal(
    await providerReachable(['api.openai.com'], { ALL_PROXY: 'socks5://127.0.0.1:1080' }),
    undefined,
  );
  assert.equal(
    await providerReachable(['api.openai.com'], { HTTPS_PROXY: 'not a url' }),
    undefined,
  );
  // Ревью alpha.81: прокси принял и закрыл без ответа, или прислал байты без
  // конца строки и закрыл — проба кончается false, а не висит.
  const silent = await proxy('');
  let t = Date.now();
  assert.equal(
    await providerReachable(['api.openai.com'], { HTTPS_PROXY: silent.url }, 3000),
    false,
  );
  assert.ok(Date.now() - t < 2500, 'закрытие — сразу false');
  silent.close();
  const partial = await proxy('HTTP/1.1 2');
  assert.equal(
    await providerReachable(['api.openai.com'], { HTTPS_PROXY: partial.url }, 3000),
    false,
  );
  partial.close();
  // Прокси молчит и не закрывает — абсолютный срок.
  const { createServer: listen } = await import('node:net');
  const mute = listen(() => {});
  await new Promise<void>((r) => mute.listen(0, '127.0.0.1', r));
  t = Date.now();
  assert.equal(
    await providerReachable(
      ['api.openai.com'],
      { HTTPS_PROXY: `http://127.0.0.1:${(mute.address() as { port: number }).port}` },
      300,
    ),
    false,
  );
  assert.ok(Date.now() - t < 2000);
  mute.close();
  // 407 — решить нельзя; неразбираемые учётные данные — тоже.
  const auth = await proxy('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  assert.equal(await providerReachable(['api.openai.com'], { HTTPS_PROXY: auth.url }), undefined);
  auth.close();
  assert.equal(
    await providerReachable(['api.openai.com'], { HTTPS_PROXY: 'http://u:%E0%A4%A@127.0.0.1:1' }),
    undefined,
  );
  // NO_PROXY: хост пробы — напрямую, мимо прокси.
  const bypassed = await proxy('HTTP/1.1 200 Connection established\r\n\r\n');
  assert.equal(
    await providerReachable(
      ['nonexistent.invalid'],
      { HTTPS_PROXY: bypassed.url, NO_PROXY: '.invalid' },
      2000,
    ),
    false,
    'мимо прокси: прямое соединение с несуществующим хостом не удалось',
  );
  assert.deepEqual(bypassed.seen, [], 'прокси не спрашивали');
  bypassed.close();
  // NO_PROXY с голым IPv6-адресом: двоеточия — сам адрес, а не порт.
  const v6bypass = await proxy('HTTP/1.1 200 Connection established\r\n\r\n');
  assert.equal(
    await providerReachable(['::1'], { HTTPS_PROXY: v6bypass.url, NO_PROXY: '::1' }, 2000),
    false,
  );
  assert.deepEqual(v6bypass.seen, [], 'мимо прокси');
  v6bypass.close();
  // IPv6-адрес прокси в скобках.
  const v6 = await new Promise<{ port: number; close: () => void } | undefined>((done) => {
    const server = listen((socket) =>
      socket.once('data', () => socket.end('HTTP/1.1 200 Connection established\r\n\r\n')),
    );
    server.once('error', () => done(undefined));
    server.listen(0, '::1', () =>
      done({ port: (server.address() as { port: number }).port, close: () => server.close() }),
    );
  });
  if (v6) {
    assert.equal(
      await providerReachable(['api.openai.com'], { HTTPS_PROXY: `http://[::1]:${v6.port}` }, 2000),
      true,
    );
    v6.close();
  }
});

test('ревью alpha.81 MEDIUM-3: пробы нет — решают признаки: с признаками ждать сеть, без них — обычный простой', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  // Без пробы после паузы — новая сессия, но срок простоя идёт дальше; предел
  // мигающей сети (6) без прошедшей пробы не действует — только --network-wait.
  // Счёт сессий, а не время: драйвер снимается сигналом после девятой.
  const abort = new AbortController();
  const down = await driveOf(
    env,
    { mode: 'network-down' },
    {
      idleSessions: 1,
      networkBackoffMs: [5],
      networkWaitMs: 600_000,
      signal: abort.signal,
      probe: () => Promise.resolve(undefined),
      onLog: (l) => {
        if (/^сессия 9 закончилась/.test(l)) abort.abort();
      },
    },
  ).promise;
  assert.equal(down.outcome, 'aborted', down.message);
  assert.ok(down.sessions.length >= 9, String(down.sessions.length));
  // Девятую сессию сигнал снял до её разбора.
  assert.ok(
    down.sessions.slice(0, 8).every((s) => s.networkDown),
    'все сессии до сигнала — без сети',
  );
  // Срок --network-wait без пробы по-прежнему кончает ожидание исходом environment.
  const bounded = await driveOf(
    env,
    { mode: 'network-down' },
    {
      idleSessions: 1,
      networkBackoffMs: [5],
      networkWaitMs: 200,
      probe: () => Promise.resolve(undefined),
    },
  ).promise;
  assert.equal(bounded.outcome, 'environment', bounded.message);
  assert.match(bounded.message, /^сеть или провайдер недоступны дольше 1 с/);
  const plain = await driveOf(
    env,
    { code: 1 },
    { idleSessions: 1, probe: () => Promise.resolve(undefined) },
  ).promise;
  assert.equal(plain.outcome, 'no-progress');
  assert.equal(plain.sessions[0]!.networkDown, undefined);
  env.store.close();
});

test('ревью alpha.81: зависшая проба не держит драйвер — сигнал кончает его исходом aborted', async () => {
  const env = engineOf();
  ready(env.engine, graphOf({ a: [] }));
  const abort = new AbortController();
  const { promise } = driveOf(
    env,
    { code: 1 },
    {
      idleSessions: 1,
      signal: abort.signal,
      probe: () => {
        setTimeout(() => abort.abort(), 50);
        return new Promise<boolean>(() => {});
      },
    },
  );
  const data = await promise;
  assert.equal(data.outcome, 'aborted');
  env.store.close();
});

// alpha.82 (P16a): ревью выпуска запускает сам драйвер — сессия ведущего
// только ради `review-release --detach` не нужна.
const RELEASE_REVIEW = fileURLToPath(
  new URL('./fixtures/lead-drive/release-review.ts', import.meta.url),
);

/** Весь код принят; запись прошлого `run --detach` — вызов поддельного ревью с исходом `mode`. */
function releaseReadyOf(mode: 'approved' | 'findings' | 'none', policy = policyOf()) {
  const env = engineOf(policy);
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  accept(env.engine, a.id, a.token);
  writeFileSync(
    join(env.dir, 'run-detach.json'),
    JSON.stringify({
      invocation: [process.execPath, '--import', import.meta.resolve('tsx'), RELEASE_REVIEW, mode],
      args: ['--state', env.dir],
      cwd: env.dir,
      log: join(env.dir, 'run.log'),
      pid: 1,
      at: new Date().toISOString(),
      confirmed: true,
    }),
  );
  return env;
}
const launches = (dir: string) => {
  const file = join(dir, 'fake-review-launches');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
};

for (const mode of ['approved', 'findings'] as const)
  test(`alpha.82: release-ready без раунда — драйвер сам запускает review-release; ведущий разбужен уже с итогом (${mode})`, async () => {
    const env = releaseReadyOf(mode);
    const lines: string[] = [];
    const logDir = mkdtempSync(join(tmpdir(), 'harness-drive-logs-'));
    const { dir, promise } = driveOf(
      env,
      {},
      { idleSessions: 1, logDir, onLog: (l) => lines.push(l) },
    );
    const data = await promise;
    const started = launches(env.dir);
    assert.equal(started.length, 1, `ревью запущено один раз: ${started.join('\n')}`);
    assert.equal(
      started[0],
      `review-release --state ${env.dir} --policy ${join(env.dir, 'policy.json')}`,
      'команда и аргументы ревью',
    );
    assert.ok(
      lines.some((l) =>
        /драйвер запустил review-release --detach \(pid \d+, журнал .*drive-review-release-1\.log.*\) — сессии ведущего не нужно/.test(
          l,
        ),
      ),
      'строка хода о запуске: ' + lines.join('\n'),
    );
    assert.ok(existsSync(join(logDir, 'drive-review-release-1.log')), 'журнал ревью — в --log');
    assert.equal(sessionFiles(dir).length, 1, 'одна сессия ведущего — уже после ревью');
    const rec = await sessionRecord(dir, 1);
    assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready', 'событие сессии');
    if (mode === 'approved')
      assert.match(
        rec.stdin,
        /раунд 1 одобрен на текущей цели \(его запустил драйвер\) — запишите `\$H release done`/,
        'сводка: одобрено драйвером — release done',
      );
    else {
      assert.match(
        rec.stdin,
        /раунд 1 не одобрен \(его запустил драйвер\), открытых находок 1, блокирующих 1 — заведите одну работу исправлений/,
        'сводка: находки — работа исправлений',
      );
      assert.match(rec.stdin, /следующий раунд драйвер запустит сам/, 'следующий раунд — драйвер');
    }
    assert.match(
      rec.stdin,
      /\$H review-release --detach .*# повтор/,
      'строка повтора ревью осталась',
    );
    assert.match(rec.stdin, /\| fake release review: round 1/, 'хвост журнала ревью в сводке');
    // Ведущий решения не принял: та же цель и тот же раунд — второго запуска нет.
    assert.equal(data.outcome, 'no-progress', 'исход без решения ведущего');
    assert.equal(launches(env.dir).length, 1, 'второго запуска нет');
    env.store.close();
  });

test('alpha.82: ревью драйвера вышло без раунда (отказ gates) — ведущий разбужен с хвостом журнала, второго запуска нет', async () => {
  const env = releaseReadyOf('none');
  const lines: string[] = [];
  const { dir, promise } = driveOf(env, {}, { idleSessions: 1, onLog: (l) => lines.push(l) });
  const data = await promise;
  assert.equal(launches(env.dir).length, 1, 'ревью запущено ровно один раз');
  assert.equal(sessionFiles(dir).length, 1, 'одна сессия ведущего');
  const rec = await sessionRecord(dir, 1);
  assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready', 'событие сессии');
  assert.ok(
    rec.stdin.includes(
      `Журнал последнего review-release --detach: ${join(env.dir, 'drive-review-release-1.log')}`,
    ),
    'журнал ревью драйвера (без --log — в каталоге состояния): ' + rec.stdin,
  );
  assert.match(rec.stdin, /\| fake release review: NOT_READY gates refused/, 'хвост журнала');
  assert.doesNotMatch(rec.stdin, /Ревью выпуска: раунд/, 'раунда нет — строки итога нет');
  assert.match(
    rec.stdin,
    /\$H review-release --detach --log <журнал ревью>/,
    'команда ревью для ведущего',
  );
  assert.equal(data.outcome, 'no-progress', 'исход без решения ведущего');
  assert.equal(
    lines.filter((l) => /драйвер запустил review-release/.test(l)).length,
    1,
    'одна строка запуска: ' + lines.join('\n'),
  );
  env.store.close();
});

for (const [name, policy] of [
  [
    'политика из двух репозиториев',
    () =>
      policyOf((p: Record<string, unknown>) => {
        const repos = p.repositories as Record<string, unknown>[];
        repos.push({ ...structuredClone(repos[0]), id: 'web', path: 'web' });
      }),
  ],
  [
    'ревью выпуска — совет (release.review: advisory)',
    () => policyOf((p: Record<string, unknown>) => (p.release = { review: 'advisory' })),
  ],
] as const)
  test(`alpha.82: ${name} — прежнее поведение: драйвер ревью не запускает, будит ведущего`, async () => {
    const env = releaseReadyOf('approved', policy());
    const lines: string[] = [];
    const { dir, promise } = driveOf(env, {}, { idleSessions: 1, onLog: (l) => lines.push(l) });
    await promise;
    assert.deepEqual(launches(env.dir), [], 'драйвер ревью не запускал');
    assert.ok(!lines.some((l) => /review-release --detach \(pid/.test(l)), lines.join('\n'));
    const rec = await sessionRecord(dir, 1);
    assert.equal(rec.env.HARNESS_LEAD_DRIVE_EVENT, 'release-ready', 'событие сессии');
    assert.match(
      rec.stdin,
      /\$H review-release --detach --log <журнал ревью>/,
      'ведущий запускает ревью сам',
    );
    assert.doesNotMatch(rec.stdin, /Ревью выпуска: раунд/, 'раунда нет');
    env.store.close();
  });

test('alpha.84: lead drive при старте убирает брошенный корень controller с меткой; корень без метки и корень живого процесса остаются', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-base-')));
  const uid = userInfo().uid;
  const marker = (stateDir: string) =>
    JSON.stringify({ owner: 'devcontour-harness', kind: 'controller-temp', stateDir });
  const root = (hex: string, files: Record<string, string>) => {
    const path = join(base, `hx-${hex}-${uid}`);
    mkdirSync(path);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
    return path;
  };
  const statesParent = mkdtempSync(join(tmpdir(), 'states-'));
  const dead = root('aaaaaaaaaaa1', {
    '.hx-controller-temp.json': marker(join(statesParent, 'gone')),
    '.hx-pid-2147483001': '',
    'dc-gate-x': '',
  });
  const unmarked = root('aaaaaaaaaaa2', { 'dc-gate-x': '' });
  const live = root('aaaaaaaaaaa3', {
    '.hx-controller-temp.json': marker(join(statesParent, 'gone-too')),
    [`.hx-pid-${process.pid}`]: '',
  });
  const dir = join(mkdtempSync(join(tmpdir(), 'harness-drive-sweep-')), 'state');
  const lines: string[] = [];
  const { promise } = driveOf(
    { dir, engine: { policy: policyOf() } },
    {},
    { idleSessions: 1, tempBase: base, onLog: (line) => lines.push(line) },
  );
  await promise;
  assert.ok(!existsSync(dead), 'брошенный корень с меткой убран');
  assert.ok(existsSync(unmarked), 'корень без метки остаётся');
  assert.ok(existsSync(live), 'корень живого процесса остаётся');
  assert.ok(
    lines.some((l) => l === `убраны брошенные корни controller в ${base}: 1`),
    lines.join('\n'),
  );
});
