/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит сырой JSON политики до разбора схемой.
 */
/**
 * 0.1.0-alpha.84: поток pair в драйвере ведущего (`lead drive --brief`).
 * Настроенный репозиторий — исполнитель начинает по постановке без сессии
 * ведущего; smoke и проба исполнителя идут после запуска, их провал снимает
 * исполнителя и будит ведущего; первая настройка остаётся ведущему. Находки
 * раунда ревью выпуска — поручение исправлений без ведущего; предел раундов
 * и раунд «новых больше, чем закрытых» — выход owner.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE_ENVIRONMENT_TEXT } from '../src/control/review-code.ts';
import {
  WORKSPACE_OWNER,
  digestOf,
  workGraphSchema,
  type CodeReviewRecord,
  type ExecutionPolicy,
  type ExecutionView,
  type WorkGraph,
} from '../src/contracts/index.ts';
import { driveLead, rememberDriveGoals, type PairCheck } from '../src/control/drive.ts';
import { leadNote, pairContinuedRecords, recordPairContinue } from '../src/control/lead.ts';
import { doctor } from '../src/control/doctor.ts';
import {
  briefCriteria,
  lastReleaseRecord,
  pairFixGraph,
  pairReleaseGraph,
  pairRoundDecision,
  pairSetupProblem,
  roundBalance,
} from '../src/control/pair.ts';
import { PAIR_SAME_CLASS_TEXT, RELEASE_FIX_SETTING_TEXT } from '../src/thin/prompt.ts';
import { leadDriveDataSchema } from '../src/contracts/cli.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
import { engineOf, graphOf, policyOf, ready, sha, trustNone } from './engine-fixture.ts';

const AGENT = fileURLToPath(new URL('./fixtures/lead-drive/agent.mjs', import.meta.url));
const RELEASE_REVIEW = fileURLToPath(
  new URL('./fixtures/lead-drive/release-review.ts', import.meta.url),
);
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const GOALS = 'ЦЕЛИ ОПЕРАТОРА: выпуск принят и закрыт';

const BRIEF = [
  '# Tea photos',
  '',
  'Users attach a photo to each tea.',
  '',
  '## Acceptance',
  '',
  '- A photo up to 5 MB uploads and shows on the tea page',
  '- A larger file is refused with a clear message',
  '',
  '## Notes',
  '',
  '- keep the old pages working',
].join('\n');

const pairPolicy = (edit: (p: Record<string, any>) => void = () => {}) =>
  policyOf((p: Record<string, any>) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'pair';
    edit(p);
  });

const sessionFiles = (dir: string) => readdirSync(dir).filter((f) => /^session-\d+\.json$/.test(f));

/** Драйвер pair над каталогом `stateDir` с поддельным ведущим (`exit`). */
function drivePair(
  stateDir: string,
  policy: ExecutionPolicy,
  extra: Partial<Parameters<typeof driveLead>[0]> = {},
) {
  const agentDir = mkdtempSync(join(tmpdir(), 'harness-pair-agent-'));
  const policyDir = mkdtempSync(join(tmpdir(), 'harness-pair-policy-'));
  const policyPath = join(policyDir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(policy));
  if (existsSync(join(stateDir, 'state.sqlite'))) rememberDriveGoals(stateDir, GOALS);
  const lines: string[] = [];
  const promise = driveLead({
    stateDir,
    policy,
    policyPath,
    baseDir: stateDir,
    agent: [process.execPath, AGENT, agentDir, 'exit', '0'],
    goals: GOALS,
    harness: ['/opt/harness/bin/harness'],
    pollMs: 50,
    graceMs: 0,
    waitTimeoutMs: 300,
    repeatWaitMs: 300,
    idleSessions: 1,
    probe: () => Promise.resolve(true),
    onLog: (l) => lines.push(l),
    ...extra,
  });
  return { agentDir, policyDir, promise, lines };
}

/**
 * Поддельный запуск run: регистрирует граф файла в состоянии, согласует его
 * (pair — без раунда ревью плана) и ставит метку идущего run (этот процесс).
 */
function fakeLaunch(
  stateDir: string,
  policy: ExecutionPolicy,
  calls: { file: string; at: number }[],
) {
  return (file: string) => {
    const env = engineOf(policy, stateDir);
    try {
      const graph = workGraphSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      env.engine.register(graph, trustNone);
      env.engine.approve(graph.id, 'agent');
      // Метка — по настоящему времени: её срок сверяет ожидание драйвера.
      env.clock.now = Date.now();
      env.engine.recordRunStart(process.pid, 60_000);
    } finally {
      env.store.close();
    }
    // Время — конца запуска: smoke, начатый до него, был бы раньше.
    calls.push({ file, at: Date.now() });
    return Promise.resolve({ pid: process.pid });
  };
}

