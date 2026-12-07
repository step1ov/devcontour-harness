/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access,
   @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call,
   @typescript-eslint/no-unsafe-return --
 * Тест правит JSON политики примера как есть и строит записи раундов
 * частично; форму проверяют схемы политики, цикла и представления.
 */
/**
 * 0.1.0-alpha.85, поток agent (`harness agent drive`): одна сессия агента
 * пишет весь выпуск в своей ветке, harness только ревьюирует. Агент —
 * fixture (tests/fixtures/agent-drive/fake-agent.mjs, протокол CLI claude
 * или codex), reviewer — fake-codex, ревью выпуска и полный прогон gates —
 * настоящие, на настоящем git-репозитории. Проверяется: один одобренный
 * раунд — выпуск готов сам (цель продвинута, дерево убрано); находки — та же
 * сессия продолжена; предел раундов и --continue-round; «новых больше, чем
 * закрытых»; вопрос владельцу и ответ; коммит остатка; отказы NOT_READY;
 * уборка стеков docker состояния (stack-teardown); review-release по постановке без работ.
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
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HarnessError,
  WORKSPACE_OWNER,
  digestOf,
  agentDriveDataSchema,
  agentLoopSchema,
  codeReviewRecordSchema,
  operatorViewSchema,
  sha256,
  statusDataSchema,
} from '../src/contracts/index.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease } from '../src/control/review-release.ts';
import {
  AGENT_DRIVE_EXIT_CODES,
  agentDrive,
  agentStackScope,
  harnessReviewPort,
  readInputFile,
  type AgentDriveInput,
} from '../src/control/agent-drive.ts';
import {
  AGENT_FRAME_RULES,
  acquireDriveLock,
  releaseDriveLock,
  agentRoundDecision,
  refusedRounds,
  agentTurnArgv,
  answerMessage,
  briefFrame,
  firstPrompt,
  fixMessage,
  frameText,
  loopFile,
  parseQuestion,
  readLoop,
} from '../src/control/agent.ts';
import { teardownStacks } from '../src/control/stack-teardown.ts';
import { GATE_ENVIRONMENT_TEXT, releaseReviewSubjects } from '../src/control/review-code.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
import { composeProjectName } from '../src/environment/attempt-ports.ts';
import { CONTROLLER_TEMP_MARKER, controllerTemp } from '../src/environment/controller-temp.ts';
import { harnessView } from '../src/control/operator-view.ts';
import { RELEASE_FRAME_FIX_TEXT } from '../src/thin/prompt.ts';
import { statusText } from '../src/control/status.ts';
import { gateDigest } from '../src/contracts/policy.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { finding, fixtureCalls, verdict } from './review-fixture.ts';

const fakeAgent = fileURLToPath(new URL('./fixtures/agent-drive/fake-agent.mjs', import.meta.url));

const BRIEF = `# Tea photos

Add photos to tea cards.

## Ограничения
- Do not change the billing section.

## Готово, когда
- pnpm test passes.
`;

interface Step {
  files?: Record<string, string>;
  commit?: boolean;
  message?: string;
  exit?: number;
  stderr?: string;
  lockIndex?: boolean;
}

function fixture(patch: (p: Record<string, any>) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-agent-drive-')));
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
  writeFileSync(join(app, 'README.md'), 'app\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const base = git('rev-parse', 'HEAD');
  const scenarioPath = join(root, 'review-scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  scenario({ reviewer: verdict(true) });
  const agentScenario = join(root, 'agent-scenario.json');
  const steps = (s: Step[]) => writeFileSync(agentScenario, JSON.stringify({ steps: s }));
  steps([{ files: { 'src/photos.js': 'export const photos = [];\n' } }]);
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath } };
    p.release = { review: 'required' };
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      junit('<testcase classname="app" name="ok"/>'),
    ];
    patch(p);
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
  const dockerCalls: string[][] = [];
  const docker: DockerRun = (args) => {
    dockerCalls.push(args);
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  const logs: string[] = [];
  /**
   * Сценарий reviewer на раунд: ставится перед ревью раунда, когда ID
   * открытых находок прежнего раунда уже известны (их вычисляет controller).
   */
  const rounds: { reviewer?: (round: number, open: string[]) => unknown } = {};
  const openIds = () => {
    const last = env.engine.read((v) =>
      v
        .locals('code-reviews', WORKSPACE_OWNER)
        .map((r) => r.value)
        .filter((r) => r.kind === 'release')
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.round - b.round))
        .at(-1),
    );
    return (last?.findings ?? [])
      .filter((x) => x.status === 'open' && x.severity === 'blocking' && !x.rule)
      .map((x) => x.id);
  };
  const onLog = (l: string) => {
    logs.push(l);
    const m = /^ревью выпуска раунда (\d+)/.exec(l);
    if (m && rounds.reviewer) scenario(rounds.reviewer(Number(m[1]), openIds()));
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
      env: { ...process.env, AGENT_SCENARIO: agentScenario, HARNESS_SECRET_HINT: 'x' },
      docker,
      onLog,
      ...extra,
    });
  const call = (n: number) =>
    JSON.parse(readFileSync(`${agentScenario}.call.${n}.json`, 'utf8')) as {
      argv: string[];
      resumed: string | null;
      session: string;
      prompt: string;
      cwd: string;
      harnessEnv: string[];
      compose: string | null;
    };
  const agentCalls = () =>
    existsSync(`${agentScenario}.count`)
      ? Number(readFileSync(`${agentScenario}.count`, 'utf8'))
      : 0;
  return {
    root,
    app,
    git,
    base,
    state,
    policy,
    policyPath,
    briefPath,
    targetRef,
    scenario,
    scenarioPath,
    steps,
    drive,
    call,
    agentCalls,
    dockerCalls,
    logs,
    rounds,
    onLog,
    engine: env.engine,
    ctx,
  };
}

/** Закрыть открытые находки прежнего раунда (их ID — из записи раунда). */
const closing = (open: string[], extra: { findings?: unknown[] } = {}) =>
  verdict(extra.findings?.length ? false : true, {
    previous: open.map((id) => ({ id, status: 'closed', basis: 'исправлено' })),
    ...extra,
  });

const loopOf = (f: ReturnType<typeof fixture>) => {
  const id = sha256(f.policy.repositories[0]!.id + '\0' + BRIEF).slice(0, 12);
  return readLoop(f.state, id)!;
};