const waitFor = async (what: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!what()) {
    if (Date.now() > until) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('pair: настроенный репозиторий — исполнитель по постановке без сессии ведущего и ревью плана; smoke — после запуска', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'harness-pair-state-'));
  const policy = pairPolicy();
  const calls: { file: string; at: number }[] = [];
  let smokeAt = 0;
  let doctorAt = 0;
  const abort = new AbortController();
  const { promise, lines, agentDir, policyDir } = drivePair(stateDir, policy, {
    signal: abort.signal,
    pair: {
      brief: BRIEF,
      answers: 'Formats: JPEG and PNG only.',
      doctor: () => {
        doctorAt = Date.now();
        return Promise.resolve({ ok: true, detail: 'ok' });
      },
      smoke: async (): Promise<PairCheck> => {
        smokeAt = Date.now();
        await new Promise((r) => setTimeout(r, 100));
        return { ok: true, detail: 'ok' };
      },
      launch: fakeLaunch(stateDir, policy, calls),
      stopWriter: () => assert.fail('исполнитель не снимается при прошедшем smoke'),
    },
  });
  await waitFor(() => lines.some((l) => /smoke и проба исполнителя прошли/.test(l)));
  await new Promise((r) => setTimeout(r, 500));
  abort.abort();
  const data = await promise;
  assert.equal(data.outcome, 'aborted');
  assert.deepEqual(data.sessions, [], 'ни одной сессии ведущего');
  assert.deepEqual(sessionFiles(agentDir), []);
  leadDriveDataSchema.parse(data);
  assert.equal(calls.length, 1, 'run запущен один раз');
  assert.ok(doctorAt && doctorAt <= calls[0]!.at, 'doctor — до запуска');
  assert.ok(smokeAt >= calls[0]!.at, 'smoke — после запуска исполнителя, не до');
  // Граф — рядом с политикой (.harness/work), постановка — рядом с ним.
  const file = calls[0]!.file;
  assert.equal(dirname(file), join(policyDir, 'work'));
  const graph = workGraphSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  assert.equal(graph.orders.length, 1);
  const order = graph.orders[0]!;
  assert.match(order.goal, /Users attach a photo to each tea/);
  assert.match(order.goal, /Formats: JPEG and PNG only/, 'ответы владельца — в цели');
  assert.deepEqual(order.acceptance, [
    'A photo up to 5 MB uploads and shows on the tea page',
    'A larger file is refused with a clear message',
  ]);
  assert.deepEqual(order.writeScope, ['.']);
  assert.equal(order.gates, undefined, 'все gates репозитория — самопроверка исполнителя');
  const brief = readFileSync(file.replace(/\.json$/, '.brief.md'), 'utf8');
  assert.match(brief, /# Tea photos/);
  assert.match(brief, /Formats: JPEG and PNG only/);
  assert.ok(
    lines.some((l) => /исполнитель начал по постановке без сессии ведущего и ревью плана/.test(l)),
    lines.join('\n'),
  );
  // Ревью плана нет: граф согласован без раунда.
  const env = engineOf(policy, stateDir);
  try {
    assert.equal(env.engine.reviews('plan', graph.id).length, 0);
    assert.equal(
      env.engine.read((v) => v.work(order.id)?.status),
      'ready',
    );
  } finally {
    env.store.close();
  }
});

test('pair: провал smoke параллельно исполнителю — исполнитель снят, ведущий разбужен с итогом проверки', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'harness-pair-state-'));
  const policy = pairPolicy();
  const calls: { file: string; at: number }[] = [];
  let stopped = 0;
  let stoppedPid: number | undefined;
  const { promise, agentDir } = drivePair(stateDir, policy, {
    pair: {
      brief: BRIEF,
      doctor: () => Promise.resolve({ ok: true, detail: 'ok' }),
      smoke: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return { ok: false, detail: 'compose up: port 5432 is already allocated' };
      },
      launch: fakeLaunch(stateDir, policy, calls),
      stopWriter: (pid) => {
        stopped++;
        stoppedPid = pid;
        // Run снят: метки идущего run больше нет.
        const env = engineOf(policy, stateDir);
        env.clock.now = Date.now();
        try {
          env.engine.clearRunStart(process.pid);
        } finally {
          env.store.close();
        }
      },
    },
  });
  const data = await promise;
  assert.equal(calls.length, 1);
  assert.equal(stopped, 1, 'исполнитель снят один раз');
  assert.equal(stoppedPid, process.pid, 'снят run, который запустил сам драйвер');
  assert.ok(data.sessions.length >= 1, JSON.stringify(data));
  assert.equal(data.sessions[0]!.kind, 'stopped');
  const rec = JSON.parse(readFileSync(join(agentDir, 'session-1.json'), 'utf8')) as {
    stdin: string;
  };
  assert.match(rec.stdin, /Поток pair: smoke или проба исполнителя.*упали — исполнитель снят/);
  assert.match(rec.stdin, /port 5432 is already allocated/);
  // Итог — одной сессии: следующая его не повторяет.
  if (existsSync(join(agentDir, 'session-2.json')))
    assert.doesNotMatch(
      readFileSync(join(agentDir, 'session-2.json'), 'utf8'),
      /port 5432 is already allocated/,
    );
});

test('pair: первая настройка — ведущему (doctor не прошёл или нет test gate); run драйвер не запускает', async () => {
  for (const variant of ['doctor', 'no-test-gate'] as const) {
    const stateDir = mkdtempSync(join(tmpdir(), 'harness-pair-state-'));
    const policy =
      variant === 'doctor'
        ? pairPolicy()
        : pairPolicy((p) => {
            for (const g of p.repositories[0].gates) g.kind = 'check';
          });
    const calls: { file: string; at: number }[] = [];
    let doctored = 0;
    const { promise, agentDir, lines } = drivePair(stateDir, policy, {
      pair: {
        brief: BRIEF,
        doctor: () => {
          doctored++;
          return Promise.resolve({ ok: false, detail: 'gates: unit — нет команды' });
        },
        smoke: () => assert.fail('smoke без запуска не идёт'),
        launch: fakeLaunch(stateDir, policy, calls),
      },
    });
    const data = await promise;
    assert.equal(calls.length, 0, `${variant}: run не запущен`);
    assert.equal(doctored, variant === 'doctor' ? 1 : 0, `${variant}: doctor`);
    assert.ok(data.sessions.length >= 1, `${variant}: настройку делает ведущий`);
    assert.equal(data.sessions[0]!.kind, 'stopped');
    assert.ok(existsSync(join(agentDir, 'session-1.json')));
    assert.ok(
      lines.some((l) => /pair: .*(doctor не прошёл|нет test gate)/.test(l)),
      `${variant}: ${lines.join('\n')}`,
    );
  }
});

test('pair: работы уже есть (перезапуск драйвера) — старт по постановке не повторяется', async () => {
  const policy = pairPolicy();
  const env = engineOf(policy);
  ready(env.engine, graphOf({ a: [] }));
  env.store.close();
  const calls: { file: string; at: number }[] = [];
  const abort = new AbortController();
  const { promise, lines } = drivePair(env.dir, policy, {
    signal: abort.signal,
    pair: {
      brief: BRIEF,
      doctor: () => assert.fail('doctor не нужен'),
      launch: fakeLaunch(env.dir, policy, calls),
    },
  });
  await new Promise((r) => setTimeout(r, 400));
  abort.abort();
  await promise;
  assert.equal(calls.length, 0);
  assert.ok(
    lines.some((l) => /pair: --brief не применён — в состоянии уже есть работы/.test(l)),
    lines.join('\n'),
  );
});

/** Принять работу в тонком режиме без gates (pair): фазы и CAS. */
function acceptPair(e: ReturnType<typeof engineOf>['engine'], id: string, token: string) {
  e.phase(id, token, 'verifying', { candidateSha: sha('c') });
  e.phase(id, token, 'integrating', { integrationSha: sha('d') });
  e.finish(id, token, sha('d'));
}

/** Состояние pair: работа принята, запись прошлого run — поддельное ревью выпуска (`findings`). */
function releaseReadyPair(policy: ExecutionPolicy) {
  const env = engineOf(policy);
  ready(env.engine, graphOf({ a: [] }));
  const a = env.engine.claim('c1')!;
  acceptPair(env.engine, a.id, a.token);
  writeFileSync(
    join(env.dir, 'run-detach.json'),
    JSON.stringify({
      invocation: [
        process.execPath,
        '--import',
        import.meta.resolve('tsx'),
        RELEASE_REVIEW,
        'findings',
      ],
      args: ['--state', env.dir],
      cwd: env.dir,
      log: join(env.dir, 'run.log'),
      pid: 1,
      at: new Date().toISOString(),
      confirmed: true,
    }),
  );
  env.store.close();
  return env;
}