test('alpha.85 Z: один одобренный раунд — выпуск готов сам: цель продвинута на HEAD ветки агента, дерево убрано, запись цикла и замеры', async () => {
  const f = fixture();
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[data.outcome], 0);
  assert.equal(agentDriveDataSchema.safeParse(data).success, true, 'данные по схеме');
  const loop = loopOf(f);
  assert.equal(agentLoopSchema.safeParse(loop).success, true);
  assert.equal(loop.phase, 'done');
  assert.equal(loop.branch, `harness/agent-${loop.id}`);
  const head = f.git('rev-parse', loop.branch);
  assert.equal(f.git('rev-parse', f.targetRef), head, 'цель продвинута на HEAD ветки агента');
  assert.notEqual(head, f.base);
  assert.equal(loop.done?.from, f.base);
  assert.equal(existsSync(loop.worktree), false, 'дерево агента убрано, ветка осталась');
  // Первый запрос: постановка, рамки, gates с командами, правило вопроса.
  const c0 = f.call(0);
  assert.match(c0.prompt, /# Tea photos/);
  for (const rule of AGENT_FRAME_RULES) assert.ok(c0.prompt.includes(rule), rule);
  assert.ok(c0.prompt.includes(RELEASE_FRAME_FIX_TEXT), 'правило рамок ревью выпуска');
  assert.ok(
    c0.prompt.includes(
      'Frame conditions found in the brief:\n- Do not change the billing section.\n- pnpm test passes.',
    ),
    'рамки из постановки (briefFrameConditions)',
  );
  assert.equal(
    c0.prompt.split('Do not change the billing section.').length - 1,
    2,
    'рамка — в постановке и один раз в разделе рамок',
  );
  assert.match(c0.prompt, /- unit \(test\): .*node/);
  assert.match(c0.prompt, /```harness-question/);
  assert.ok(c0.argv.includes('--session-id'), 'claude: новая сессия со своим ID');
  assert.deepEqual(c0.harnessEnv, [], 'агенту — без переменных HARNESS_*');
  assert.equal(c0.cwd, loop.worktree);
  // Раунд ревью: договор из файла постановки, sha256 в записи.
  assert.equal(loop.rounds.length, 1);
  assert.equal(loop.rounds[0]!.decision, 'done');
  const record = f.engine.read((v) =>
    v
      .locals('code-reviews', WORKSPACE_OWNER)
      .map((r) => r.value)
      .find((r) => r.id === loop.rounds[0]!.recordId),
  );
  assert.ok(record, 'запись раунда в состоянии');
  assert.equal(codeReviewRecordSchema.safeParse(record).success, true);
  assert.deepEqual(record.inputs, [
    { kind: 'brief', path: f.briefPath, sha256: sha256(BRIEF), bytes: Buffer.byteLength(BRIEF) },
  ]);
  assert.equal(record.head, head);
  assert.equal(record.base, f.base);
  // Замеры (Z8): ход агента, раунд, токены агента.
  assert.equal(data.timings.turns.length, 1);
  assert.equal(data.timings.rounds.length, 1);
  assert.equal(data.timings.tokens.agent.calls, 1);
  assert.equal(data.timings.tokens.agent.inputTokens, 1400);
  assert.equal(data.timings.tokens.agent.outputTokens, 200);
  assert.equal(data.timings.tokens.agent.usd, 0.05);
  // Повтор — тот же итог без вызовов.
  const again = await f.drive();
  assert.equal(again.outcome, 'release-done');
  assert.equal(f.agentCalls(), 1, 'агент не вызывался снова');
});

test('alpha.85 Z: находки раунда уходят той же сессии агента одним сообщением с рамками; следующий раунд одобряет', async () => {
  const f = fixture();
  f.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: [verdict(false, { findings: [finding('Фото без alt-текста')] }), verdict(true)],
        }
      : { reviewer: closing(open) };
  f.steps([
    { files: { 'src/photos.js': 'export const photos = [];\n' } },
    { files: { 'src/photos.js': 'export const photos = [{ alt: "tea" }];\n' } },
  ]);
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  assert.equal(f.agentCalls(), 2);
  const first = f.call(0);
  const second = f.call(1);
  assert.equal(second.resumed, first.session, 'та же сессия агента продолжена');
  assert.ok(second.argv.includes('--resume'));
  assert.match(second.prompt, /Release review round 1 .* found 1 blocking defect/);
  assert.match(second.prompt, /Фото без alt-текста/);
  assert.ok(second.prompt.includes(AGENT_FRAME_RULES[0]!), 'рамки повторены');
  assert.ok(second.prompt.includes(RELEASE_FRAME_FIX_TEXT), 'правило рамок ревью выпуска');
  assert.ok(
    second.prompt.includes(
      'Frame conditions found in the brief:\n- Do not change the billing section.\n- pnpm test passes.',
    ),
  );
  assert.equal(
    second.prompt.split('Do not change the billing section.').length - 1,
    1,
    'без повтора: выдержка разделов не дублирует названные рамки',
  );
  assert.ok(!second.prompt.includes('More from the frame sections'));
  assert.ok(
    !second.prompt.includes('# Tea photos\n\nAdd photos'),
    'постановка не повторяется целиком',
  );
  const loop = loopOf(f);
  assert.deepEqual(
    loop.rounds.map((r) => [r.round, r.decision, r.blocking]),
    [
      [1, 'fix', 1],
      [2, 'done', 0],
    ],
  );
  assert.deepEqual(
    loop.turns.map((t) => [t.kind, t.resumed]),
    [
      ['start', false],
      ['fix', true],
    ],
  );
  assert.ok(fixtureCalls(f.scenarioPath, 'codex', 'reviewer') >= 3);
});

test('alpha.85 Z: предел 3 раунда — выход owner (20); --continue-round — ещё один ход исправлений, раунд 4 одобряет', async () => {
  const f = fixture();
  const reject = verdict(false, { findings: [finding('Фото без alt-текста')] });
  f.scenario({ reviewer: reject });
  f.steps(
    [0, 1, 2, 3].map((i) => ({ files: { [`src/step${i}.js`]: `export const n = ${i};\n` } })),
  );
  const data = await f.drive();
  assert.equal(data.outcome, 'owner', data.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[data.outcome], 20);
  assert.match(data.message, /предел раундов ревью выпуска исчерпан: раунд 3 из 3/);
  assert.equal(data.loop.state, 'owner');
  assert.equal(data.loop.round, 3);
  assert.equal(data.loop.maxRounds, 3);
  assert.equal(data.findings?.length, 1, 'находки раунда в ответе');
  assert.equal(f.agentCalls(), 3);
  // Повтор без решения — снова владельцу, без вызовов.
  const again = await f.drive();
  assert.equal(again.outcome, 'owner');
  assert.equal(f.agentCalls(), 3);
  // Решение владельца: ещё один раунд.
  f.rounds.reviewer = (_round, open) => ({ reviewer: closing(open) });
  const cont = await f.drive({ continueRound: true });
  assert.equal(cont.outcome, 'release-done', cont.message);
  assert.equal(f.agentCalls(), 4);
  assert.match(f.call(3).prompt, /The owner decided to continue the release after review round 3/);
  const loop = loopOf(f);
  assert.equal(loop.continued.length, 1);
  assert.equal(loop.rounds.at(-1)!.round, 4);
  assert.equal(loop.waits.length, 1);
  assert.ok(loop.waits[0]!.to, 'ожидание владельца закрыто');
});

test('alpha.85 Z: раунд, принёсший больше новых блокирующих находок, чем закрыл, — владельцу', async () => {
  const f = fixture();
  f.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: [verdict(false, { findings: [finding('Фото без alt-текста')] }), verdict(true)],
        }
      : {
          reviewer: closing(open, {
            findings: [
              { ...finding('Загрузка без проверки типа'), path: 'src/upload.js' },
              { ...finding('Размер фото не ограничен'), path: 'src/size.js' },
            ],
          }),
        };
  f.steps([{ files: { 'src/photos.js': 'a\n' } }, { files: { 'src/photos.js': 'b\n' } }]);
  const data = await f.drive();
  assert.equal(data.outcome, 'owner', data.message);
  assert.match(data.message, /принёс больше новых блокирующих находок \(2\), чем закрыл \(1\)/);
  assert.equal(loopOf(f).stop?.kind, 'not-converging');
});

test('alpha.85 Z: вопрос агента — выход owner; без ответа повтор ждёт; --answer продолжает ту же сессию; второй вопрос — ответ правкой файла ответов', async () => {
  const f = fixture();
  const ask = (q: string) =>
    'I need a product decision.\n```harness-question\n' +
    JSON.stringify({
      question: q,
      options: [
        { id: 'a', label: 'Grid' },
        { id: 'b', label: 'Carousel' },
      ],
      recommended: 'a',
    }) +
    '\n```\n';
  f.steps([
    { message: ask('Grid or carousel?') },
    { files: { 'src/photos.js': 'grid\n' }, message: ask('Square crop?') },
    { files: { 'src/photos.js': 'grid square\n' } },
  ]);
  const answersPath = join(f.root, 'answers.md');
  writeFileSync(answersPath, '# Answers\n');
  const answers = () => readInputFile(answersPath, '--owner-answers');
  const q1 = await f.drive({ answers: answers() });
  assert.equal(q1.outcome, 'owner', q1.message);
  assert.equal(q1.question?.question, 'Grid or carousel?');
  assert.deepEqual(
    q1.question?.options?.map((o) => o.id),
    ['a', 'b'],
  );
  assert.equal(q1.question?.recommended, 'a');
  assert.equal(q1.loop.state, 'owner');
  assert.equal(q1.loop.question?.id, q1.question?.id);
  assert.match(q1.message, /--answer/);
  // Вид для status и панели: ждёт владельца с вопросом.
  const view = harnessView({ stateDir: f.state, policyPath: f.policyPath });
  assert.equal(operatorViewSchema.safeParse(view).success, true, 'представление по схеме');
  assert.equal((view as any).agent?.state, 'owner');
  assert.equal((view as any).agent?.question?.text, 'Grid or carousel?');
  // Без ответа — снова ждёт.
  const wait = await f.drive({ answers: answers() });
  assert.equal(wait.outcome, 'owner');
  assert.equal(f.agentCalls(), 1);
  // Ответ флагом — та же сессия, с ответом.
  const q2 = await f.drive({ answers: answers(), answer: 'Grid, please' });
  assert.equal(q2.outcome, 'owner', q2.message);
  assert.equal(q2.question?.question, 'Square crop?');
  assert.equal(f.call(1).resumed, f.call(0).session);
  assert.match(f.call(1).prompt, /Question: Grid or carousel\?\nAnswer: Grid, please/);
  // Ответ правкой файла ответов.
  writeFileSync(answersPath, '# Answers\nSquare crop: yes.\n');
  const done = await f.drive({ answers: answers() });
  assert.equal(done.outcome, 'release-done', done.message);
  assert.equal(f.call(2).resumed, f.call(0).session);
  assert.match(f.call(2).prompt, /Square crop: yes\./);
  const loop = loopOf(f);
  assert.deepEqual(
    loop.questions.map((q) => q.answer?.via),
    ['answer-flag', 'owner-answers-file'],
  );
  assert.equal(loop.waits.length, 2);
  assert.ok(loop.waits.every((w) => w.to));
});

test('alpha.85 Z: незакоммиченные правки агента harness коммитит до ревью; ход без коммитов — no-progress', async () => {
  const f = fixture();
  f.steps([{ files: { 'src/photos.js': 'dirty\n' }, commit: false }]);
  const done = await f.drive();
  assert.equal(done.outcome, 'release-done', done.message);
  const loop = loopOf(f);
  assert.ok(loop.turns[0]!.autoCommit, 'коммит harness записан');
  assert.equal(
    f.git('log', '-1', '--format=%s', loop.branch),
    "harness: commit the agent's uncommitted changes (turn 1)",
  );

  const g = fixture();
  g.steps([{ message: 'nothing to do' }]);
  const idle = await g.drive();
  assert.equal(idle.outcome, 'no-progress', idle.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[idle.outcome], 21);
  assert.match(idle.message, /без коммитов/);
});

test('alpha.85 Z: агент упал — agent-error (23), повтор повторяет ход; утраченная сессия — новая со сводкой', async () => {
  const f = fixture();
  f.steps([{ exit: 3, stderr: 'usage limit reached' }]);
  const failed = await f.drive();
  assert.equal(failed.outcome, 'agent-error', failed.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[failed.outcome], 23);
  assert.match(failed.message, /агент вышел с кодом 3/);
  assert.match(failed.message, /usage limit reached/);
  f.steps([{ exit: 3 }, { files: { 'src/photos.js': 'ok\n' } }]);
  const ok = await f.drive();
  assert.equal(ok.outcome, 'release-done', ok.message);

  // Сессия утрачена (CLI её не знает): одна новая сессия со сводкой.
  const h = fixture();
  h.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: [verdict(false, { findings: [finding('Фото без alt-текста')] }), verdict(true)],
        }
      : { reviewer: closing(open) };
  h.steps([{ files: { 'a.js': '1\n' } }, { files: { 'a.js': '2\n' } }]);
  // Сессии fixture стираются после первого хода: продолжение не найдёт её.
  const first = await h.drive({
    onLog: (l) => {
      h.onLog(l);
      if (/^ход 2 /.test(l)) {
        const sessions = `${join(h.root, 'agent-scenario.json')}.sessions`;
        // Граница удаления: только каталог сессий fixture во временном корне теста.
        assert.ok(sessions.startsWith(h.root + '/') && sessions.endsWith('.sessions'));
        rmSync(sessions, { recursive: true, force: true });
        mkdirSync(sessions);
      }
    },
  });
  assert.equal(first.outcome, 'release-done', first.message);
  const loop = loopOf(h);
  assert.deepEqual(
    loop.turns.map((t) => t.kind),
    ['start', 'fix', 'restart'],
  );
  assert.equal(h.call(1).resumed, null, 'новая сессия');
  assert.match(h.call(1).prompt, /An earlier session of this release was lost/);
  assert.match(h.call(1).prompt, /Фото без alt-текста/, 'находки — в новой сессии');
});