test('pair: находки раунда — поручение исправлений в ту же сессию без ведущего; граф — механически из находок', async () => {
  const policy = pairPolicy();
  const env = releaseReadyPair(policy);
  const calls: { file: string; at: number }[] = [];
  const abort = new AbortController();
  const { promise, lines } = drivePair(env.dir, policy, {
    signal: abort.signal,
    pair: { brief: BRIEF, launch: fakeLaunch(env.dir, policy, calls) },
  });
  await waitFor(() => calls.length > 0, 15_000);
  await new Promise((r) => setTimeout(r, 500));
  abort.abort();
  const data = await promise;
  assert.deepEqual(data.sessions, [], 'ведущий не разбужен');
  assert.equal(calls.length, 1, 'исправление запущено один раз');
  const graph = workGraphSchema.parse(JSON.parse(readFileSync(calls[0]!.file, 'utf8')));
  assert.match(graph.id, /^pair-fix-1-/);
  const order = graph.orders[0]!;
  assert.match(order.id, /^release-fix-1-/);
  assert.match(order.goal, /Release review round 1 .* found 1 blocking defect/);
  assert.match(order.goal, /нет проверки пустого ввода/, 'находка — в поручении');
  assert.ok(order.goal.includes(RELEASE_FIX_SETTING_TEXT), '«настройку — во все места»');
  assert.ok(order.goal.includes(PAIR_SAME_CLASS_TEXT), '«тот же класс — везде»');
  assert.equal(order.acceptance.length, 1);
  assert.match(order.acceptance[0]!, /is fixed, and so is every other instance of the same class/);
  assert.equal(order.criteriaSources?.[0]?.kind, 'review-finding');
  assert.ok(
    lines.some((l) => /pair: раунд 1 — 1 блокирующих находок ушли той же сессии/.test(l)),
    lines.join('\n'),
  );
  // Без графа исправлений от ведущего: поручение исправления выпуска.
  const after = engineOf(policy, env.dir);
  try {
    assert.equal(
      after.engine.read((v) => v.local('work-seen', WORKSPACE_OWNER, order.id)?.releaseFix),
      'CR-release-1',
      'работа записана исправлением выпуска',
    );
  } finally {
    after.store.close();
  }
});

test('pair: предел раундов выпуска — выход owner без исправления и без сессии ведущего', async () => {
  const policy = pairPolicy((p) => (p.release = { maxRounds: 1 }));
  const env = releaseReadyPair(policy);
  const calls: { file: string; at: number }[] = [];
  const { promise } = drivePair(env.dir, policy, {
    pair: { brief: BRIEF, launch: fakeLaunch(env.dir, policy, calls) },
  });
  const data = await promise;
  assert.equal(data.outcome, 'owner');
  assert.match(data.message, /предел раундов ревью выпуска потока pair исчерпан: раунд 1 из 1/);
  assert.deepEqual(data.sessions, []);
  assert.equal(calls.length, 0);
  assert.ok(
    data.notices.some((n) => n.kind === 'owner-waiting' && /release\.maxRounds/.test(n.message)),
  );
  leadDriveDataSchema.parse(data);
});

test('pair: выход драйвера тонкого режима снимает стеки docker состояния (stack-teardown), чужие не трогает', async () => {
  const policy = pairPolicy((p) => (p.release = { maxRounds: 1 }));
  const env = releaseReadyPair(policy);
  const calls: string[][] = [];
  // Репозиторий политики (`.` от каталога политики) — сам каталог состояния
  // (ревью R2-N1): снимается только стек подкаталога harness (`agent/`),
  // стек владельца из другого подкаталога остаётся.
  const containers = [
    ['aaaaaa1', 'mine', join(env.dir, 'agent', 'L1', 'tree')],
    ['aaaaaa2', 'foreign', join(tmpdir(), 'someone-else')],
    ['aaaaaa3', 'owner', join(env.dir, 'tree')],
  ];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const stdout = args[0] === 'ps' ? containers.map((c) => c.join('\t')).join('\n') + '\n' : '';
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  const { promise, lines } = drivePair(env.dir, policy, {
    pair: { brief: BRIEF, launch: fakeLaunch(env.dir, policy, []) },
    docker,
  });
  const data = await promise;
  assert.equal(data.outcome, 'owner');
  assert.equal(calls[0]?.[0], 'ps', 'уборка на выходе драйвера');
  assert.deepEqual(
    calls.filter((c) => c[0] === 'rm'),
    [['rm', '-f', '-v', 'aaaaaa1']],
    'снят только контейнер из подкаталога harness каталога состояния',
  );
  assert.ok(
    lines.some((l) => /убран стек docker mine/.test(l)),
    lines.join('\n'),
  );
});

/** Запись раунда ревью выпуска для решений pair. */
function round(
  n: number,
  head: string,
  findings: Partial<CodeReviewRecord['findings'][number]>[],
): CodeReviewRecord {
  return {
    id: `CR-release-${n}`,
    kind: 'release',
    acceptance: false,
    subject: digestOf('subject'),
    repositoryId: 'app',
    role: 'developer',
    refs: { base: sha('a'), head },
    base: sha('a'),
    head,
    mergeBase: sha('a'),
    files: [],
    filesTotal: 0,
    commits: 1,
    diffDigest: digestOf('diff'),
    round: n,
    at: `2026-01-01T00:0${n}:00.000Z`,
    approved: false,
    summary: 'blockers',
    authorRuntime: 'claude',
    reviewerRuntime: 'codex',
    sameVendor: false,
    reviewerBinding: digestOf('binding'),
    findings: findings.map((f, i) => ({
      id: digestOf(`f-${n}-${i}`),
      severity: 'blocking',
      message: `defect ${n}.${i}`,
      status: 'open',
      openedIn: n,
      changedIn: n,
      ...f,
    })),
    artifact: 'x',
  };
}

/** Вид состояния для решений pair: записи раундов, зарегистрированные графы, журнал ведущего. */
const viewOf = (records: CodeReviewRecord[], graphs: string[] = [], continued: string[] = []) =>
  ({
    local: (kind: string) =>
      kind === 'lead' && continued.length
        ? {
            entries: continued.map((id) => ({
              at: '2026-01-01T01:00:00.000Z',
              kind: 'command',
              action: 'lead.continue-round',
              plain: `владелец продолжил выпуск pair после раунда 1: ещё одно поручение исправлений (запись ${id})`,
            })),
          }
        : undefined,
    locals: (kind: string) =>
      kind === 'code-reviews' ? records.map((value) => ({ key: value.id, value })) : [],
    graph: (id: string) => (graphs.includes(id) ? { id } : undefined),
  }) as unknown as ExecutionView;

test('pair: решение после раунда — исправление, предел раундов, «новых больше, чем закрытых», устаревший раунд', () => {
  const policy = pairPolicy();
  const head = sha('h');
  // Раунд 1 с находкой — исправление.
  const r1 = round(1, head, [{}]);
  const fix = pairRoundDecision(viewOf([r1]), policy, head);
  assert.equal(fix.kind, 'fix');
  // Раунд не на текущей цели и уже зарегистрированное исправление — ничего.
  assert.equal(pairRoundDecision(viewOf([r1]), policy, sha('x')).kind, 'none');
  assert.equal(
    pairRoundDecision(viewOf([r1], [fix.kind === 'fix' ? fix.graph.id : '']), policy, head).kind,
    'none',
  );
  // Одобренный раунд — решает ведущий (release done).
  assert.equal(pairRoundDecision(viewOf([round(1, head, [])]), policy, head).kind, 'none');
  // Раунд 2: закрыл 2 прежних, поднял 1 новую — сходится, исправление.
  const closed = { status: 'closed' as const, openedIn: 1, changedIn: 2 };
  // Прежний раунд: открытые находки с ID находок раунда 2 под номерами `idx`.
  const prev = (...idx: number[]) =>
    round(
      1,
      head,
      idx.map((i) => ({ id: digestOf(`f-2-${i}`) })),
    );
  const r2ok = round(2, head, [closed, closed, {}]);
  assert.deepEqual(roundBalance(r2ok), { added: 1, closed: 2 });
  assert.equal(pairRoundDecision(viewOf([prev(0, 1), r2ok]), policy, head).kind, 'fix');
  // Раунд 2: закрыл 1, поднял 2 — владельцу.
  const r2bad = round(2, head, [closed, {}, {}]);
  assert.deepEqual(roundBalance(r2bad), { added: 2, closed: 1 });
  const stop = pairRoundDecision(viewOf([prev(0), r2bad]), policy, head);
  assert.equal(stop.kind, 'owner');
  assert.match(
    stop.kind === 'owner' ? stop.reason : '',
    /принёс больше новых блокирующих находок \(2\), чем закрыл \(1\)/,
  );
  // Ровно столько же новых, сколько закрытых, — продолжение.
  assert.equal(
    pairRoundDecision(viewOf([prev(0), round(2, head, [closed, {}])]), policy, head).kind,
    'fix',
  );
  // Предел раундов: раунд 4 из 4 (умолчание) — владельцу; раунд 3 — исправление.
  const many = (n: number) => round(n, head, [{ openedIn: 1 }]);
  assert.equal(pairRoundDecision(viewOf([many(3)]), policy, head).kind, 'fix');
  const cap = pairRoundDecision(viewOf([many(4)]), policy, head);
  assert.equal(cap.kind, 'owner');
  assert.match(cap.kind === 'owner' ? cap.reason : '', /раунд 4 из 4/);
  // Gate упал по окружению (находка controller) — раунд решает ведущий, не
  // исполнитель; gate, упавший по коду, — обычное исправление.
  const envGate = {
    id: digestOf({ subject: digestOf('subject'), controller: 'gate', gate: 'unit' }),
    rule: 'controller-gate:unit',
    path: 'gate:unit',
    message: `Gate unit did not pass. ${GATE_ENVIRONMENT_TEXT} (tool-missing), not a code defect.`,
  };
  assert.equal(
    pairRoundDecision(viewOf([round(1, head, [envGate, {}])]), policy, head).kind,
    'none',
  );
  // Ревью alpha.84: находка reviewer с правилом и текстом controller, но со
  // своим ID — обычная находка: исправление, не ведущему.
  const mimic = { ...envGate, id: digestOf('reviewer text') };
  assert.equal(pairRoundDecision(viewOf([round(1, head, [mimic, {}])]), policy, head).kind, 'fix');
  const codeGate = { rule: 'controller-gate:unit', message: 'Gate unit failed (exit 1).' };
  assert.equal(pairRoundDecision(viewOf([round(1, head, [codeGate])]), policy, head).kind, 'fix');
  // Вне pair — никогда.
  const solo = policyOf((p: Record<string, any>) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'solo';
  });
  assert.equal(pairRoundDecision(viewOf([r1]), solo, head).kind, 'none');
});