test('alpha.85 Z: NOT_READY — doctor, несколько репозиториев, нет test gate, нет состояния; --continue-round без цикла', async () => {
  const notReady = async (p: Promise<unknown>, re: RegExp) =>
    assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof HarnessError, String(e));
      assert.equal(e.code, 'NOT_READY');
      assert.match(e.message, re);
      return true;
    });
  const f = fixture();
  await notReady(
    f.drive({ doctor: () => Promise.resolve({ ok: false, detail: 'gate unit: missing tool' }) }),
    /doctor не прошёл.*gate unit: missing tool/,
  );
  assert.equal(f.agentCalls(), 0);
  const two = fixture((p) => {
    p.repositories.push({ ...p.repositories[0], id: 'web' });
  });
  await notReady(two.drive(), /репозиториев 2/);
  const noTest = fixture((p) => {
    p.repositories[0].gates = [{ id: 'lint', kind: 'check', command: ['true'] }];
  });
  await notReady(noTest.drive(), /нет test gate/);
  const g = fixture();
  await notReady(
    g.drive({ stateDir: join(g.root, 'nowhere') }),
    /не настроен \(нет state\.sqlite\)/,
  );
  await notReady(g.drive({ continueRound: true }), /цикла этой постановки ещё нет/);
});

test('alpha.85 Z: уборка стеков — модуль stack-teardown с областью состояния: дерево агента в ней, чужие и дерево идущего соседнего цикла не трогаются', async () => {
  const f = fixture();
  const tree = join(f.state, 'agent', 'abcdefabcdef', 'worktree');
  mkdirSync(join(tree, 'deploy'), { recursive: true });
  // Соседний цикл с идущим драйвером (метка с живым pid): его дерево не трогается.
  const busyTree = join(f.state, 'agent', '0123456789ab', 'worktree');
  mkdirSync(busyTree, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    join(f.state, 'agent', '0123456789ab', 'loop.json'),
    JSON.stringify({
      version: 1,
      id: '0123456789ab',
      repositoryId: 'app',
      runtime: 'claude',
      brief: { path: f.briefPath, sha256: sha256('x'), bytes: 1 },
      base: f.base,
      baseRef: 'main',
      branch: 'harness/agent-0123456789ab',
      worktree: busyTree,
      phase: 'agent',
      turns: [],
      rounds: [],
      questions: [],
      continued: [],
      waits: [],
      createdAt: at,
      updatedAt: at,
    }),
  );
  writeFileSync(join(f.state, 'agent', '0123456789ab', 'drive.pid'), `${process.pid}\n`);
  const outside = join(f.root, 'elsewhere');
  mkdirSync(outside);
  const containers = [
    ['aaaaaa1', 'mine', tree],
    ['aaaaaa2', 'mine-deploy', join(tree, 'deploy')],
    ['aaaaaa3', 'busy', busyTree],
    ['aaaaaa4', 'foreign', f.app],
    ['aaaaaa5', 'elsewhere', outside],
    ['aaaaaa6', 'relative', 'deploy'],
  ];
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const stdout = args[0] === 'ps' ? containers.map((c) => c.join('\t')).join('\n') + '\n' : '';
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  const scope = agentStackScope(f.state, 'abcdefabcdef');
  assert.ok(
    scope.roots.some((r) => tree.startsWith(r + '/')),
    'дерево агента — внутри корня области (каталог состояния)',
  );
  assert.ok(scope.keepDirs?.includes(busyTree), 'дерево идущего соседнего цикла — в keep');
  const report = await teardownStacks(scope, { docker });
  assert.deepEqual(report.removed.map((p) => p.project).sort(), ['mine', 'mine-deploy']);
  const removed = calls.filter((c) => c[0] === 'rm').flatMap((c) => c.slice(3));
  assert.deepEqual(removed.sort(), ['aaaaaa1', 'aaaaaa2'], 'чужие контейнеры не тронуты');
  // Драйвер снимает при выходе через тот же модуль: ps вызван, запись цикла — с итогом.
  await f.drive();
  assert.ok(
    f.dockerCalls.some((c) => c[0] === 'ps'),
    'уборка при выходе драйвера',
  );
  assert.deepEqual(loopOf(f).teardown?.projects, []);
  // Без явного docker и при HARNESS_STACK_TEARDOWN=off (тесты) — выключена и названа.
  const g = fixture();
  await g.drive({ docker: undefined });
  assert.equal(g.dockerCalls.length, 0);
  assert.match(loopOf(g).teardown?.note ?? '', /HARNESS_STACK_TEARDOWN=off/);
});