test('pair: критерии из постановки, поручение выпуска и исправлений — по схеме; настройка', () => {
  assert.deepEqual(briefCriteria(BRIEF), [
    'A photo up to 5 MB uploads and shows on the tea page',
    'A larger file is refused with a clear message',
  ]);
  // Без раздела — пункты списков; без списков — общий критерий.
  assert.deepEqual(briefCriteria('Do it.\n\n- one thing\n* two things\n1. three'), [
    'one thing',
    'two things',
    'three',
  ]);
  assert.deepEqual(briefCriteria('Just make tea photos work.'), [
    'Everything the release brief asks for works as the brief describes',
  ]);
  const many = Array.from({ length: 40 }, (_, i) => `- item number ${i}`).join('\n');
  assert.equal(briefCriteria(many).length, 30);
  const policy = pairPolicy();
  const long = 'x'.repeat(20_000);
  const graph: WorkGraph = pairReleaseGraph(policy, '# Big\n\n' + long, { briefPath: '/b.md' });
  assert.ok(graph.orders[0]!.goal.length <= 12_000);
  assert.match(graph.orders[0]!.goal, /the brief continues: read the whole file \/b\.md/);
  assert.equal(
    pairReleaseGraph(policy, BRIEF).id,
    pairReleaseGraph(policy, BRIEF).id,
    'тот же граф',
  );
  const fix = pairFixGraph(
    policy,
    round(
      1,
      sha('h'),
      Array.from({ length: 35 }, () => ({ message: 'm'.repeat(2000) })),
    ),
  );
  assert.equal(fix.orders[0]!.acceptance.length, 30);
  assert.ok(fix.orders[0]!.goal.length <= 12_000);
  assert.ok(fix.orders[0]!.goal.includes(PAIR_SAME_CLASS_TEXT));
  // Настройка: один репозиторий с test gate.
  assert.equal(pairSetupProblem(policy), undefined);
  assert.match(
    pairSetupProblem(policyOf((p: Record<string, any>) => (p.harnessMode = 'thin'))) ?? '',
    /поток не pair/,
  );
});

test('pair: lead drive --brief вне потока pair и --owner-answers без --brief — отказ', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-pair-cli-'));
  const write = (name: string, value: unknown) => {
    const file = join(dir, name);
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const goals = write('goals.md', GOALS);
  const brief = write('brief.md', BRIEF);
  const runCli = (policy: ExecutionPolicy, extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cli,
        'lead-drive',
        '--state',
        join(dir, 'state'),
        '--policy',
        write('policy.json', policy),
        '--agent',
        'true',
        '--prompt-file',
        goals,
        ...extra,
      ],
      { encoding: 'utf8' },
    );
  const outside = runCli(policyOf(), ['--brief', brief]);
  assert.notEqual(outside.status, 0);
  assert.match(
    outside.stdout + outside.stderr,
    /--brief и --owner-answers действуют только в потоке pair/,
  );
  const answers = runCli(pairPolicy(), ['--owner-answers', brief]);
  assert.notEqual(answers.status, 0);
  assert.match(answers.stdout + answers.stderr, /--owner-answers требует --brief/);
});

test('pair: run исправлений регистрирует граф не сразу — драйвер ждёт регистрации без сессии ведущего', async () => {
  const policy = pairPolicy();
  const env = releaseReadyPair(policy);
  const calls: { file: string; at: number }[] = [];
  const register = fakeLaunch(env.dir, policy, calls);
  let launched = 0;
  const abort = new AbortController();
  const { promise, lines } = drivePair(env.dir, policy, {
    signal: abort.signal,
    pair: {
      brief: BRIEF,
      launch: (file) => {
        launched++;
        // Метка запуска — сразу, регистрация графа — позже (как у run --detach).
        const e = engineOf(policy, env.dir);
        try {
          e.clock.now = Date.now();
          e.engine.recordRunStart(process.pid, 60_000);
        } finally {
          e.store.close();
        }
        setTimeout(() => void register(file), 1500);
        return Promise.resolve({ pid: process.pid });
      },
    },
  });
  await waitFor(() => calls.length > 0, 15_000);
  await new Promise((r) => setTimeout(r, 500));
  abort.abort();
  const data = await promise;
  assert.deepEqual(data.sessions, [], 'ведущий не разбужен, пока граф регистрируется');
  assert.equal(launched, 1, 'исправление запущено один раз');
  assert.ok(lines.some((l) => /pair: раунд 1 — 1 блокирующих находок ушли/.test(l)));
});

test('pair: run исправлений вышел, не зарегистрировав граф — ведущий разбужен с причиной', async () => {
  const policy = pairPolicy();
  const env = releaseReadyPair(policy);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  let launched = 0;
  const { promise, agentDir } = drivePair(env.dir, policy, {
    pair: {
      brief: BRIEF,
      launch: () => {
        launched++;
        return Promise.resolve({ pid: dead });
      },
    },
  });
  const data = await promise;
  assert.equal(launched, 1);
  assert.ok(data.sessions.length >= 1, JSON.stringify(data));
  const rec = JSON.parse(readFileSync(join(agentDir, 'session-1.json'), 'utf8')) as {
    stdin: string;
  };
  assert.match(rec.stdin, /Поток pair: run исправлений раунда 1 .* вышел, не зарегистрировав граф/);
});

test('pair: --continue-round — после выхода owner ещё одно поручение исправлений, только для этого раунда', async () => {
  const policy = pairPolicy((p) => (p.release = { maxRounds: 1 }));
  const env = releaseReadyPair(policy);
  const calls: { file: string; at: number }[] = [];
  const pair = { brief: BRIEF, launch: fakeLaunch(env.dir, policy, calls) };
  const stop = await drivePair(env.dir, policy, { pair }).promise;
  assert.equal(stop.outcome, 'owner');
  assert.match(stop.message, /harness lead drive с флагом --continue-round/);
  // Перезапуск без решения владельца — снова выход owner.
  assert.equal((await drivePair(env.dir, policy, { pair }).promise).outcome, 'owner');
  assert.equal(calls.length, 0);
  const e = engineOf(policy, env.dir);
  try {
    const record = e.engine.read((v) => lastReleaseRecord(v, 'app'))!;
    assert.deepEqual(recordPairContinue(e.engine, record), { recorded: true });
    assert.deepEqual(recordPairContinue(e.engine, record), { recorded: false }, 'повтор');
    assert.deepEqual(
      [...pairContinuedRecords(e.engine.read((v) => v.local('lead', WORKSPACE_OWNER, 'log')))],
      [record.id],
    );
    // Решение не вытесняется из журнала ведущего (предел 200 записей).
    for (let i = 0; i < 230; i++) leadNote(e.engine, { text: `заметка ${i}` });
    assert.deepEqual(
      [...pairContinuedRecords(e.engine.read((v) => v.local('lead', WORKSPACE_OWNER, 'log')))],
      [record.id],
      'решение продолжить пережило 230 заметок',
    );
  } finally {
    e.store.close();
  }
  const abort = new AbortController();
  const run = drivePair(env.dir, policy, { signal: abort.signal, pair });
  await waitFor(() => calls.length > 0, 15_000);
  await new Promise((r) => setTimeout(r, 300));
  abort.abort();
  const data = await run.promise;
  assert.deepEqual(data.sessions, []);
  assert.equal(calls.length, 1, 'одно поручение исправлений');
});

test('pair: продолжение владельца снимает остановку только своего раунда; reopened — новая, withdrawn — закрытая', () => {
  const policy = pairPolicy();
  const head = sha('h');
  const id = (x: string) => digestOf('finding-' + x);
  // Раунд 1: A, B открыты, C закрыта; раунд 2: A закрыта, B снята, C переоткрыта, D новая.
  const r1 = round(1, head, [{ id: id('A') }, { id: id('B') }, { id: id('C'), status: 'closed' }]);
  const r2 = round(2, head, [
    { id: id('A'), status: 'closed', openedIn: 1, changedIn: 2 },
    { id: id('B'), status: 'withdrawn', openedIn: 1, changedIn: 2 },
    { id: id('C'), status: 'open', openedIn: 1, changedIn: 2 },
    { id: id('D') },
  ]);
  assert.deepEqual(roundBalance(r2, r1), { added: 2, closed: 2 });
  // Переоткрытая — новая: 3 новых против 2 закрытых — владельцу.
  const r2bad = round(2, head, [...r2.findings.map((f) => ({ ...f })), { id: id('E') }]);
  assert.deepEqual(roundBalance(r2bad, r1), { added: 3, closed: 2 });
  assert.equal(pairRoundDecision(viewOf([r1, r2bad]), policy, head).kind, 'owner');
  // Решение владельца для этого раунда — исправление; для другого — нет.
  assert.equal(pairRoundDecision(viewOf([r1, r2bad], [], [r2bad.id]), policy, head).kind, 'fix');
  assert.equal(pairRoundDecision(viewOf([r1, r2bad], [], [r1.id]), policy, head).kind, 'owner');
  // Предел: раунд 4 из 4 с решением владельца — исправление.
  const r4 = round(4, head, [{ openedIn: 1 }]);
  assert.equal(pairRoundDecision(viewOf([r4]), policy, head).kind, 'owner');
  assert.equal(pairRoundDecision(viewOf([r4], [], [r4.id]), policy, head).kind, 'fix');
});