test('alpha.85 Z6: review-release по постановке и ответам без работ — договор из файлов, sha256 в записи; без --base — отказ', async () => {
  const f = fixture();
  const head = (() => {
    writeFileSync(join(f.app, 'photos.js'), 'x\n');
    f.git('add', '-A');
    f.git('commit', '-qm', 'photos');
    return f.git('rev-parse', 'HEAD');
  })();
  const answers = { path: join(f.root, 'answers.md'), text: 'Grid layout.\n' };
  f.scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
  const record = await reviewRelease(f.ctx, {
    base: f.base,
    head,
    inputs: { brief: { path: f.briefPath, text: BRIEF }, answers },
  });
  assert.equal(record.kind, 'release');
  assert.equal(record.approved, true, record.summary);
  assert.deepEqual(
    record.inputs?.map((i) => [i.kind, i.sha256]),
    [
      ['brief', sha256(BRIEF)],
      ['owner-answers', sha256(answers.text)],
    ],
  );
  const prompt = readFileSync(`${f.scenarioPath}.reviewer.0.prompt`, 'utf8');
  assert.match(prompt, /single-brief release written by one agent session/);
  assert.match(prompt, /# Tea photos/);
  assert.match(prompt, /Grid layout\./);
  assert.ok(record.gatesRun, 'полный прогон gates — в раунде');
  await assert.rejects(
    reviewRelease(f.ctx, { head, inputs: { brief: { path: f.briefPath, text: BRIEF } } }),
    (e: unknown) =>
      e instanceof HarnessError && e.code === 'INVALID_INPUT' && /--base/.test(e.message),
  );
  // Свой ключ предмета — свои раунды от той же базы.
  const other = await reviewRelease(f.ctx, {
    base: f.base,
    head,
    inputs: { brief: { path: f.briefPath, text: BRIEF } },
    subject: 'loop-b',
  });
  assert.notEqual(other.subject, record.subject);
  assert.equal(other.round, 1);
});

test('alpha.85 Z7: status называет цикл agent строкой и полем по схеме', async () => {
  const f = fixture();
  f.steps([
    {
      message: '```harness-question\n{"question": "Grid?"}\n```',
    },
  ]);
  await f.drive();
  const { latestLoopView } = await import('../src/control/agent.ts');
  const view = latestLoopView(f.state, f.policy)!;
  assert.equal(view.state, 'owner');
  assert.equal(view.running, false);
  assert.match(view.line, /Ждёт владельца: вопрос агента AQ-/);
  const status = statusDataSchema.shape.agent.parse(view);
  const text = statusText({
    stateVersion: 1,
    control: { paused: false },
    graphs: [],
    works: [],
    agent: status,
  } as any);
  assert.match(text, /Цикл agent [a-f0-9]{12} \(harness\/agent-/);
  assert.ok(existsSync(loopFile(f.state, view.id)));
});

test('alpha.85 Z: разбор вопроса, команда продолжения, рамки постановки, решение раунда', () => {
  assert.deepEqual(parseQuestion('no block'), undefined);
  assert.deepEqual(
    parseQuestion(
      'x\n```harness-question\n{"question":"Q?","options":[{"id":"a","label":"A"},{"bad":1}],"recommended":"a"}\n```',
    ),
    {
      question: 'Q?',
      options: [{ id: 'a', label: 'A' }],
      recommended: 'a',
    },
  );
  assert.deepEqual(parseQuestion('```harness-question\nPlain text question?\n```'), {
    question: 'Plain text question?',
  });
  assert.equal(parseQuestion('```harness-question\n\n```'), undefined);
  // Последний блок — вопрос.
  assert.equal(
    parseQuestion(
      '```harness-question\n{"question":"one"}\n```\n```harness-question\n{"question":"two"}\n```',
    )?.question,
    'two',
  );
  // codex: exec resume <id>, --sandbox — настройкой.
  assert.deepEqual(
    agentTurnArgv('codex', ['codex', 'exec', '--json', '--sandbox', 'danger-full-access', '-'], {
      resume: 'T1',
    }),
    ['codex', 'exec', 'resume', 'T1', '--json', '-c', 'sandbox_mode="danger-full-access"', '-'],
  );
  assert.deepEqual(agentTurnArgv('codex', ['codex', 'exec', '-'], {}), ['codex', 'exec', '-']);
  assert.deepEqual(agentTurnArgv('claude', ['claude', '--print'], { fresh: 'S' }), [
    'claude',
    '--print',
    '--session-id',
    'S',
  ]);
  assert.deepEqual(agentTurnArgv('claude', ['claude'], { resume: 'S' }), [
    'claude',
    '--resume',
    'S',
  ]);
  // Рамки: разделы ограничений и «Готово, когда», без остального.
  const frame = briefFrame(BRIEF);
  assert.match(frame, /## Ограничения/);
  assert.match(frame, /## Готово, когда/);
  assert.ok(!frame.includes('Add photos'));
  assert.equal(briefFrame('# Title\n\nJust text.'), '');
  // Решение раунда.
  const rec = (round: number, approved: boolean, open: number) =>
    ({
      round,
      approved,
      head: 'a'.repeat(40),
      subject: 's'.repeat(64),
      summary: 'x',
      findings: Array.from({ length: open }, (_, i) => ({
        id: `f${round}-${i}`,
        severity: 'blocking',
        status: 'open',
        message: 'm',
        openedIn: round,
        changedIn: round,
      })),
    }) as any;
  assert.deepEqual(agentRoundDecision(rec(1, true, 0), undefined, 3, false), { kind: 'done' });
  assert.equal(agentRoundDecision(rec(1, false, 1), undefined, 3, false).kind, 'fix');
  assert.equal(agentRoundDecision(rec(3, false, 1), rec(2, false, 1), 3, false).kind, 'owner');
  assert.deepEqual(agentRoundDecision(rec(3, false, 1), rec(2, false, 1), 3, true), {
    kind: 'fix',
    continued: true,
  });
  assert.equal(
    (agentRoundDecision(rec(2, false, 2), rec(1, false, 1), 3, false) as any).stop,
    'not-converging',
  );
});

test('alpha.85 review B-S4: все провалы gates — окружение или инструмент — отказ refused (выход 21), не исправления агенту; провал кода рядом — исправления', () => {
  const subject = sha256('subject');
  const gate = (id: string, environment: boolean) => ({
    id: digestOf({ subject, controller: 'gate', gate: id }),
    severity: 'blocking' as const,
    rule: `controller-gate:${id}`,
    path: `gate:${id}`,
    message: environment
      ? `Gate ${id} failed. ${GATE_ENVIRONMENT_TEXT} (sandbox), not a code defect.`
      : `Gate ${id} failed: assertion.`,
    status: 'open' as const,
    openedIn: 1,
    changedIn: 1,
  });
  const record = (findings: unknown[]) =>
    ({ round: 1, approved: false, subject, findings, summary: 's', head: 'a'.repeat(40) }) as any;
  const env = agentRoundDecision(record([gate('unit', true)]), undefined, 3, false);
  assert.equal(env.kind, 'refused');
  assert.match((env as any).reason, /^NOT_READY: .*только по окружению или инструменту/);
  assert.equal(
    agentRoundDecision(record([gate('unit', true), gate('lint', false)]), undefined, 3, false).kind,
    'fix',
  );
  assert.equal(
    agentRoundDecision(record([gate('unit', true)]), undefined, 3, true).kind,
    'refused',
    'и после продолжения владельца',
  );
});

test('ревью R2-N7: раунд, отказанный только по окружению, предел release.maxRounds не тратит, и отказ говорит об этом', () => {
  const subject = sha256('subject');
  const env = {
    id: digestOf({ subject, controller: 'gate', gate: 'unit' }),
    severity: 'blocking' as const,
    rule: 'controller-gate:unit',
    path: 'gate:unit',
    message: `Gate unit failed. ${GATE_ENVIRONMENT_TEXT} (sandbox), not a code defect.`,
    status: 'open' as const,
    openedIn: 1,
    changedIn: 1,
  };
  const refused = agentRoundDecision(
    {
      round: 1,
      approved: false,
      subject,
      findings: [env],
      summary: 's',
      head: 'a'.repeat(40),
    } as never,
    undefined,
    3,
    false,
  );
  assert.equal(refused.kind, 'refused');
  assert.match(
    refused.kind === 'refused' ? refused.reason : '',
    /этот раунд в предел release\.maxRounds не входит/,
  );
  const rounds = [
    { recordId: 'r1', decision: 'refused' },
    { recordId: 'r2', decision: 'refused' },
    { recordId: 'r3', decision: 'fix' },
  ] as never;
  assert.equal(refusedRounds({ rounds }), 2);
  assert.equal(refusedRounds({ rounds }, 'r2'), 1, 'нынешний раунд не считается');
  // Раунд 3 при пределе 3 и двух отказах по окружению — ещё не предел: исправления.
  const code = {
    ...env,
    rule: 'controller-gate:lint',
    path: 'gate:lint',
    message: 'Gate lint failed.',
  };
  const third = {
    round: 3,
    approved: false,
    subject,
    findings: [code],
    summary: 's',
    head: 'b'.repeat(40),
  } as never;
  assert.equal(agentRoundDecision(third, undefined, 3, false).kind, 'owner');
  assert.equal(
    agentRoundDecision(third, undefined, 3 + refusedRounds({ rounds }, 'r3'), false).kind,
    'fix',
  );
});

test('alpha.85 Z: дерево агента — под каталогом состояния; ветка от --base', async () => {
  const f = fixture();
  writeFileSync(join(f.app, 'extra.txt'), 'x\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'extra');
  const main = f.git('rev-parse', 'HEAD');
  f.steps([{ message: '```harness-question\n{"question":"Q?"}\n```' }]);
  const r = await f.drive({ base: 'main' });
  assert.equal(r.outcome, 'owner');
  const loop = loopOf(f);
  assert.equal(loop.base, main);
  assert.equal(loop.baseRef, 'main');
  assert.ok(loop.worktree.startsWith(join(f.state, 'agent')));
  assert.ok(existsSync(join(loop.worktree, 'extra.txt')));
  assert.equal(dirname(loopFile(f.state, loop.id)), dirname(loop.worktree));
});

test('alpha.85 I2: рамки в первом запросе и каждом сообщении — RELEASE_FRAME_FIX_TEXT и строки briefFrameConditions; выдержка разделов — только то, чего в них нет', () => {
  const brief = [
    '# Tea photos',
    '',
    'Add photos. The tea list keeps working as before.',
    '',
    '## Не трогать',
    '- billing/',
    '',
    '## Acceptance',
    '- A photo shows on the tea page',
    '',
    '## Готово, когда',
    '- pnpm test passes',
  ].join('\n');
  const repo = {
    id: 'app',
    gates: [{ id: 'unit', kind: 'test', command: ['pnpm', 'test'] }],
  } as never;
  const first = firstPrompt({
    brief,
    briefPath: '/b.md',
    repo,
    branch: 'harness/agent-x',
    base: 'a'.repeat(40),
    maxRounds: 3,
  });
  const record = {
    round: 1,
    approved: false,
    head: 'b'.repeat(40),
    summary: 's',
    findings: [
      { id: 'f'.repeat(64), severity: 'blocking', status: 'open', message: 'Broken upload' },
    ],
  } as never;
  const fix = fixMessage(record, brief);
  const answer = answerMessage('Grid?', 'Grid', brief);
  const conditions =
    'Frame conditions found in the brief:\n- Add photos. The tea list keeps working as before.\n- billing/\n- pnpm test passes';
  for (const [name, text] of [
    ['first', first],
    ['fix', fix],
    ['answer', answer],
  ] as const) {
    assert.ok(text.includes(RELEASE_FRAME_FIX_TEXT), name);
    assert.ok(text.includes(conditions), `${name}: ${text}`);
    for (const rule of AGENT_FRAME_RULES) assert.ok(text.includes(rule), name);
  }
  // Первый запрос несёт постановку целиком — выдержки разделов нет.
  assert.ok(!first.includes('More from the frame sections'));
  // В сообщениях — только раздел, которого нет среди рамок (Acceptance), без повторов.
  for (const text of [fix, answer]) {
    assert.ok(
      text.includes(
        'More from the frame sections of the brief:\n## Acceptance\n- A photo shows on the tea page',
      ),
      text,
    );
    assert.equal(text.split('- billing/').length - 1, 1);
    assert.equal(text.split('pnpm test passes').length - 1, 1);
  }
  // Постановка без рамок — только общие правила.
  const bare = frameText('# Title\n\nJust text.', { excerpt: true });
  assert.ok(bare.includes(RELEASE_FRAME_FIX_TEXT));
  assert.ok(!bare.includes('found in the brief'));
  assert.ok(!bare.includes('More from'));
});

test('alpha.85 I4: каскад not-run — раунд считает одну находку корня (удержанный gate не находка); исправление корня — следующий раунд одобряет', async () => {
  const f = fixture((p) => {
    p.repositories[0].gates.unshift({
      id: 'build',
      kind: 'check',
      command: [
        process.execPath,
        '-e',
        "process.exit(require('fs').existsSync('BUILD_OK') ? 0 : 1)",
      ],
    });
    p.repositories[0].gates[1].dependsOn = ['build'];
  });
  f.rounds.reviewer = () => ({ reviewer: verdict(true) });
  f.steps([
    { files: { 'src/photos.js': 'export const photos = [];\n' } },
    { files: { BUILD_OK: '1\n' } },
  ]);
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  const loop = loopOf(f);
  assert.deepEqual(
    loop.rounds.map((r) => [r.round, r.decision, r.blocking, r.added, r.closed]),
    [
      [1, 'fix', 1, 1, 0],
      [2, 'done', 0, 0, 1],
    ],
    'удержанный unit не считается своей находкой',
  );
  const first = f.engine.read((v) =>
    v
      .locals('code-reviews', WORKSPACE_OWNER)
      .map((r) => r.value)
      .find((r) => r.id === loop.rounds[0]!.recordId),
  )!;
  assert.deepEqual(
    first.findings.filter((x) => x.severity === 'blocking').map((x) => x.rule),
    ['controller-gate:build'],
  );
  const fix = f.call(1).prompt;
  assert.match(fix, /found 1 blocking defect in your branch/);
  assert.match(fix, /controller-gate:build/);
  assert.ok(!/controller-gate:unit/.test(fix), 'удержанного gate в сообщении нет');
});

test('alpha.85 I4: раунд одобрен после понижения (страховка R1): блокирующая находка о нетронутом файле — заметка, выпуск готов без исправлений', async () => {
  const f = fixture();
  f.scenario({
    reviewer: verdict(false, {
      findings: [{ ...finding('The intro text has a typo'), path: 'README.md' }],
    }),
  });
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  assert.equal(f.agentCalls(), 1, 'исправлений не было');
  const loop = loopOf(f);
  assert.deepEqual(
    loop.rounds.map((r) => [r.decision, r.blocking, r.notes]),
    [['done', 0, 1]],
  );
  const record = f.engine.read((v) =>
    v
      .locals('code-reviews', WORKSPACE_OWNER)
      .map((r) => r.value)
      .find((r) => r.id === loop.rounds[0]!.recordId),
  )!;
  assert.equal(record.approved, true, record.summary);
  assert.match(record.findings[0]!.message, /^existing, outside the release: /);
  assert.equal(record.findings[0]!.severity, 'note');
});

test('alpha.85 I5: полный цикл с агентом по протоколу codex — exec, затем exec resume <thread> с находками, раунд 2 одобряет', async () => {
  const f = fixture((p) => {
    p.roles.developer.writer = { runtime: 'codex' };
    p.review.code.reviewer = { runtime: 'claude' };
  });
  f.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: [verdict(false, { findings: [finding('Фото без alt-текста')] }), verdict(true)],
        }
      : { reviewer: closing(open) };
  f.steps([
    { files: { 'src/photos.js': 'export const photos = [];\n' } },
    { files: { 'src/photos.js': 'export const photos = [{ alt: "tea" }];\n' } },
  ]);
  const data = await f.drive({
    agent: [process.execPath, fakeAgent, 'exec', '--json', '--sandbox', 'danger-full-access', '-'],
  });
  assert.equal(data.outcome, 'release-done', data.message);
  assert.equal(f.agentCalls(), 2);
  const first = f.call(0);
  const second = f.call(1);
  assert.deepEqual(first.argv, ['exec', '--json', '--sandbox', 'danger-full-access', '-']);
  assert.match(first.session, /^thread-/);
  assert.equal(second.resumed, first.session, 'продолжение той же нити codex');
  assert.deepEqual(second.argv, [
    'exec',
    'resume',
    first.session,
    '--json',
    '-c',
    'sandbox_mode="danger-full-access"',
    '-',
  ]);
  assert.match(second.prompt, /Release review round 1 .* found 1 blocking defect/);
  assert.match(second.prompt, /Фото без alt-текста/);
  const loop = loopOf(f);
  assert.equal(loop.runtime, 'codex');
  assert.equal(loop.session, first.session);
  assert.deepEqual(
    loop.turns.map((t) => [t.kind, t.resumed, t.sessionId]),
    [
      ['start', false, first.session],
      ['fix', true, first.session],
    ],
  );
  assert.deepEqual(
    loop.rounds.map((r) => r.decision),
    ['fix', 'done'],
  );
  // Расход codex: токены без цены (codex её не сообщает).
  assert.equal(data.timings.tokens.agent.calls, 2);
  assert.equal(data.timings.tokens.agent.outputTokens, 400);
  assert.equal(data.timings.tokens.agent.usd, null);
  assert.equal(f.git('rev-parse', f.targetRef), f.git('rev-parse', loop.branch));
});

/** Сдвинуть цель вбок (коммит от базы, не от ветки агента) при начале ревью раунда 1. */
const sideways = (f: ReturnType<typeof fixture>) => (l: string) => {
  f.onLog(l);
  if (!/^ревью выпуска раунда 1 /.test(l)) return;
  f.git('checkout', '-q', '-b', 'side');
  writeFileSync(join(f.app, 'side.txt'), 'side\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'side');
  f.git('update-ref', f.targetRef, f.git('rev-parse', 'HEAD'));
  f.git('checkout', '-q', 'main');
};

test('alpha.85 review A-S1, S3, S4: цель ушла вбок — owner; повтор на том же HEAD повторяет только итог; цель открыта в дереве — owner; CAS цели сорван — owner', async () => {
  const f = fixture();
  const branch = f.targetRef.replace(/^refs\/heads\//, '');
  // Цель сдвигается вбок во время ревью (коммит не от ветки агента).
  const moved = await f.drive({ onLog: sideways(f) });
  assert.equal(moved.outcome, 'owner', moved.message);
  assert.match(moved.message, /ушла вбок/);
  assert.equal(loopOf(f).stop?.kind, 'target-moved');
  assert.equal(loopOf(f).rounds.length, 1);
  // Владелец вернул цель на базу: повтор — только итог, без нового раунда и записи раунда.
  f.git('update-ref', f.targetRef, f.base);
  const reviewCalls = fixtureCalls(f.scenarioPath, 'codex', 'reviewer');
  const done = await f.drive();
  assert.equal(done.outcome, 'release-done', done.message);
  const loop = loopOf(f);
  assert.equal(loop.rounds.length, 1, 'одобренный раунд не записан дважды');
  assert.equal(
    fixtureCalls(f.scenarioPath, 'codex', 'reviewer'),
    reviewCalls,
    'reviewer не вызывался',
  );
  assert.equal(f.git('rev-parse', f.targetRef), f.git('rev-parse', loop.branch));
  assert.equal(f.agentCalls(), 1);

  // Цель открыта в рабочем дереве владельца: fast-forward не делается.
  const g = fixture();
  const co = join(g.root, 'checkout');
  g.git('worktree', 'add', '-q', co, branch);
  const open = await g.drive();
  assert.equal(open.outcome, 'owner', open.message);
  assert.match(open.message, /открыта в рабочем дереве/);
  assert.equal(g.git('rev-parse', g.targetRef), g.base, 'цель не тронута');
  g.git('worktree', 'remove', '--force', co);
  const after = await g.drive();
  assert.equal(after.outcome, 'release-done', after.message);
  assert.equal(loopOf(g).rounds.length, 1);

  // Цель сдвинули между чтением и записью: CAS сорван — owner, цель не перезаписана.
  const h = fixture();
  let other = '';
  const cas = await h.drive({
    onLog: (l) => {
      h.onLog(l);
      if (/^продвигаю /.test(l)) {
        h.git('checkout', '-q', '-b', 'race');
        writeFileSync(join(h.app, 'race.txt'), 'race\n');
        h.git('add', '-A');
        h.git('commit', '-qm', 'race');
        other = h.git('rev-parse', 'HEAD');
        h.git('checkout', '-q', 'main');
        h.git('update-ref', h.targetRef, other);
      }
    },
  });
  assert.equal(cas.outcome, 'owner', cas.message);
  assert.match(cas.message, /сдвинули во время итога/);
  assert.equal(h.git('rev-parse', h.targetRef), other, 'чужое значение цели не перезаписано');
  assert.equal(loopOf(h).phase, 'owner');
  assert.ok(existsSync(loopOf(h).worktree), 'дерево агента не убрано до итога');
});

test('ревью R2-N2: владелец сам свёл выпуск в цель и пошёл дальше (HEAD ветки — предок цели) — повтор записывает выпуск готовым, цель не трогает', async () => {
  const f = fixture();
  const moved = await f.drive({ onLog: sideways(f) });
  assert.equal(moved.outcome, 'owner', moved.message);
  assert.equal(loopOf(f).stop?.kind, 'target-moved');
  const branch = loopOf(f).branch;
  const head = f.git('rev-parse', branch);
  // Владелец сливает ветку агента в сдвинутую цель и добавляет свой коммит.
  f.git('checkout', '-q', '-b', 'owner-merge', f.git('rev-parse', f.targetRef));
  f.git('merge', '-q', '--no-edit', branch);
  writeFileSync(join(f.app, 'owner.txt'), 'owner\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'owner after release');
  const target = f.git('rev-parse', 'HEAD');
  f.git('checkout', '-q', 'main');
  f.git('update-ref', f.targetRef, target);
  const done = await f.drive();
  assert.equal(done.outcome, 'release-done', done.message);
  assert.match(done.message, /уже содержит HEAD/);
  assert.equal(f.git('rev-parse', f.targetRef), target, 'цель не тронута');
  const loop = loopOf(f);
  assert.equal(loop.phase, 'done');
  assert.equal(loop.done?.head, head);
  assert.equal(loop.rounds.length, 1);
});

test('alpha.85 review A-S1: на пределе раундов новое ревью — owner round-cap (20), --continue-round даёт ещё один раунд ревью без хода агента', async () => {
  const f = fixture((p) => {
    p.release.maxRounds = 1;
  });
  const moved = await f.drive({ onLog: sideways(f) });
  assert.equal(moved.outcome, 'owner', moved.message);
  const side = f.git('rev-parse', f.targetRef);
  // Владелец свёл ветку с целью: новый HEAD, а раунд 1 из 1 уже был.
  const loop = loopOf(f);
  execFileSync('git', ['merge', '-q', '--no-edit', side], {
    cwd: loop.worktree,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  const capped = await f.drive();
  assert.equal(capped.outcome, 'owner', capped.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[capped.outcome], 20);
  assert.match(capped.message, /предел раундов ревью выпуска исчерпан/);
  assert.equal(loopOf(f).stop?.kind, 'round-cap');
  const again = await f.drive();
  assert.equal(again.outcome, 'owner', 'повтор без решения — снова владельцу');
  const cont = await f.drive({ continueRound: true });
  assert.equal(cont.outcome, 'release-done', cont.message);
  assert.equal(f.agentCalls(), 1, 'ход агента не понадобился');
  assert.deepEqual(
    loopOf(f).rounds.map((r) => r.round),
    [1, 2],
  );
  assert.equal(f.git('rev-parse', f.targetRef), f.git('rev-parse', loopOf(f).branch));
});

test('alpha.85 review A-S7: метка драйвера — живой держатель отказывает, метку мёртвого процесса драйвер забирает, чужую метку не снимает', async () => {
  const f = fixture();
  const id = sha256(f.policy.repositories[0]!.id + '\0' + BRIEF).slice(0, 12);
  const lock = join(f.state, 'agent', id, 'drive.pid');
  mkdirSync(dirname(lock), { recursive: true });
  // Живой держатель (родитель процесса тестов).
  writeFileSync(lock, `${process.ppid}\n`);
  await assert.rejects(f.drive(), /уже идёт/);
  assert.equal(f.agentCalls(), 0);
  assert.equal(readFileSync(lock, 'utf8').trim(), String(process.ppid), 'чужая метка цела');
  // Мёртвый держатель: метка забрана, после выхода — снята.
  const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  writeFileSync(lock, `${dead}\n`);
  const done = await f.drive();
  assert.equal(done.outcome, 'release-done', done.message);
  assert.equal(existsSync(lock), false);
  // Снятие — только своей метки.
  writeFileSync(lock, `${process.ppid}\n`);
  releaseDriveLock(f.state, id);
  assert.equal(readFileSync(lock, 'utf8').trim(), String(process.ppid));
  assert.equal(acquireDriveLock(f.state, id), false);
  rmSync(lock);
  assert.equal(acquireDriveLock(f.state, id), true);
  assert.equal(acquireDriveLock(f.state, id, process.pid), false, 'вторая попытка — отказ (wx)');
  releaseDriveLock(f.state, id);
  assert.equal(existsSync(lock), false);
});

test('alpha.85 review A-S2: коммит остатка без подписи (commit.gpgsign); сбой git после хода — agent-error, ход и сессия записаны, повтор продолжает сессию', async () => {
  const f = fixture();
  f.git('config', 'commit.gpgsign', 'true');
  f.git('config', 'gpg.program', 'false');
  f.steps([{ files: { 'src/photos.js': 'dirty\n' }, commit: false }]);
  const done = await f.drive();
  assert.equal(done.outcome, 'release-done', done.message);
  assert.ok(loopOf(f).turns[0]!.autoCommit, 'коммит harness без подписи прошёл');

  const g = fixture();
  g.steps([
    { files: { 'src/photos.js': 'dirty\n' }, commit: false, lockIndex: true },
    { files: { 'src/photos.js': 'fixed\n' } },
  ]);
  const failed = await g.drive();
  assert.equal(failed.outcome, 'agent-error', failed.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[failed.outcome], 23);
  assert.match(failed.message, /шаг git после него не удался/);
  const loop = loopOf(g);
  assert.ok(loop.session, 'сессия записана');
  assert.ok(loop.turns[0]!.endedAt, 'ход закончен в записи');
  assert.equal(loop.turns[0]!.usage?.inputTokens, 1400, 'расход хода записан');
  const lockFile = join(g.app, '.git', 'worktrees', `hx-agent-${loop.id}`, 'index.lock');
  assert.ok(existsSync(lockFile), lockFile);
  rmSync(lockFile);
  const ok = await g.drive();
  assert.equal(ok.outcome, 'release-done', ok.message);
  assert.equal(g.call(1).resumed, loop.session, 'повтор продолжает ту же сессию');
});

test('alpha.85 review A-B1, S5, N1: дерево агента hx-agent-<id>, COMPOSE_PROJECT_NAME цикла; уборка при выходе драйвера — область с деревом цикла, соседний идущий цикл и репозиторий не тронуты; итог называет уборку этого выхода', async () => {
  const f = fixture();
  const id = sha256(f.policy.repositories[0]!.id + '\0' + BRIEF).slice(0, 12);
  const tree = join(f.state, 'agent', id, `hx-agent-${id}`);
  const busyTree = join(f.state, 'agent', '0123456789ab', 'hx-agent-0123456789ab');
  mkdirSync(busyTree, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(
    join(f.state, 'agent', '0123456789ab', 'loop.json'),
    JSON.stringify({
      version: 1,
      id: '0123456789ab',
      repositoryId: 'app',
      runtime: 'claude',
      brief: { path: f.briefPath, sha256: sha256('x'), bytes: 1 },
      base: f.base,
      baseRef: 'main',
      branch: 'harness/agent-0123456789ab',
      worktree: busyTree,
      phase: 'agent',
      turns: [],
      rounds: [],
      questions: [],
      continued: [],
      waits: [],
      createdAt: at,
      updatedAt: at,
    }),
  );
  writeFileSync(join(f.state, 'agent', '0123456789ab', 'drive.pid'), `${process.pid}\n`);
  const calls: string[][] = [];
  const containers = [
    ['aaaaaa1', 'agent-project', tree],
    ['aaaaaa3', 'busy', busyTree],
    ['aaaaaa4', 'foreign', f.app],
  ];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const stdout = args[0] === 'ps' ? containers.map((c) => c.join('\t')).join('\n') + '\n' : '';
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  const data = await f.drive({ docker });
  assert.equal(data.outcome, 'release-done', data.message);
  const loop = loopOf(f);
  assert.equal(loop.worktree, tree, 'каталог дерева агента — hx-agent-<id>');
  assert.match(f.call(0).compose ?? '', new RegExp(`^hx-agent-${id}-[0-9a-f]{8}$`));
  const removed = calls.filter((c) => c[0] === 'rm').flatMap((c) => c.slice(3));
  assert.deepEqual(removed, ['aaaaaa1'], 'только контейнер дерева цикла');
  assert.deepEqual(data.teardown?.projects, ['agent-project']);
  assert.deepEqual(loop.teardown?.projects, ['agent-project']);

  // Выход не release-done: итог называет уборку этого выхода, а не прошлого.
  const g = fixture();
  g.steps([{ message: 'nothing to do' }]);
  const gid = sha256(g.policy.repositories[0]!.id + '\0' + BRIEF).slice(0, 12);
  const gtree = join(g.state, 'agent', gid, `hx-agent-${gid}`);
  const gdocker: DockerRun = (args) =>
    Promise.resolve({
      code: 0,
      stdout: args[0] === 'ps' ? `bbbbbb1\tidle\t${gtree}\n` : '',
      stderr: '',
    });
  const idle = await g.drive({ docker: gdocker });
  assert.equal(idle.outcome, 'no-progress', idle.message);
  assert.deepEqual(idle.teardown?.projects, ['idle']);
});

test('alpha.85 review A-N3, N5: новые ответы владельца уходят следующим сообщением той же сессии; продолжение без сообщения — ход continue', async () => {
  const f = fixture();
  f.steps([{ exit: 3 }, { files: { 'src/photos.js': 'ok\n' } }]);
  const failed = await f.drive();
  assert.equal(failed.outcome, 'agent-error', failed.message);
  const answersPath = join(f.root, 'answers.md');
  writeFileSync(answersPath, 'Q1: use WebP thumbnails.\n');
  const done = await f.drive({ answers: readInputFile(answersPath, '--owner-answers') });
  assert.equal(done.outcome, 'release-done', done.message);
  const loop = loopOf(f);
  assert.deepEqual(
    loop.turns.map((t) => t.kind),
    ['start', 'continue'],
  );
  assert.equal(f.call(1).resumed, loop.session);
  assert.match(f.call(1).prompt, /answers to questions about the brief changed/);
  assert.match(f.call(1).prompt, /use WebP thumbnails/);
  assert.equal(loop.answersSent, sha256('Q1: use WebP thumbnails.\n'));
});

test('alpha.86 A1: без --base и без цели — база цикла текущая ветка репозитория (журнал называет выбор), выпуск создаёт цель; явная --base, которой нет, — NOT_FOUND', async () => {
  const f = fixture();
  f.git('update-ref', '-d', f.targetRef);
  f.git('checkout', '-q', '-b', 'harness-setup');
  writeFileSync(join(f.app, 'setup.txt'), 'setup\n');
  f.git('add', '-A');
  f.git('commit', '-qm', 'setup');
  const setup = f.git('rev-parse', 'HEAD');
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  const loop = loopOf(f);
  assert.equal(loop.base, setup);
  assert.equal(loop.baseRef, 'refs/heads/harness-setup');
  assert.ok(
    f.logs.some((l) => /^база цикла: refs\/heads\/harness-setup \(текущая ветка/.test(l)),
    f.logs.join('\n'),
  );
  assert.equal(f.git('rev-parse', f.targetRef), f.git('rev-parse', loop.branch), 'цель создана');

  // Цель есть — база по-прежнему цель, выбор в журнале.
  const g = fixture();
  await g.drive();
  assert.equal(loopOf(g).baseRef, g.targetRef);
  assert.ok(g.logs.some((l) => l.includes(`база цикла: ${g.targetRef} (цель репозитория)`)));

  // Явная база, которой нет, — отказ, как прежде.
  const h = fixture();
  await assert.rejects(
    h.drive({ base: 'no-such-branch' }),
    (e: unknown) =>
      e instanceof HarnessError && e.code === 'NOT_FOUND' && /no-such-branch/.test(e.message),
  );
});

test('alpha.87 B1: красные gates последнего полного прогона на базе — строка «gates красные на базе» в журнале при создании цикла и заметка в первом ходе; запуск не отклонён; зелёная база — без строки', async () => {
  const f = fixture();
  const logs = join(f.state, 'gates-at', 'GA-base');
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, 'result.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      data: {
        id: 'GA-base',
        repositoryId: 'app',
        sha: f.base,
        passed: false,
        failFast: false,
        durationMs: 1,
        gates: [
          {
            gate: 'unit',
            status: 'failed',
            log: join(logs, 'artifacts', 'unit.log'),
            definition: gateDigest(f.policy.repositories[0]!.gates[0]!),
          },
          // Gate не из политики репозитория — не его база.
          { gate: 'browser', status: 'failed', log: join(logs, 'artifacts', 'browser.log') },
        ],
        logs,
      },
    }),
  );
  const data = await f.drive();
  assert.equal(data.outcome, 'release-done', data.message);
  const line = `gates красные на базе: unit (${logs})`;
  const created = f.logs.findIndex((l) => l.startsWith(`цикл ${loopOf(f).id}: ветка`));
  assert.ok(created >= 0, f.logs.join('\n'));
  assert.equal(f.logs[created + 1], line, 'строка сразу после создания цикла');
  assert.equal(f.logs.filter((l) => l === line).length, 1, 'одна строка');
  assert.ok(
    f.call(0).prompt.includes(`Note: gates red at base: unit (${logs}).`),
    'заметка в первом ходе — по-английски',
  );
  assert.ok(!f.call(0).prompt.includes('gates красные на базе'), 'строка журнала не в запросе');

  const g = fixture();
  await g.drive();
  assert.ok(!g.logs.some((l) => l.startsWith('gates красные на базе')), g.logs.join('\n'));
  assert.ok(!g.call(0).prompt.includes('gates red at base'));
});

test('alpha.86 A5: приросты ходов продолженной сессии — накопленный итог вычитается (эталонный случай: 5 ходов одной нити codex)', async () => {
  const { turnUsageIncrements, argvModel } = await import('../src/control/agent.ts');
  const u = (input: number, cached: number, output: number) => ({
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    reportedUsd: null,
    complete: true,
    source: 'codex-turn-events' as const,
  });
  const thread = 'thread-1';
  const turns = [
    { resumed: false, sessionId: thread, usage: u(18740881, 18535040, 70921) },
    { resumed: true, sessionId: thread, usage: u(32084530, 31827968, 129876) },
    { resumed: true, sessionId: thread, usage: u(33968923, 33643136, 141183) },
    { resumed: true, sessionId: thread, usage: u(36289618, 35934976, 157946) },
    { resumed: true, sessionId: thread, usage: u(38518818, 38150272, 170415) },
  ];
  const inc = turnUsageIncrements(turns);
  const sum = (k: 'inputTokens' | 'outputTokens' | 'cacheReadTokens') =>
    inc.reduce((s, x) => s + (x?.[k] ?? 0), 0);
  assert.equal(sum('inputTokens'), 38518818, 'итог — последний накопленный, не сумма');
  assert.equal(sum('outputTokens'), 170415);
  assert.equal(sum('cacheReadTokens'), 38150272);
  assert.equal(inc[1]!.inputTokens, 32084530 - 18740881);
  // Новая сессия (замена утраченной) и не накопленный итог — как есть.
  const other = turnUsageIncrements([
    { resumed: false, sessionId: 'a', usage: u(100, 0, 10) },
    { resumed: false, sessionId: 'b', usage: u(50, 0, 5) },
    { resumed: true, sessionId: 'b', usage: u(40, 0, 7) },
    { resumed: true, sessionId: 'a', usage: u(130, 0, 12) },
  ]);
  assert.deepEqual(
    other.map((x) => [x?.inputTokens, x?.outputTokens]),
    [
      [100, 10],
      [50, 5],
      [40, 7],
      [30, 2],
    ],
  );
  // Claude: итог хода — расход вызова, без вычитания, даже
  // если все счётчики растут.
  const claude = turnUsageIncrements(
    [
      { resumed: false, sessionId: 's', usage: { ...u(1200, 1000, 10), reportedUsd: 0.2 } },
      { resumed: true, sessionId: 's', usage: { ...u(1400, 1300, 12), reportedUsd: 0.3 } },
    ].map((t) => ({ ...t, usage: { ...t.usage, source: 'claude-result' as const } })),
  );
  assert.deepEqual(
    claude.map((x) => [x?.inputTokens, x?.outputTokens, x?.reportedUsd]),
    [
      [1200, 10, 0.2],
      [1400, 12, 0.3],
    ],
  );
  // Модель из команды хода.
  assert.equal(argvModel(['codex', 'exec', '--json', '--model', 'gpt-x', '-']), 'gpt-x');
  assert.equal(argvModel(['codex', 'exec', '-m', 'gpt-y', '-']), 'gpt-y');
  assert.equal(argvModel(['codex', 'exec', '-c', 'model="gpt-z"', '-']), 'gpt-z');
  assert.equal(argvModel(['claude', '--print', '--model=opus']), 'opus');
  assert.equal(argvModel(['codex', 'exec', '-c', 'model_reasoning_effort="high"', '-']), null);
});

test('alpha.86 A5: замеры цикла — токены агента приростами (продолжение codex и claude), turns[].model заполнен', async () => {
  const f = fixture((p) => {
    p.roles.developer.writer = { runtime: 'codex' };
    p.review.code.reviewer = { runtime: 'claude' };
  });
  // Три хода одной нити codex: третий ход вычитает итог второго, записанного
  // уже с sessionUsage (путь записи alpha.87).
  f.rounds.reviewer = (round, open) =>
    round === 1
      ? {
          reviewer: [verdict(false, { findings: [finding('Фото без alt-текста')] }), verdict(true)],
        }
      : round === 2
        ? {
            reviewer: [closing(open, { findings: [finding('Фото без подписи')] }), verdict(true)],
          }
        : { reviewer: closing(open) };
  f.steps([
    { files: { 'src/photos.js': 'export const photos = [];\n' } },
    { files: { 'src/photos.js': 'export const photos = [{ alt: "item" }];\n' } },
    { files: { 'src/photos.js': 'export const photos = [{ alt: "item", caption: "c" }];\n' } },
  ]);
  const data = await f.drive({
    agent: [process.execPath, fakeAgent, 'exec', '--json', '--model', 'gpt-fixture', '-'],
  });
  assert.equal(data.outcome, 'release-done', data.message);
  const loop = loopOf(f);
  assert.deepEqual(
    loop.turns.map((t) => [t.resumed, t.usage?.inputTokens, t.sessionUsage?.inputTokens, t.model]),
    [
      [false, 1000, 1000, 'gpt-fixture'],
      [true, 1000, 2000, 'gpt-fixture'],
      [true, 1000, 3000, 'gpt-fixture'],
    ],
    'в записи хода — прирост (alpha.87), итог сессии codex — в sessionUsage',
  );
  assert.equal(
    data.timings.tokens.agent.inputTokens,
    3000,
    'приросты: 1000 + (2000 − 1000) + (3000 − 2000)',
  );
  assert.equal(data.timings.tokens.agent.outputTokens, 600);
  assert.equal(data.timings.tokens.agent.calls, 3);
  assert.equal(data.timings.tokens.reviewerRefused, undefined);

  // claude: модель из потока; расход вызова берётся как есть (fixture claude
  // сообщает расход вызова; вычитание дало бы 1400 и 0.05).
  const g = fixture();
  g.rounds.reviewer = (round, open) =>
    round === 1
      ? { reviewer: verdict(false, { findings: [finding('Фото без alt-текста')] }) }
      : { reviewer: closing(open) };
  g.steps([
    { files: { 'src/photos.js': 'export const photos = [];\n' } },
    { files: { 'src/photos.js': 'export const photos = [{ alt: "item" }];\n' } },
  ]);
  const d2 = await g.drive();
  assert.equal(d2.outcome, 'release-done', d2.message);
  assert.deepEqual(
    loopOf(g).turns.map((t) => t.model),
    ['fixture-model', 'fixture-model'],
  );
  assert.equal(d2.timings.tokens.agent.inputTokens, 2800);
  assert.equal(d2.timings.tokens.agent.usd, 0.1);
});

test('alpha.86 A2, A3, A5: setup прогона gates упал и после повтора — no-progress (21), попытка записана с расходом reviewer; повтор берёт её проходы, итог reviewer включает отказ и называет его отдельно', async () => {
  const f = fixture((p) => {
    const marker = `require('path').join(require('path').dirname(process.env.FIXTURE_SCENARIO), 'setup-ok')`;
    p.repositories[0].lifecycle = {
      setup: [
        {
          id: 'compose-build',
          command: [
            process.execPath,
            '-e',
            `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200); if (!require('fs').existsSync(${marker})) { console.error('registry timeout'); process.exit(1); }`,
          ],
          timeoutMs: 60_000,
        },
      ],
      ready: [],
      teardown: [{ id: 'down', command: [process.execPath, '-e', '0'], timeoutMs: 60_000 }],
    };
  });
  (f.ctx as { setupRetryBackoffMs?: number }).setupRetryBackoffMs = 10;
  const first = await f.drive();
  assert.equal(first.outcome, 'no-progress', first.message);
  assert.equal(AGENT_DRIVE_EXIT_CODES[first.outcome], 21);
  assert.match(first.message, /ревью выпуска не дало раунда: .*compose-build\.retry/s);
  let loop = loopOf(f);
  assert.equal(agentLoopSchema.safeParse(loop).success, true);
  assert.equal(loop.rounds.length, 0);
  assert.equal(loop.refused?.length, 1);
  const refused = (loop.refused ?? [])[0];
  assert.ok(refused);
  assert.ok((refused.reviewer?.calls ?? 0) >= 1, JSON.stringify(refused));
  assert.equal(first.timings.tokens.reviewerRefused?.calls, refused.reviewer!.calls);
  assert.equal(first.timings.tokens.reviewer.calls, refused.reviewer!.calls);

  writeFileSync(join(dirname(f.scenarioPath), 'setup-ok'), '');
  const second = await f.drive();
  assert.equal(second.outcome, 'release-done', second.message);
  loop = loopOf(f);
  assert.equal(loop.rounds.length, 1);
  const record = f.engine.read((v) =>
    v
      .locals('code-reviews', WORKSPACE_OWNER)
      .map((r) => r.value)
      .find((r) => r.id === loop.rounds[0]!.recordId),
  )!;
  assert.match(record.passesFrom ?? '', /^RR-/, 'проходы взяты из отказанной попытки');
  assert.equal(loop.rounds[0]!.reviewer, undefined, 'раунду проходы не засчитаны второй раз');
  assert.equal(second.timings.tokens.reviewer.calls, refused.reviewer!.calls);
  assert.equal(second.timings.tokens.reviewerRefused?.calls, refused.reviewer!.calls);
});

test('alpha.86 C1, C2: release done снимает образы прогонов gates этого состояния (по ссылке), чужой тег того же образа цел; корни controller этого состояния убраны при старте и на выходе, другого — целы', async () => {
  const f = fixture();
  const uid = process.getuid?.() ?? 0;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'a86-drive-temp-')));
  const marker = (stateDir: string) =>
    JSON.stringify({ owner: 'devcontour-harness', kind: 'controller-temp', stateDir });
  // Корень сессии настройки этого состояния (процессов нет) и корень другого состояния.
  const setupRoot = join(base, `hx-${'1'.repeat(12)}-${uid}`);
  const otherRoot = join(base, `hx-${'2'.repeat(12)}-${uid}`);
  for (const [dir, state] of [
    [setupRoot, f.state],
    [otherRoot, f.root],
  ] as const) {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, CONTROLLER_TEMP_MARKER), marker(state));
  }
  // Прогон gates этого состояния, закончившийся до драйвера (настройка), и его образ.
  const run = 'GA-00000001-1111-2222-3333-444444444444';
  mkdirSync(join(f.state, 'gates-at', run), { recursive: true });
  writeFileSync(
    join(f.state, 'gates-at', run, 'result.json'),
    JSON.stringify({ at: new Date().toISOString(), data: { repositoryId: 'app' } }),
  );
  const ours = `${composeProjectName(run, 'app')}-web`;
  const theirs = `${composeProjectName(run, 'other-repo')}-web`;
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const stdout =
      args[0] === 'image' && args[1] === 'ls' && !args.includes('-q')
        ? `abcdef012345\t${ours}\tlatest\nabcdef012345\t${theirs}\tlatest\n`
        : '';
    return Promise.resolve({ code: 0, stdout, stderr: '' });
  };
  // Процесс драйвера открыл корень своего состояния (порт ревью строит Runner в процессе).
  const ownRoot = join(base, `hx-${'3'.repeat(12)}-${uid}`);
  controllerTemp.useDir(ownRoot, f.state);
  try {
    const data = await f.drive({ docker, tempBase: base });
    assert.equal(data.outcome, 'release-done', data.message);
  } finally {
    controllerTemp.useDir(undefined);
  }
  const rm = calls.filter((c) => c[0] === 'image' && c[1] === 'rm').flatMap((c) => c.slice(2));
  assert.deepEqual(rm, [`${ours}:latest`], 'только образ прогона этого состояния, по ссылке');
  assert.equal(existsSync(setupRoot), false, 'корень сессии настройки убран при старте');
  assert.equal(existsSync(ownRoot), false, 'свой корень драйвера убран на выходе');
  assert.equal(existsSync(otherRoot), true, 'корень другого состояния цел');
  assert.ok(
    f.logs.some((l) => /корни controller этого состояния/.test(l)),
    f.logs.join('\n'),
  );
});

/** Порт ревью, чьё ревью выпуска раунда не даёт; расход reviewer — по 1 вызову на предмет. */
const refusingPort = (onReview: () => void) => {
  const asked: string[] = [];
  const port: AgentDriveInput['review'] = {
    review: () => {
      onReview();
      return Promise.reject(new HarnessError('CANCELLED', 'ревью выпуска прервано'));
    },
    rounds: () => [],
    reviewerUsage: (subject) => {
      asked.push(subject);
      return {
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        usd: 0.01,
        calls: 1,
        complete: true,
      };
    },
  };
  return { port, asked };
};

test('попытка ревью, прерванная человеком, записана с расходом reviewer; при нескольких ролях репозитория расход — сумма предметов всех ролей', async () => {
  const f = fixture((p) => {
    const roles = p.roles as Record<string, unknown>;
    roles.second = structuredClone(roles[Object.keys(roles)[0]!]);
  });
  const abort = new AbortController();
  const { port, asked } = refusingPort(() => abort.abort());
  const data = await f.drive({ review: port, signal: abort.signal });
  assert.equal(data.outcome, 'aborted', data.message);
  const loop = loopOf(f);
  assert.equal(agentLoopSchema.safeParse(loop).success, true);
  const subjects = releaseReviewSubjects(f.policy, loop.repositoryId, loop.base, loop.id);
  assert.equal(subjects.length, 2);
  assert.deepEqual([...new Set(asked)].sort(), [...subjects].sort());
  assert.equal(loop.refused?.length, 1, JSON.stringify(loop.refused));
  const [refused] = loop.refused ?? [];
  assert.match(refused!.reason, /^прервано: /);
  assert.deepEqual(
    refused!.reviewer && [refused!.reviewer.calls, refused!.reviewer.inputTokens],
    [2, 200],
  );
});

test('попытка ревью, прерванная человеком до вызовов reviewer, не записывается', async () => {
  const f = fixture();
  const abort = new AbortController();
  const { port } = refusingPort(() => abort.abort());
  port.reviewerUsage = () => undefined;
  const data = await f.drive({ review: port, signal: abort.signal });
  assert.equal(data.outcome, 'aborted', data.message);
  assert.equal(loopOf(f).refused, undefined);
});