test('pair: много длинных находок — правила поручения исправлений входят в цель всегда', () => {
  const policy = pairPolicy();
  const fix = pairFixGraph(
    policy,
    round(
      1,
      sha('h'),
      Array.from({ length: 150 }, () => ({ message: 'm'.repeat(2000) })),
    ),
  );
  const goal = fix.orders[0]!.goal;
  assert.ok(goal.length <= 12_000, String(goal.length));
  assert.ok(goal.includes(RELEASE_FIX_SETTING_TEXT), '«настройку — во все места»');
  assert.ok(goal.includes(PAIR_SAME_CLASS_TEXT), '«тот же класс — везде»');
  assert.match(goal, /150\. \[/, 'последняя находка — в списке');
});

test('pair: lead drive --continue-round вне pair — INVALID_INPUT; без раунда с находками — NOT_READY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-pair-cli-'));
  const write = (name: string, value: unknown) => {
    const file = join(dir, name);
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const goals = write('goals.md', GOALS);
  const runCli = (policy: ExecutionPolicy, state: string) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cli,
        'lead-drive',
        '--state',
        state,
        '--policy',
        write('policy.json', policy),
        '--agent',
        'true',
        '--prompt-file',
        goals,
        '--continue-round',
      ],
      { encoding: 'utf8' },
    );
  const outside = runCli(policyOf(), join(dir, 'state'));
  assert.notEqual(outside.status, 0);
  assert.match(outside.stdout + outside.stderr, /--continue-round действует только в потоке pair/);
  const policy = pairPolicy();
  const env = engineOf(policy);
  ready(env.engine, graphOf({ a: [] }));
  env.store.close();
  const none = runCli(policy, env.dir);
  assert.notEqual(none.status, 0);
  assert.match(none.stdout + none.stderr, /NOT_READY/);
  assert.match(none.stdout + none.stderr, /--continue-round: в нынешнем выпуске нет раунда/);
});

test('pair: doctor — одобренные работы другого потока в состоянии (PAIR_FLOW_SWITCH); без состояния — без заметки', async () => {
  const policy = pairPolicy();
  const env = engineOf(policy);
  ready(env.engine, graphOf({ a: [] }));
  env.store.close();
  const switchNote = (notes: string[] | undefined) =>
    (notes ?? []).find((n) => n.startsWith('PAIR_FLOW_SWITCH'));
  const report = await doctor(policy, {}, env.dir);
  assert.match(
    switchNote(report.notes) ?? '',
    /в состоянии 1 одобренных и не принятых работ, начатых не драйвером pair \(a\).*без gates и без ревью сдачи/,
    JSON.stringify(report.notes),
  );
  assert.equal(switchNote((await doctor(policy, {})).notes), undefined, 'без --state');
  const works = policyOf((p: Record<string, any>) => (p.harnessMode = 'thin'));
  assert.equal(switchNote((await doctor(works, {}, env.dir)).notes), undefined, 'поток works');
});

test('pair: --brief при уже законченном выпуске — строка журнала, а не молчание', async () => {
  const policy = pairPolicy();
  const env = releaseReadyPair(policy);
  const e = engineOf(policy, env.dir);
  try {
    e.engine.recordLead((log) => ({
      log: {
        ...log,
        release: { doneAt: '2026-01-01T00:10:00.000Z', summary: 'выпуск закрыт', works: 1 },
      },
      result: undefined,
    }));
  } finally {
    e.store.close();
  }
  const calls: { file: string; at: number }[] = [];
  const { promise, lines } = drivePair(env.dir, policy, {
    pair: { brief: BRIEF, launch: fakeLaunch(env.dir, policy, calls) },
  });
  const data = await promise;
  assert.equal(data.outcome, 'release-done');
  assert.equal(calls.length, 0);
  assert.ok(
    lines.some((l) => /pair: --brief не применён — выпуск в состоянии уже закончен/.test(l)),
    lines.join('\n'),
  );
});
