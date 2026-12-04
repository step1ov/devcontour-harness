/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.69, P7-6: ревью выпуска (`harness review-release`) перед
 * `release done`. Reviewer — fixture executable (fake-codex), не живая
 * модель; работы принимаются движком напрямую, цель — настоящий git-репозиторий.
 * Проверяется: договор выпуска в запросе (постановки и критерии, ответы
 * владельца, топология с head), запись `kind: release`, раунды с переходами
 * находок, отказ `release done` без ревью / на прежней цели / с блокирующей
 * находкой, проход после одобренного ревью, рекомендательный режим и
 * умолчания режимов.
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HarnessError,
  cliCommands,
  cliDataSchemas,
  codeReviewRecordSchema,
  digestOf,
  gateDigest,
  sha256,
  API_VERSION,
  WORKSPACE_OWNER,
  leadDataSchema,
  type InputQuestion,
  type WorkState,
} from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { releaseBaseSha } from '../src/engine/runner.ts';
import { releaseDone } from '../src/control/lead.ts';
import {
  FAILURE_PATHS_RELEASE_TEXT,
  PLAIN_CHECKOUT_RELEASE_TEXT,
  RELEASE_REVIEW_COMPLETENESS_TEXT,
} from '../src/engine/prompt.ts';
import {
  releaseBaseOf,
  briefMissingLine,
  releaseContract,
  RELEASE_CONTRACT_LIMIT,
  RELEASE_TOPOLOGY_FILE_LIMIT,
  reviewRelease,
  type ReleaseReviewInput,
} from '../src/control/review-release.ts';
import {
  fullGatesProblem,
  recordGatesRun,
  releaseGatesProblems,
} from '../src/control/release-gates.ts';
import { checkGates } from '../src/control/gates-check.ts';
import { SECOND_FIRST_PASS_TEXT } from '../src/control/review-code.ts';
import { releaseReviewRequired, releaseReviewState } from '../src/control/release-review-state.ts';
import { checkDocsWorks, releaseDocsLine, releaseDocsState } from '../src/control/release-docs.ts';
import { engineOf, graphOf, policyOf, ready } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { finding, fixtureCalls, recordedPrompt, verdict } from './review-fixture.ts';

const CADDY = 'example.com {\n  reverse_proxy /api/* api:3000\n}\n';

function fixture(patch: (p: Record<string, any>) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-review-release-')));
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
  const head = commit(
    {
      'deploy/Caddyfile': CADDY,
      'src/media.js': 'exports.mediaUrl = (id) => "http://localhost:3000/media/" + id;\n',
      // Файл находок fixture reviewer (`finding`): часть diff выпуска — с
      // alpha.85 находка о файле вне выпуска не блокирует.
      'src/greet.js': 'exports.greet = (name) => "Hello, " + name;\n',
    },
    'media',
  );
  const scenarioPath = join(root, 'scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath } };
    p.release = { review: 'required', topology: ['deploy/Caddyfile', 'deploy/prod.env'] };
    // Gate unit проходит на любом SHA: полный прогон gates цели — настоящий.
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      junit('<testcase classname="app" name="ok"/>'),
    ];
    patch(p);
  });
  const targetRef = policy.repositories[0]!.targetRef;
  git('update-ref', targetRef, head);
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
  // Полный прогон gates на цели (alpha.71): здесь не предмет — исполняется
  // тем же путём, что у harness gates и review-release, и записывается в
  // состояние (ревью B2 M4).
  const fullGates = async (sha: string) =>
    recordGatesRun(
      env.engine,
      policy,
      await checkGates({
        policy,
        baseDir: '',
        repoPath: (r) => r.path,
        stateDir: state,
        repositoryId: 'app',
        rev: sha,
      }),
    );
  // review-release сам исполняет полный прогон, когда годного нет.
  const review = (input: ReleaseReviewInput = {}) => reviewRelease(ctx, input);
  const reviewBare = (input: ReleaseReviewInput = {}) => reviewRelease(ctx, input);
  const heads = () => ({ app: git('rev-parse', targetRef) });
  return {
    ...env,
    policy,
    app,
    git,
    commit,
    base,
    head,
    targetRef,
    scenario,
    scenarioPath,
    review,
    reviewBare,
    fullGates,
    state,
    heads,
  };
}

/** Принять текущую попытку работы на `sha` (обе фазы с PASS gate и ревью). */
function accept(e: Engine, base: string, sha: string) {
  const a = e.claim('c1')!;
  e.phase(a.id, a.token, 'running', { baseSha: base });
  e.phase(a.id, a.token, 'verifying', { candidateSha: sha });
  for (const phase of ['candidate', 'integration'] as const) {
    if (phase === 'integration') e.phase(a.id, a.token, 'integrating', { integrationSha: sha });
    for (const kind of ['test', 'review'] as const)
      e.evidence(a.id, a.token, {
        kind,
        phase,
        sha,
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
  e.finish(a.id, a.token, sha);
}

const question: InputQuestion = {
  question: 'Через какой адрес отдавать медиа в production?',
  options: [
    { id: 'gateway', label: 'Через шлюз /media', consequence: null, forUser: null },
    { id: 'direct', label: 'Напрямую с порта API', consequence: null, forUser: null },
  ],
  recommended: 'gateway',
  severity: 8,
  rationale: 'Адрес видят пользователи',
  affects: [],
};

const notReady = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof HarnessError, String(e));
    assert.equal(e.code, 'NOT_READY');
    assert.match(e.message, pattern);
    return true;
  });

test('P7-6: review-release — договор выпуска в запросе: постановки и критерии, ответы владельца, топология с head; запись kind release', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  // Попытка остановилась вопросом; владелец ответил.
  const a = f.engine.claim('c1')!;
  f.engine.phase(a.id, a.token, 'running', { baseSha: f.base });
  f.engine.fail(a.id, a.token, 'вопрос', {
    kind: 'needs-input',
    input: {
      question: { question, effectiveSeverity: 8, floors: [], mode: 'request' },
      assumptions: [],
      followUps: [],
      criticalHits: [],
      callId: 'call-1',
    },
  });
  const [request] = f.engine.inputRequests({ workId: 'w' });
  f.engine.answerInput(
    request!.id,
    { text: 'Только через шлюз Caddy: /media/*', optionId: 'gateway', actor: { kind: 'operator' } },
    1,
  );
  // Без --base: база — самой ранней попытки репозитория; head — target ref.
  const rec = await f.review();
  codeReviewRecordSchema.parse(rec);
  assert.equal(rec.kind, 'release');
  assert.equal(rec.acceptance, false);
  assert.equal(rec.round, 1);
  assert.equal(rec.approved, true);
  assert.equal(rec.base, f.base);
  assert.equal(rec.head, f.head);
  assert.equal(rec.refs.head, f.targetRef);
  assert.equal(rec.authorRuntime, 'claude');
  assert.equal(rec.reviewerRuntime, 'codex');
  assert.ok(rec.contextDigest);
  assert.match(rec.id, /^RR-/);
  const prompt = recordedPrompt(f.scenarioPath, 'reviewer', 0);
  assert.match(prompt, /RELEASE CONTRACT/);
  // A2: чеклист сбойных путей в ревью выпуска.
  assert.ok(prompt.includes(FAILURE_PATHS_RELEASE_TEXT), 'чеклист сбойных путей');
  // alpha.72: все блокирующие находки — за один проход, без остановки на первой.
  assert.ok(prompt.includes(RELEASE_REVIEW_COMPLETENESS_TEXT), 'полнота раунда выпуска');
  assert.match(RELEASE_REVIEW_COMPLETENESS_TEXT, /ALL blocking findings/);
  assert.match(RELEASE_REVIEW_COMPLETENESS_TEXT, /do not stop at the first blocker/);
  // alpha.75 (P11-6): документированные проверки проекта — в обычном checkout.
  assert.ok(prompt.includes(PLAIN_CHECKOUT_RELEASE_TEXT), 'обычный checkout без harness');
  assert.match(PLAIN_CHECKOUT_RELEASE_TEXT, /plain checkout without harness variables/);
  assert.match(PLAIN_CHECKOUT_RELEASE_TEXT, /is a blocking finding/);
  // (a) постановки и критерии приёмки
  assert.match(prompt, /Add a greeting function/);
  assert.match(prompt, /greet\('Ada'\) returns 'Hello, Ada!'/);
  // (b) ответы владельца
  assert.match(prompt, /Через какой адрес отдавать медиа в production\?/);
  assert.match(prompt, /Только через шлюз Caddy: \/media\/\*/);
  // (c) топология: содержимое с head и отсутствующий файл назван
  assert.ok(prompt.includes(CADDY), 'Caddyfile с head в запросе');
  assert.match(prompt, /deploy\/prod\.env: MISSING at head/);
  assert.match(prompt, /production gateway/);
  // (d) diff base..head
  assert.match(prompt, /\+exports\.mediaUrl/);
  // Тот же head и договор, уже одобренные, — тот же раунд без вызова.
  const again = await f.review();
  assert.equal(again.id, rec.id);
  // Новый ответ меняет договор — новый раунд.
  f.engine.answerInput(
    request!.id,
    { text: 'Через шлюз, путь /files/*', optionId: 'gateway', actor: { kind: 'operator' } },
    f.engine.inputRequest(request!.id).version,
  );
  const next = await f.review();
  assert.equal(next.round, 2);
  assert.notEqual(next.contextDigest, rec.contextDigest);
  // Без попыток в состоянии и без --base — отказ.
  const empty = fixture();
  await assert.rejects(empty.review(), /назовите --base/);
});

test('P7-6: release done при required — отказ без ревью, с блокирующей находкой и на прежней цели; проход после одобренного ревью на текущей цели', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  notReady(
    () =>
      releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } }),
    /ревью выпуска не проводилось.*harness review-release/,
  );
  assert.equal(
    releaseReviewState(
      f.engine.read((v) => v),
      f.policy,
      f.heads(),
    ).status,
    'not-run',
  );
  // Раунд 1: блокирующая находка о маршруте медиа.
  f.scenario({
    reviewer: verdict(false, {
      findings: [finding('Медиа не проходит через Caddy: /media/* → 404 в production')],
    }),
  });
  const r1 = await f.review();
  assert.equal(r1.kind, 'release');
  assert.equal(r1.approved, false);
  const blocking = r1.findings[0]!;
  notReady(
    () =>
      releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } }),
    /не одобрено: открытых находок 1, блокирующих 1.*Открытых находок: 1/,
  );
  const findings = f.engine.read((v) => releaseReviewState(v, f.policy, f.heads()));
  assert.deepEqual(
    {
      status: findings.status,
      round: findings.round,
      open: findings.open,
      blocking: findings.blocking,
    },
    { status: 'findings', round: 1, open: 1, blocking: 1 },
  );
  // Исправление — новая принятая цель: прежнее ревью устарело.
  const fixed = f.commit(
    { 'deploy/Caddyfile': CADDY + 'handle /media/* { reverse_proxy api:3000 }\n' },
    'fix',
  );
  f.git('update-ref', f.targetRef, fixed);
  const stale = f.engine.read((v) => releaseReviewState(v, f.policy, f.heads()));
  assert.equal(stale.status, 'stale');
  assert.equal(stale.head, f.head);
  assert.equal(stale.target, fixed);
  notReady(
    () =>
      releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } }),
    /раунд 1\) на [0-9a-f]{12}, а принятая цель — [0-9a-f]{12}/,
  );
  // Раунд 2 на новой цели: прежняя находка закрыта, одна заметка — не блокирует.
  f.scenario({
    reviewer: verdict(true, {
      previous: [{ id: blocking.id, status: 'closed', basis: 'Caddy маршрутизирует /media/*' }],
      findings: [finding('Стоит добавить кэш для /media', 'note')],
    }),
  });
  const r2 = await f.review();
  assert.equal(r2.round, 2);
  assert.equal(r2.subject, r1.subject, 'предмет — база выпуска, не head');
  assert.equal(r2.head, fixed);
  assert.equal(r2.approved, true);
  assert.equal(r2.findings.find((x) => x.id === blocking.id)?.status, 'closed');
  const done = leadDataSchema.parse(
    releaseDone(f.engine, {
      summary: 'Выпуск готов',
      heads: f.heads(),
      fullGates: { app: undefined },
    }),
  );
  assert.equal(done.release?.works, 1);
  // Шаг документации по умолчанию — совет (alpha.70): предупреждение, не отказ.
  assert.match(done.warning ?? '', /нет работы с меткой docs/);
  assert.equal(done.releaseReview?.status, 'approved');
  assert.equal(done.releaseReview?.required, true);
  assert.deepEqual(done.releaseReview?.notes, ['Стоит добавить кэш для /media']);
  assert.match(done.line, /Ревью выпуска одобрено; неблокирующих замечаний 1/);
});

test('P7-6: advisory — release done проходит с предупреждением; без поля release — required в обоих режимах', () => {
  const f = fixture((p) => {
    p.release = { review: 'advisory' };
  });
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  const done = leadDataSchema.parse(
    releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } }),
  );
  assert.equal(done.release?.works, 1);
  assert.equal(done.releaseReview?.required, false);
  assert.equal(done.releaseReview?.status, 'not-run');
  assert.match(
    done.warning ?? '',
    /не пройдено.*ревью выпуска не проводилось.*harness review-release/,
  );
  assert.match(done.line, /Ревью выпуска не пройдено/);

  // Строгий режим (пример тестов) без поля release — тоже обязательная
  // приёмка (решение владельца: P7-6 прошёл и в строгом режиме).
  const strict = fixture((p) => {
    delete p.release;
  });
  assert.equal(strict.policy.harnessMode, 'strict');
  ready(strict.engine, graphOf({ w: [] }));
  accept(strict.engine, strict.base, strict.head);
  assert.throws(
    () => releaseDone(strict.engine, { summary: 'готово', fullGates: { app: undefined } }),
    (e: unknown) => e instanceof HarnessError && e.code === 'NOT_READY',
  );

  assert.equal(releaseReviewRequired({}), true, 'нет harnessMode — light — required');
  assert.equal(releaseReviewRequired({ harnessMode: 'light' }), true);
  assert.equal(releaseReviewRequired({ harnessMode: 'strict' }), true);
  assert.equal(
    releaseReviewRequired({ harnessMode: 'strict', release: { review: 'required' } }),
    true,
  );
  assert.equal(
    releaseReviewRequired({ harnessMode: 'light', release: { review: 'advisory' } }),
    false,
  );

  // Облегчённый режим без поля release: отказ без ревью.
  const light = fixture((p) => {
    delete p.release;
    p.harnessMode = 'light';
  });
  ready(light.engine, graphOf({ w: [] }));
  accept(light.engine, light.base, light.head);
  notReady(
    () =>
      releaseDone(light.engine, {
        summary: 'готово',
        heads: light.heads(),
        fullGates: { app: undefined },
      }),
    /harness review-release/,
  );
});

test('P7-6: CLI review-release — договор команды и данные', () => {
  const c = cliCommands['review-release'];
  assert.equal(c.writes, true);
  assert.deepEqual(
    c.args.map((a) => [a.name, a.required]),
    [
      ['--state', true],
      ['--policy', false],
      ['--base', false],
      ['--head', false],
      ['--role', false],
      ['--author', false],
      ['--repository', false],
      ['--docs-work', false],
      // alpha.85: договор выпуска из файлов постановки и ответов (поток agent).
      ['--brief', false],
      ['--owner-answers', false],
    ],
  );
  assert.equal(cliDataSchemas['review-release'], codeReviewRecordSchema);
  assert.match(cliCommands['release-done'].description, /harness review-release/);
});

test('база выпуска: записана при регистрации или плане выпуска, не переписывается до release done; без записи — ранняя попытка', () => {
  const f = fixture((p) => {
    p.release = { review: 'advisory' };
  });
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  // Прежнее состояние без записи: база — ранняя попытка.
  const legacy = f.engine.read((v) => releaseReviewState(v, f.policy));
  assert.equal(legacy.base, f.base);
  assert.equal(legacy.baseSource, 'attempt');
  assert.equal(
    f.engine.read((v) => releaseBaseSha(v, 'app')),
    f.base,
    'releaseBaseSha без записи — база ранней попытки',
  );
  // Записанная база главнее и не переписывается в том же выпуске.
  const other = f.commit({ 'x.txt': 'x\n' }, 'other');
  assert.deepEqual(f.engine.recordReleaseBases({ app: f.head }, 'register'), ['app']);
  assert.deepEqual(f.engine.recordReleaseBases({ app: other }, 'outline'), []);
  const recorded = f.engine.read((v) => releaseReviewState(v, f.policy));
  assert.equal(recorded.base, f.head);
  assert.equal(recorded.baseSource, 'register');
  // P16a-5: база выпуска в запросе writer — та же, что у приёмки выпуска.
  assert.equal(
    f.engine.read((v) => releaseBaseSha(v, 'app')),
    f.head,
    'releaseBaseSha — записанная база',
  );
  // Новый выпуск (после release done) записывает новую базу.
  f.clock.now += 1000;
  releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } });
  f.clock.now += 1000;
  assert.deepEqual(f.engine.recordReleaseBases({ app: other }, 'outline'), ['app']);
  assert.equal(f.engine.read((v) => releaseReviewState(v, f.policy)).baseSource, 'outline');
  assert.equal(
    f.engine.read((v) => releaseBaseSha(v, 'app')),
    other,
    'releaseBaseSha нового выпуска — новая запись',
  );
});

test('ревью выпуска — только от базы выпуска и по нынешнему договору; цель не определена — отказ; выпуск без изменений проверяется', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.engine.recordReleaseBases({ app: f.base }, 'register');
  // Сужённое ревью: --base не база выпуска — выпуск не принимает.
  const narrowed = f.commit({ 'x.txt': 'x\n' }, 'narrow');
  f.git('update-ref', f.targetRef, narrowed);
  const head = narrowed;
  f.scenario({ reviewer: verdict(true) });
  await f.review({ base: f.head });
  let state = f.engine.read((v) => releaseReviewState(v, f.policy, { app: head }));
  assert.equal(state.status, 'stale');
  assert.equal(state.repositories[0]!.staleReason, 'base-mismatch');
  notReady(
    () =>
      releaseDone(f.engine, {
        summary: 'готово',
        heads: { app: head },
        fullGates: { app: undefined },
      }),
    /не от базы выпуска/,
  );
  // Ревью от базы выпуска одобрено; договор изменился (ответ владельца) — снова нет.
  await f.review();
  const before = {
    app: (await releaseContract({ engine: f.engine, policy: f.policy }, 'app', f.app, head)).digest,
  };
  state = f.engine.read((v) =>
    releaseReviewState(v, f.policy, { app: head }, { strict: true, contracts: before }),
  );
  assert.equal(state.status, 'approved');
  notReady(
    () =>
      releaseDone(f.engine, {
        summary: 'готово',
        heads: { app: head },
        contracts: { app: 'changed-contract' },
        fullGates: { app: undefined },
      }),
    /договор выпуска изменился/,
  );
  // Цель не определена (target ref не читается) — выпуск не закрывается.
  notReady(
    () =>
      releaseDone(f.engine, {
        summary: 'готово',
        heads: {},
        contracts: before,
        fullGates: { app: undefined },
      }),
    /принятая цель не определена/,
  );
  // Выпуск без изменений: база = цель, ревью идёт с пустым diff.
  const g = fixture();
  ready(g.engine, graphOf({ w: [] }));
  accept(g.engine, g.base, g.head);
  g.scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
  const empty = await g.review({ base: g.head });
  assert.equal(empty.approved, true);
  assert.equal(empty.filesTotal, 0);
  assert.match(
    recordedPrompt(g.scenarioPath, 'reviewer', 0),
    /There are no changes between the release base/,
  );
});

test('выпуск, начатый до alpha.69: база — самая ранняя попытка после прежнего итога, а не нынешняя цель', () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  const later = f.commit({ 'y.txt': 'y\n' }, 'later');
  // Регистрация нового графа того же выпуска: нынешняя цель — later.
  assert.deepEqual(
    f.engine.recordReleaseBases({ app: later }, 'register', {
      app: f.engine.read((v) => releaseBaseOf(v, 'app')),
    }),
    ['app'],
  );
  const state = f.engine.read((v) => releaseReviewState(v, f.policy));
  assert.equal(state.base, f.base);
  assert.equal(state.baseSource, 'attempt');
});

test('digest договора выпуска — по полному тексту: правка за пределом обрезки запроса делает раунд устаревшим', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  const long = 'x'.repeat(RELEASE_TOPOLOGY_FILE_LIMIT + 100);
  const a = f.commit({ 'deploy/Caddyfile': long + 'A\n' }, 'a');
  const b = f.commit({ 'deploy/Caddyfile': long + 'B\n' }, 'b');
  const ctx = { engine: f.engine, policy: f.policy };
  const ca = await releaseContract(ctx, 'app', f.app, a);
  const cb = await releaseContract(ctx, 'app', f.app, b);
  assert.equal(ca.prompt, cb.prompt, 'в запросе правка за пределом не видна');
  assert.notEqual(ca.digest, cb.digest, 'но договор — другой');
  // Раунд по договору A на той же цели с договором B выпуск не принимает.
  f.git('update-ref', f.targetRef, a);
  f.scenario({ reviewer: verdict(true) });
  await f.review();
  const state = f.engine.read((v) =>
    releaseReviewState(v, f.policy, { app: a }, { strict: true, contracts: { app: cb.digest } }),
  );
  assert.equal(state.repositories[0]!.staleReason, 'contract-changed');
  const ok = f.engine.read((v) =>
    releaseReviewState(v, f.policy, { app: a }, { strict: true, contracts: { app: ca.digest } }),
  );
  assert.equal(ok.status, 'approved');
});

test('alpha.70: приёмка выпуска — второй проход по умолчанию always: опровергнутая находка снята, пропущенная — держит; off — один проход', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: verdict(false, { findings: [finding('Медиа не через Caddy')] }),
    refuter: {
      result: {
        summary: 'неверно',
        verdicts: [{ index: 0, verdict: 'refuted', basis: 'Caddyfile проксирует /media/* на api' }],
        missed: [],
      },
    },
  });
  const r1 = await f.review();
  assert.equal(r1.approved, true);
  assert.equal(r1.passes?.mode, 'always');
  assert.equal(r1.passes?.status, 'ran');
  assert.equal(r1.passes?.overturned, true);
  assert.deepEqual(r1.findings, []);
  assert.equal(codeReviewRecordSchema.safeParse(r1).success, true);

  const g = fixture();
  ready(g.engine, graphOf({ w: [] }));
  accept(g.engine, g.base, g.head);
  g.scenario({
    reviewer: verdict(true),
    refuter: {
      recordPrompt: true,
      result: {
        summary: 'пропущено',
        verdicts: [],
        missed: [
          {
            message: 'prod.env без MEDIA_URL',
            path: 'deploy/prod.env',
            line: null,
            rule: null,
            evidence: 'grep: нет строки MEDIA_URL',
            // alpha.83: против одобрения держит только исполненная находка.
            command: 'grep -n MEDIA_URL deploy/prod.env',
          },
        ],
      },
    },
  });
  const r2 = await g.review();
  assert.equal(r2.approved, false);
  assert.equal(r2.passes?.missed, 1);
  assert.equal(r2.findings[0]?.message, 'prod.env без MEDIA_URL');
  // alpha.72: второй проход ищет пропущенные находки, а не только опровергает.
  const refutePrompt = recordedPrompt(g.scenarioPath, 'refuter', 0);
  assert.match(refutePrompt, /EVERY blocking defect the first pass did not report/);
  assert.match(refutePrompt, /Search, do not only refute/);
  assert.ok(refutePrompt.includes(RELEASE_REVIEW_COMPLETENESS_TEXT));

  const h = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(h.engine, graphOf({ w: [] }));
  accept(h.engine, h.base, h.head);
  h.scenario({ reviewer: verdict(false, { findings: [finding('Медиа не через Caddy')] }) });
  const r3 = await h.review();
  assert.equal(r3.approved, false);
  assert.equal(r3.passes, undefined);
});

test('alpha.70: шаг документации выпуска — корни, работа docs после них; required — review-release без неё отказывает', async () => {
  const states = (graph: ReturnType<typeof graphOf>, docs?: 'required' | 'advisory' | 'off') =>
    releaseDocsState(
      {
        works: () =>
          graph.orders.map((order) => ({ id: order.id, status: 'ready', order }) as WorkState),
      },
      { release: docs ? { docs } : {} },
    );
  const g = graphOf({ api: [], ui: ['api'], cli: [] });
  assert.deepEqual(states(g).roots, ['cli', 'ui']);
  assert.equal(states(g).status, 'missing');
  assert.equal(states(g).mode, 'advisory');
  assert.equal(states(g, 'off').status, 'off');
  const withDocs = graphOf({ api: [], ui: ['api'], cli: [], docs: ['ui'] });
  withDocs.orders[3]!.labels = ['docs'];
  assert.equal(states(withDocs).status, 'not-after-roots');
  assert.deepEqual(states(withDocs).missingRoots, ['cli']);
  withDocs.orders[3]!.dependsOn = ['ui', 'cli'];
  assert.equal(states(withDocs).status, 'pending');
  assert.match(releaseDocsLine(states(withDocs)) ?? '', /docs ещё не принята/);

  const f = fixture((p) => (p.release.docs = 'required'));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(true) });
  await assert.rejects(f.review(), (e: unknown) => {
    assert.ok(e instanceof HarnessError);
    assert.equal(e.code, 'NOT_READY');
    assert.match(e.message, /нет работы с меткой docs после корневых работ \(w\)/);
    return true;
  });
});

test('ревью 1: отказ приёмки выпуска без блокирующих находок второй проход (always) не снимает', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: verdict(false, { findings: [finding('Не проверить маршрут /media', 'note')] }),
    refuter: { result: { summary: 'нечего опровергать', verdicts: [], missed: [] } },
  });
  const r = await f.review();
  assert.equal(r.approved, false);
  assert.equal(r.passes?.status, 'ran');
  assert.equal(r.passes?.overturned, false);
});

test('ревью 1: release.docs: required держит release done и при review: advisory; advisory — предупреждение; следующий выпуск — свои корни', () => {
  const f = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  notReady(
    () =>
      releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: { app: undefined } }),
    /нет работы с меткой docs после корневых работ \(w\).*release\.docs: required/,
  );
  const g = fixture((p) => (p.release = { review: 'advisory', docs: 'advisory' }));
  ready(g.engine, graphOf({ w: [] }));
  accept(g.engine, g.base, g.head);
  const done = leadDataSchema.parse(
    releaseDone(g.engine, { summary: 'готово', heads: g.heads(), fullGates: { app: undefined } }),
  );
  assert.match(done.warning ?? '', /нет работы с меткой docs.*release\.docs: advisory/);
  // Второй выпуск: принятая в первом w не корень нового выпуска.
  const next = graphOf({ w: [], w2: [], d2: ['w2'] }, '2');
  next.orders[2]!.labels = ['docs'];
  ready(g.engine, next);
  const state = g.engine.read((v) => releaseDocsState(v, { release: { docs: 'advisory' } }));
  assert.deepEqual(state.roots, ['w2']);
  assert.equal(state.status, 'pending');
});

test('alpha.72, P9-6: источник задач без меток — работа документации названа явно --docs-work; опечатка — INVALID_INPUT', async () => {
  const f = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  // Работа d — документация после w, но метки docs у неё нет (Relay).
  ready(f.engine, graphOf({ w: [], d: ['w'] }));
  accept(f.engine, f.base, f.head);
  accept(f.engine, f.base, f.head);
  const done = (docsWorks?: string[]) =>
    releaseDone(f.engine, {
      summary: 'готово',
      heads: f.heads(),
      fullGates: { app: undefined },
      ...(docsWorks ? { docsWorks } : {}),
    });
  // Без явного названия d — корень выпуска, работы документации нет.
  notReady(() => done(), /нет работы с меткой docs после корневых работ \(d\).*--docs-work <id>/);
  const invalid = (fn: () => unknown, pattern: RegExp) =>
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof HarnessError);
      assert.equal(e.code, 'INVALID_INPUT');
      assert.match(e.message, pattern);
      return true;
    });
  invalid(() => done(['nope']), /--docs-work nope: такой работы в состоянии нет/);
  // Шаг тот же: названная работа должна быть после корней.
  notReady(() => done(['w']), /не зависит от корневых работ d/);
  const state = f.engine.read((v) =>
    releaseDocsState(v, { release: { docs: 'required' } }, { docsWorks: ['d'] }),
  );
  assert.deepEqual([state.status, state.roots, state.declared], ['done', ['w'], ['d']]);
  assert.match(releaseDocsLine(state) ?? '', /принята \(названа ведущим: d\)/);
  // review-release с тем же названием шаг не держит; без него — отказ.
  await assert.rejects(f.review(), /--docs-work <id>/);
  await assert.rejects(f.review({ docsWorks: ['nope'] }), /такой работы в состоянии нет/);
  f.scenario({ reviewer: verdict(true) });
  const r = await f.review({ docsWorks: ['d'] });
  assert.equal(r.approved, true);
  // Явное название записано в журнал ведущего (ревью LOW).
  const logged = () =>
    f.engine
      .read((v) => v.local('lead', WORKSPACE_OWNER, 'log'))!
      .entries.filter((e) => e.action === 'lead.docs-work')
      .map((e) => e.plain);
  assert.deepEqual(logged(), [
    'работа документации выпуска названа явно (review-release --docs-work): d',
  ]);
  leadDataSchema.parse(done(['d']));
  assert.equal(logged().length, 2);
  assert.match(logged()[1]!, /\(release done --docs-work\): d$/);
  // Следующий выпуск: d принята в прежнем — документацией нынешнего её не назвать.
  ready(f.engine, graphOf({ w: [], d: ['w'], x: [] }, '2'));
  invalid(
    () => f.engine.read((v) => checkDocsWorks(v, ['d'], 'release done')),
    /--docs-work d: работа принята в прежнем выпуске/,
  );
  f.engine.read((v) => checkDocsWorks(v, ['x'], 'release done'));
});

test('alpha.74, P10-7: поздняя работа исправлений, названная docs, закрывает шаг после приёмки корней; тонкое ревью выпуска проверяет документацию', async () => {
  const f = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  // Часы вперёд — и снова controller: аренда c1 истекла бы.
  const later = (e = f) => {
    e.clock.now += 60_000;
    e.engine.lead('c1');
  };
  // Выпуск: api, затем d — документация после api (связь), обе приняты.
  const first = graphOf({ api: [], d: ['api'] });
  first.orders[1]!.labels = ['docs'];
  ready(f.engine, first);
  accept(f.engine, f.base, f.head);
  later();
  accept(f.engine, f.base, f.head);
  later();
  const docs = (docsWorks?: string[]) =>
    f.engine.read((v) =>
      releaseDocsState(v, { release: { docs: 'required' } }, docsWorks ? { docsWorks } : {}),
    );
  assert.equal(docs().status, 'done');
  // Поздняя работа исправлений по ревью выпуска — без связей, новый корень.
  ready(f.engine, graphOf({ fix: [] }, '1', 'fixes'));
  accept(f.engine, f.base, f.head);
  later();
  assert.deepEqual([docs().status, docs().missingRoots], ['not-after-roots', ['fix']]);
  // Она сама правит документацию: названная docs, шаг закрыт без новой работы.
  assert.equal(docs(['fix']).status, 'done');
  // Единственная работа документации без связей — после корня по приёмке.
  const g = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  ready(g.engine, graphOf({ api: [], fix: [] }));
  accept(g.engine, g.base, g.head);
  later(g);
  const before = g.engine.read((v) =>
    releaseDocsState(v, { release: { docs: 'required' } }, { docsWorks: ['fix'] }),
  );
  assert.deepEqual([before.status, before.missingRoots], ['not-after-roots', ['api']]);
  accept(g.engine, g.base, g.head);
  const after = g.engine.read((v) =>
    releaseDocsState(v, { release: { docs: 'required' } }, { docsWorks: ['fix'] }),
  );
  assert.deepEqual([after.status, after.roots], ['done', ['api']]);
  // Принята раньше корня (та же минута — не позже) — не после него.
  const h = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  ready(h.engine, graphOf({ fix: [], api: [] }));
  accept(h.engine, h.base, h.head);
  accept(h.engine, h.base, h.head);
  assert.equal(
    h.engine.read((v) =>
      releaseDocsState(v, { release: { docs: 'required' } }, { docsWorks: ['fix'] }),
    ).status,
    'not-after-roots',
  );
  // Тонкий режим: ревью выпуска проверяет документацию; облегчённый — нет.
  const contract = async (
    mode: 'thin' | 'light',
    docsMode: 'required' | 'advisory' | 'off' = 'required',
  ) => {
    const policy = {
      ...f.policy,
      harnessMode: mode,
      release: { ...f.policy.release!, docs: docsMode },
    };
    return (await releaseContract({ engine: f.engine, policy }, 'app', f.app, f.head)).prompt;
  };
  assert.match(
    await contract('thin'),
    /Documentation check: .*including changes made by late works.* is a blocking finding; name the file\./,
  );
  assert.doesNotMatch(await contract('light'), /Documentation check/);
  // Ревью a74 M4: при release.docs advisory (умолчание) устаревшая
  // документация — замечание, не блокирующая находка; off — проверки нет.
  const advisory = await contract('thin', 'advisory');
  assert.match(
    advisory,
    /Documentation check: .* is a note, not a blocking finding \(release\.docs: advisory\)/,
  );
  assert.doesNotMatch(advisory, /is a blocking finding/);
  assert.doesNotMatch(await contract('thin', 'off'), /Documentation check/);
  for (const e of [f, g, h]) e.store.close();
});

test('ревью a74 M5: «принята позже корня» — только у работы, названной --docs-work, и только для корня своего репозитория', () => {
  const required = { release: { docs: 'required' as const } };
  const later = (e: ReturnType<typeof fixture>) => {
    e.clock.now += 60_000;
    e.engine.lead('c1');
  };
  // Работа с меткой docs без связи, принятая позже корня, — не после него:
  // метка не решение ведущего о поздней документации.
  const f = fixture((p) => (p.release = { review: 'advisory', docs: 'required' }));
  const graph = graphOf({ api: [], d: [] });
  graph.orders[1]!.labels = ['docs'];
  ready(f.engine, graph);
  accept(f.engine, f.base, f.head);
  later(f);
  accept(f.engine, f.base, f.head);
  const labelled = f.engine.read((v) => releaseDocsState(v, required));
  assert.deepEqual([labelled.status, labelled.missingRoots], ['not-after-roots', ['api']]);
  // Та же работа, названная явно, — после корня.
  assert.equal(
    f.engine.read((v) => releaseDocsState(v, required, { docsWorks: ['d'] })).status,
    'done',
  );
  // Названная работа другого репозитория корень не покрывает.
  const g = fixture((p) => {
    p.release = { review: 'advisory', docs: 'required' };
    const repos = p.repositories as Record<string, unknown>[];
    repos.push({ ...structuredClone(repos[0]), id: 'web', path: 'web' });
  });
  const two = graphOf({ api: [], fix: [] });
  two.orders[0]!.repositoryId = 'web';
  ready(g.engine, two);
  accept(g.engine, g.base, g.head);
  later(g);
  accept(g.engine, g.base, g.head);
  const other = g.engine.read((v) => releaseDocsState(v, required, { docsWorks: ['fix'] }));
  assert.deepEqual([other.status, other.missingRoots], ['not-after-roots', ['api']]);
  for (const e of [f, g]) e.store.close();
});

test('ревью 2: второй проход приёмки выпуска, изменивший своё дерево, не принимается — действует первый', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: verdict(false, { findings: [finding('Медиа не через Caddy')] }),
    refuter: {
      files: { 'deploy/Caddyfile': 'handle /media/* { reverse_proxy api:3000 }\n' },
      result: {
        summary: 'после правки маршрут есть',
        verdicts: [{ index: 0, verdict: 'refuted', basis: 'Caddyfile проксирует /media/*' }],
        missed: [],
      },
    },
  });
  const r = await f.review();
  assert.equal(r.approved, false);
  assert.equal(r.passes?.status, 'failed');
  assert.match(r.passes?.reason ?? '', /изменил своё дерево/);
  assert.equal(r.findings.length, 1);
});

test('ревью 3: отмена во время второго прохода — деревья обоих проходов убраны', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: verdict(false, { findings: [finding('Медиа не через Caddy')] }),
    refuter: { sleepMs: 5000, result: { summary: 'x', verdicts: [], missed: [] } },
  });
  const abort = new AbortController();
  // Отмена — когда второй проход действительно начался (не по таймеру: под нагрузкой первый проход
  // мог не закончиться за фиксированное время).
  const started = `${f.scenarioPath}.refuter.0.started`;
  const poll = setInterval(() => {
    if (existsSync(started)) {
      clearInterval(poll);
      abort.abort();
    }
  }, 50);
  try {
    await assert.rejects(f.review({ signal: abort.signal }));
  } finally {
    clearInterval(poll);
  }
  assert.ok(
    existsSync(`${f.scenarioPath}.refuter.0.started`),
    'отмена пришла во время второго прохода',
  );
  const trees = f
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(trees.length, 1, trees.join('\n'));
});

test('ревью B, страховка выпуска: review-release исполняет полный прогон сам, провал — находка раунда; годен только прогон из состояния под нынешним основанием; release done без него — отказ', async () => {
  // Gate unit падает на цели: review-release исполняет все gates; с alpha.84
  // провал — блокирующая находка раунда, а не отказ до ревью.
  const failing = fixture(
    (p) => (p.repositories[0].gates[0].command = [process.execPath, '-e', 'process.exit(1)']),
  );
  ready(failing.engine, graphOf({ a: [] }));
  accept(failing.engine, failing.base, failing.head);
  const red = await failing.reviewBare();
  assert.equal(red.approved, false);
  assert.deepEqual(
    red.findings.map((x) => [x.rule, x.status, x.severity]),
    [['controller-gate:unit', 'open', 'blocking']],
  );
  assert.match(
    failing.engine.read((v) =>
      fullGatesProblem(
        v,
        failing.state,
        failing.policy,
        failing.policy.repositories[0]!,
        failing.head,
        failing.engine.version,
      ),
    ) ?? '',
    /полный прогон gates app .* не прошёл: unit/,
    'release done по-прежнему держит красный прогон',
  );
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  const repo = f.policy.repositories[0]!;
  const problem = (policy = f.policy) =>
    f.engine.read((v) =>
      fullGatesProblem(v, f.state, policy, policy.repositories[0]!, f.head, f.engine.version),
    );
  // Итог, написанный руками, без записи в состоянии — не прогон.
  const forged = join(f.state, 'gates-at', 'GA-forged');
  mkdirSync(forged, { recursive: true });
  writeFileSync(
    join(forged, 'result.json'),
    JSON.stringify({
      at: new Date().toISOString(),
      data: {
        id: 'GA-forged',
        repositoryId: 'app',
        sha: f.head,
        passed: true,
        gates: [{ gate: 'unit', status: 'passed', definition: gateDigest(repo.gates[0]!) }],
      },
    }),
  );
  assert.match(problem() ?? '', /нет полного прогона gates app/);
  // review-release сам исполняет и записывает прогон; ревью идёт.
  const record = await f.reviewBare();
  assert.equal(record.kind, 'release');
  assert.equal(problem(), undefined);
  // Основание gate сменилось (окружение) — прогон устарел.
  const moved = {
    ...f.policy,
    environment: {
      inherit: [],
      secrets: {},
      ...f.policy.environment,
      values: { ...f.policy.environment?.values, NEW: '1' },
    },
  };
  assert.match(problem(moved) ?? '', /устарел: основание gate unit/);
  // Подменённый файл итога записанного прогона — не годен.
  const runs = f.engine.read((v) => v.local('gates-runs', WORKSPACE_OWNER, `app@${f.head}`)!.runs);
  const file = join(f.state, 'gates-at', runs.at(-1)!.id, 'result.json');
  writeFileSync(file, readFileSync(file, 'utf8') + ' ');
  assert.match(problem() ?? '', /не совпадает с записью состояния/);
  // release done: причина полного прогона — отказ при любом правиле ревью.
  notReady(
    () =>
      releaseDone(f.engine, {
        summary: 'готово',
        heads: f.heads(),
        fullGates: { app: 'нет полного прогона gates app' },
      }),
    /нет полного прогона gates app/,
  );
  // Ревью B2 L1: репозиторий с принятыми работами без проверки — отказ.
  notReady(
    () => releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: {} }),
    /полный прогон gates app не проверен/,
  );
  // Ревью B2 M2: цель не читается — причина с ходом при любом правиле ревью.
  const problems = f.engine.read((v) =>
    releaseGatesProblems(v, f.state, f.policy, {}, new Set(['app']), f.engine.version),
  );
  assert.match(problems.app ?? '', /не читается — полный прогон gates на ней не проверить/);
  notReady(
    () => releaseDone(f.engine, { summary: 'готово', heads: f.heads(), fullGates: problems }),
    /не читается/,
  );
});

test('A1: договор выпуска содержит постановку графа и документы-ответы владельца из закреплённого контекста; смена постановки меняет digest', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  const ctxOf = { engine: f.engine, policy: f.policy };
  const before = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.match(before.prompt, /\(c\) Briefs: none recorded/);
  assert.match(before.prompt, /\(d\) Owner answer documents: none pinned/);
  const brief =
    'Каталог чая с фото. Загрузка фото может оборваться — повтор не должен удалять снимки.';
  assert.equal(f.engine.recordBrief('g1', brief), true);
  assert.equal(f.engine.recordBrief('g1', brief), false, 'та же постановка — без записи');
  // Документ-ответ владельца в закреплённом контексте попытки.
  const pinned = (path: string, data: string) => ({
    path,
    digest: sha256(data),
    bytes: Buffer.byteLength(data),
    content: { encoding: 'utf8' as const, data },
  });
  const answer =
    '# Вопрос: адрес медиа\n\n## Вопрос\nКак отдавать медиа?\n\n## Ответ\nЧерез шлюз /media.\n';
  const question = '# Вопрос: цвет\n\n## Вопрос\nКакой цвет?\n\n## Ответ\n\n## Варианты\n- синий\n';
  const snapshot = {
    apiVersion: API_VERSION,
    sources: [
      {
        id: 'relay-a',
        kind: 'relay-task',
        version: '1',
        required: true,
        files: [pinned('documents/DOC-1.md', answer), pinned('documents/DOC-2.md', question)],
        references: [],
        digest: 'a'.repeat(64),
      },
    ],
    missing: [],
  };
  f.store.transact('run.phase', (tx) => {
    tx.putLocal('context-snapshots', WORKSPACE_OWNER, 'c'.repeat(64), snapshot);
    const a = tx.attempts()[0];
    if (a) tx.putAttempt({ ...a, contextSnapshot: 'c'.repeat(64) });
  });
  if (!f.engine.read((v) => v.attempts().length)) {
    const a = f.engine.claim('c1')!;
    f.store.transact('run.phase', (tx) =>
      tx.putAttempt({ ...tx.attempt(a.id)!, contextSnapshot: 'c'.repeat(64) }),
    );
  }
  const after = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.ok(after.prompt.includes(brief), 'постановка в договоре');
  assert.ok(after.prompt.includes('Через шлюз /media.'), 'документ-ответ в договоре');
  assert.ok(!after.prompt.includes('Какой цвет?'), 'вопрос без ответа — не ответ');
  assert.notEqual(after.digest, before.digest);
  // Новая редакция постановки — другой digest договора (раунд устаревает).
  f.engine.recordBrief('g1', brief + ' И офлайн-загрузка не роняет экран.');
  const changed = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.notEqual(changed.digest, after.digest);
  assert.match(changed.prompt, /офлайн-загрузка/);
});

test('A1 (Relay): документ-постановка из закреплённого контекста — в разделе постановок; без постановки — BRIEF_MISSING', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  const ctxOf = { engine: f.engine, policy: f.policy };
  // Ни .brief.md, ни документа-постановки: заметка BRIEF_MISSING.
  assert.match(f.engine.read((v) => briefMissingLine(v)) ?? '', /^BRIEF_MISSING: /);
  assert.match((await releaseContract(ctxOf, 'app', f.app, f.head)).prompt, /BRIEF_MISSING/);
  const pinned = (path: string, data: string) => ({
    path,
    digest: sha256(data),
    bytes: Buffer.byteLength(data),
    content: { encoding: 'utf8' as const, data },
  });
  const brief = '# Каталог чая\n\nЗагрузка фото, оборвавшаяся посреди, не должна удалять снимки.\n';
  const other = '# Заметки дизайнера\n\nЦвета.\n';
  const provenance = JSON.stringify({
    documents: [
      { id: 'DOC-1', key: 'DOC-1', name: 'Исходная постановка', included: 'full', required: true },
      { id: 'DOC-2', key: 'DOC-2', name: 'Заметки', included: 'full', required: false },
    ],
  });
  const snapshot = {
    apiVersion: API_VERSION,
    sources: [
      {
        id: 'relay-a',
        kind: 'relay-task',
        version: '1',
        required: true,
        files: [pinned('documents/DOC-1.md', brief), pinned('documents/DOC-2.md', other)],
        references: [pinned('references/provenance.json', provenance)],
        digest: 'a'.repeat(64),
      },
    ],
    missing: [],
  };
  const a = f.engine.claim('c1')!;
  f.store.transact('run.phase', (tx) => {
    tx.putLocal('context-snapshots', WORKSPACE_OWNER, 'c'.repeat(64), snapshot);
    tx.putAttempt({ ...tx.attempt(a.id)!, contextSnapshot: 'c'.repeat(64) });
  });
  assert.equal(
    f.engine.read((v) => briefMissingLine(v)),
    undefined,
  );
  const contract = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.match(contract.prompt, /\(c\) Briefs of the release[\s\S]*relay-a\/documents\/DOC-1\.md/);
  assert.ok(contract.prompt.includes('не должна удалять снимки'));
  assert.ok(
    !contract.prompt.includes('Заметки дизайнера'),
    'необязательный документ — не постановка',
  );
  assert.doesNotMatch(contract.prompt, /BRIEF_MISSING/);
});

test('ревью A1 M2, L2: большая постановка обрезается в своём пределе — топология и её проверка в запросе целиком; правка за обрезкой меняет digest', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  const ctxOf = { engine: f.engine, policy: f.policy };
  const big = 'Сценарий. '.repeat(70_000);
  f.engine.recordBrief('g1', big + 'конец A');
  const one = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.match(one.prompt, /\[обрезано: \d+ символов\]/);
  assert.ok(one.prompt.length < RELEASE_CONTRACT_LIMIT + 1000);
  assert.ok(one.prompt.includes('--- deploy/Caddyfile\n' + CADDY), 'топология целиком');
  assert.match(one.prompt, /Topology check: compare the production routing/);
  assert.match(one.prompt, /\(f\) The diff base\.\.head follows\.$/);
  // Правка за пределом обрезки и записи (512 KiB) — другой digest договора.
  f.engine.recordBrief('g1', big + 'конец B');
  const two = await releaseContract(ctxOf, 'app', f.app, f.head);
  assert.notEqual(two.digest, one.digest);
});

test('ревью final M3 (alpha.84): провал gate в review-release по виду — код: находка раунда (исправить код); только инструмент: отказ без раунда (D8); код и инструмент: находки; отмена — отказ (повторить, без записи)', async () => {
  const refusal = async (
    patch: (p: Record<string, any>) => void,
    input: (f: ReturnType<typeof fixture>) => ReleaseReviewInput = () => ({}),
  ) => {
    const f = fixture(patch);
    ready(f.engine, graphOf({ a: [] }));
    accept(f.engine, f.base, f.head);
    let message = '';
    const record = await f.reviewBare(input(f)).catch((e: unknown) => {
      assert.ok(e instanceof HarnessError && e.code === 'NOT_READY', String(e));
      message = e.message;
      return undefined;
    });
    const runs = f.engine.read(
      (v) => v.local('gates-runs', WORKSPACE_OWNER, `app@${f.head}`)?.runs,
    );
    const gate = record?.findings.find((x) => x.rule === 'controller-gate:unit');
    return { message, runs, record, gate };
  };
  const code = await refusal(
    (p) => (p.repositories[0].gates[0].command = [process.execPath, '-e', 'process.exit(1)']),
  );
  assert.equal(code.record?.approved, false);
  assert.equal(code.gate?.path, 'gate:unit');
  assert.match(
    code.gate?.message ?? '',
    /^Gate unit failed in the full gates run \S+ on the release head [0-9a-f]{12} \(exit 1\)/,
  );
  assert.match(code.gate?.message ?? '', /Fix the code so that the gate passes/);
  assert.doesNotMatch(code.gate?.message ?? '', /environment or tool failure/);
  // Решение D8: каждый провал — окружение или инструмент — отказ, раунда нет.
  const tool = await refusal(
    (p) => (p.repositories[0].gates[0].command = ['sh', '-c', 'harness-no-such-tool-xyz --run']),
  );
  assert.equal(tool.record, undefined, 'раунд не записан');
  assert.match(
    tool.message,
    /не прошёл только по окружению или инструменту \(unit: [a-z-]+\).*раунд ревью не записан/,
    tool.message,
  );
  // Провал кода рядом с провалом инструмента — находки раунда, как прежде.
  const mixed = await refusal((p) => {
    const gates = p.repositories[0].gates as Record<string, unknown>[];
    const unit = gates[0]!;
    gates.push({
      ...structuredClone(unit),
      id: 'lint',
      command: ['sh', '-c', 'harness-no-such-tool-xyz --run'],
    });
    unit.command = [process.execPath, '-e', 'process.exit(1)'];
  });
  assert.equal(mixed.record?.approved, false, mixed.message);
  const lint = mixed.record?.findings.find((x) => x.rule === 'controller-gate:lint');
  assert.match(lint?.message ?? '', /environment or tool failure \([a-z-]+\)/, lint?.message);
  assert.match(lint?.message ?? '', /fix the environment or the gate definition/);
  assert.doesNotMatch(lint?.message ?? '', /Fix the code/);
  assert.match(mixed.gate?.message ?? '', /Fix the code so that the gate passes/);
  const abort = new AbortController();
  setTimeout(() => abort.abort(new Error('отменено')), 400);
  const cancelled = await refusal(
    (p) =>
      (p.repositories[0].gates[0].command = [
        process.execPath,
        '-e',
        'setTimeout(() => {}, 20000)',
      ]),
    () => ({ signal: abort.signal }),
  );
  assert.match(cancelled.message, /прерван .* это не провал кода: повторите review-release/);
  assert.equal(cancelled.runs, undefined, 'прерванный прогон не записан');
});

// alpha.82 (P16a-3): первый раунд ревью выпуска — два независимых первых
// прохода: находки объединены, одобрение — только у обоих; следующие раунды —
// один проход.
test('alpha.82: первый раунд ревью выпуска — два независимых первых прохода, находка любого держит; раунд 2 — один', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [verdict(true), verdict(false, { findings: [finding('prod.env без MEDIA_URL')] })],
  });
  const r1 = await f.review();
  assert.equal(fixtureCalls(f.scenarioPath, 'codex', 'reviewer'), 2, 'два первых прохода');
  assert.equal(r1.approved, false, 'отказ одного прохода держит раунд');
  assert.deepEqual(
    r1.findings.map((x) => x.message),
    ['prod.env без MEDIA_URL'],
    'находка второго прохода в итоге',
  );
  assert.equal(r1.independent?.count, 2, 'запись независимых проходов');
  assert.equal(r1.independent?.used, 2, 'оба ответа вошли в итог');
  assert.deepEqual([...(r1.independent?.approved ?? [])].sort(), [false, true], 'вердикты обоих');
  assert.equal(codeReviewRecordSchema.safeParse(r1).success, true, 'запись по схеме');
  assert.equal(r1.delta, undefined, 'у первого раунда нет раздела изменений');

  const blocking = r1.findings[0]!;
  const fixed = f.commit({ 'deploy/prod.env': 'MEDIA_URL=https://example.com/media\n' }, 'fix');
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({
    reviewer: {
      ...verdict(true, {
        previous: [{ id: blocking.id, status: 'closed', basis: 'MEDIA_URL в prod.env' }],
      }),
      recordPrompt: true,
    },
  });
  const r2 = await f.review();
  assert.equal(fixtureCalls(f.scenarioPath, 'codex', 'reviewer'), 3, 'раунд 2 — один проход');
  assert.equal(r2.round, 2, 'второй раунд');
  assert.equal(r2.approved, true, 'раунд 2 одобрен');
  assert.equal(r2.independent, undefined, 'раунд 2 без независимых проходов');
  // alpha.82 (P16a-1): изменения с прошлого раунда — своим разделом с проверкой «новое — везде».
  assert.deepEqual(r2.delta && { from: r2.delta.from, files: r2.delta.files }, {
    from: f.head,
    files: 1,
  });
  const prompt = recordedPrompt(f.scenarioPath, 'reviewer', 2);
  assert.match(prompt, /CHANGES SINCE THE PREVIOUS RELEASE REVIEW ROUND \(round 1 reviewed/);
  assert.match(prompt, /New-setting check: .*\.env\.example/);
  assert.match(prompt, /Files changed since the previous round: \["deploy\/prod\.env"\]/);
  assert.match(prompt, /\+MEDIA_URL=https:\/\/example\.com\/media/);
  assert.match(
    prompt,
    /closed only when the defect it describes is gone everywhere in the release it applies/,
  );
});

test('alpha.82: releaseFirstPasses: 1 — прежний один проход; второй ответ вне схемы — итог по первому с причиной', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off', releaseFirstPasses: 1 }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(true) });
  const r = await f.review();
  assert.equal(fixtureCalls(f.scenarioPath, 'codex', 'reviewer'), 1, 'один первый проход');
  assert.equal(r.independent, undefined, 'без записи независимых проходов');

  const g = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(g.engine, graphOf({ w: [] }));
  accept(g.engine, g.base, g.head);
  g.scenario({ reviewer: [verdict(true), { result: { approved: 'да' } }] });
  const r2 = await g.review();
  assert.equal(fixtureCalls(g.scenarioPath, 'codex', 'reviewer'), 2, 'оба вызова сделаны');
  assert.equal(r2.approved, true, 'итог по валидному ответу');
  assert.equal(r2.independent?.used, 1, 'вошёл один ответ');
  assert.match(r2.independent?.reason ?? '', /вне схемы/, 'причина записана');
});

test('alpha.82: два первых прохода и второй проход always — опровержение видит объединённые находки', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [
      verdict(false, { findings: [finding('Медиа не через Caddy')] }),
      verdict(false, {
        findings: [{ ...finding('prod.env без MEDIA_URL'), path: 'deploy/prod.env' }],
      }),
    ],
    refuter: {
      recordPrompt: true,
      result: { summary: 'обе верны', verdicts: [], missed: [] },
    },
  });
  const r = await f.review();
  assert.equal(r.approved, false, 'обе находки подтверждены');
  assert.deepEqual(
    r.findings.map((x) => x.message).sort(),
    ['prod.env без MEDIA_URL', 'Медиа не через Caddy'],
    'объединение находок',
  );
  assert.equal(r.passes?.first, 2, 'второй проход получил обе блокирующие');
  assert.equal(r.independent?.added, 1, 'одна находка — только у второго ответа');
  const refute = recordedPrompt(f.scenarioPath, 'refuter', 0);
  assert.ok(
    refute.includes('Медиа не через Caddy') && refute.includes('prod.env без MEDIA_URL'),
    'обе находки в запросе опровержения',
  );
});

// Ревью a82 M2: та же находка у двух проходов с разной оценкой — блокирующая.
test('ревью a82 M2: одинаковая находка заметкой у одного прохода и блокирующей у другого — в итоге блокирующая', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [
      verdict(true, { findings: [finding('prod.env без MEDIA_URL', 'note')] }),
      verdict(false, { findings: [finding('prod.env без MEDIA_URL')] }),
    ],
  });
  const r = await f.review();
  assert.equal(r.findings.length, 1, 'одна находка, не две');
  assert.equal(r.findings[0]?.severity, 'blocking', 'оценка — более строгая');
  assert.equal(r.approved, false, 'блокирующая держит раунд');
});

// alpha.83: второй первый проход — свой угол (чек-лист договора и классы
// дефектов), первый — прежний запрос; один дефект обоих проходов — одна
// находка с более строгой оценкой.
test('alpha.83: второй первый проход — другой запрос; одинаковый дефект двух проходов (путь и правило) — одна блокирующая находка', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [
      verdict(true, {
        findings: [
          { ...finding('user_settings: второй INSERT падает', 'note'), rule: 'unique', line: 4 },
        ],
      }),
      verdict(false, {
        findings: [
          {
            ...finding('singleton user_settings: второй INSERT конфликтует'),
            rule: 'unique',
            line: 6,
          },
        ],
      }),
    ],
  });
  const r = await f.review();
  assert.equal(r.findings.length, 1, 'один дефект — одна находка');
  assert.equal(r.findings[0]?.severity, 'blocking', 'оценка — более строгая');
  assert.match(
    r.findings[0]?.message ?? '',
    /конфликтует\nAlso reported by the other pass: user_settings: второй INSERT падает$/,
    'исправляющий видит оба описания',
  );
  assert.equal(r.approved, false);
  const dir = dirname(r.artifact);
  const first = readFileSync(join(dir, 'prompt.txt'), 'utf8');
  const second = readFileSync(join(dir, 'second', 'prompt.txt'), 'utf8');
  assert.doesNotMatch(first, /Your angle in this independent pass/, 'первый — прежний запрос');
  assert.match(second, /Your angle in this independent pass: a checklist/);
  assert.match(second, /secure context/);
  assert.equal(second.replace(SECOND_FIRST_PASS_TEXT + '\n\n', ''), first, 'остальное — то же');
});

// alpha.84 (B3): тот же путь, строки рядом, разный текст — один дефект (было:
// ревью alpha.83 S2 — два); оба текста и оба правила остаются.
test('alpha.84: находки в строках 10 и 12 об одном дефекте (общие слова) — одна находка с обоими текстами', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [
      verdict(false, {
        findings: [{ ...finding('форма входа пишет токен в журнал'), rule: 'security', line: 10 }],
      }),
      verdict(false, {
        findings: [{ ...finding('токен формы входа виден в журнале'), rule: 'logging', line: 12 }],
      }),
    ],
  });
  const r = await f.review();
  assert.equal(r.findings.length, 1, 'одно место — одна находка');
  assert.equal(r.independent?.added, 0);
  // Какой ответ первый — порядок запуска проходов: проверка без порядка.
  assert.deepEqual(
    r.findings[0]?.rule?.split(' + ').sort(),
    ['logging', 'security'],
    'оба правила',
  );
  const [one, two] = (r.findings[0]?.message ?? '').split('\nAlso reported by the other pass: ');
  assert.deepEqual(
    [one, two].sort(),
    ['форма входа пишет токен в журнал', 'токен формы входа виден в журнале'].sort(),
  );
});

// Ревью a83: общее правило одного файла далеко друг от друга — два дефекта.
test('alpha.83: два разных дефекта с общим правилом в одном файле далеко друг от друга — две находки', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [
      verdict(false, {
        findings: [{ ...finding('токен пишется в журнал'), rule: 'correctness', line: 5 }],
      }),
      verdict(false, {
        findings: [
          { ...finding('очистка сессий гонится с входом'), rule: 'correctness', line: 90 },
        ],
      }),
    ],
  });
  const r = await f.review();
  assert.equal(r.findings.length, 2, 'два дефекта — две находки');
  assert.equal(r.independent?.added, 1);
});

// alpha.83: статическая пропущенная находка второго прохода (без исполненной
// команды) одобрение обоих первых проходов не снимает — заметка; исполненная
// снимает, и сводка раунда — причина отказа, а не сводка одобрения.
test('alpha.83: refute — статическая пропущенная находка против одобрения — заметка; исполненная — отказ со своей причиной', async () => {
  const missed = (command: string | null) => ({
    message: 'crypto.randomUUID по HTTP в локальной сети',
    path: 'web/id.ts',
    line: 3,
    rule: 'secure-context',
    evidence: 'crypto.randomUUID()',
    command,
  });
  const run = async (command: string | null) => {
    const f = fixture();
    ready(f.engine, graphOf({ w: [] }));
    accept(f.engine, f.base, f.head);
    f.scenario({
      reviewer: [
        verdict(true, { summary: 'No blocking findings established' }),
        verdict(true, { summary: 'No blocking findings established' }),
      ],
      refuter: { result: { summary: 'пропущено', verdicts: [], missed: [missed(command)] } },
    });
    return f.review();
  };
  const advisory = await run(null);
  assert.equal(advisory.approved, true, advisory.summary);
  assert.equal(advisory.passes?.advisory, 1);
  assert.equal(advisory.passes?.missed, 0);
  assert.equal(advisory.findings[0]?.severity, 'note');
  const rejected = await run('grep -n randomUUID web/id.ts');
  assert.equal(rejected.approved, false);
  assert.equal(rejected.passes?.missed, 1);
  assert.doesNotMatch(rejected.summary, /No blocking findings/, 'не сводка одобрения');
  assert.match(rejected.summary, /web\/id\.ts:3: crypto\.randomUUID по HTTP/);
});

// alpha.84: поток pair — у работ не было gates и ревью сдачи. Запрос ревью
// выпуска это говорит и называет классы дефектов ревью сдачи; второй проход
// строгий всегда (статическая пропущенная находка против одобрения —
// блокирующая, как у ревью сдачи).
test('alpha.84: pair — запрос ревью выпуска без «работы прошли ревью», с классами ревью сдачи; второй проход строгий всегда (без меток)', async () => {
  const missed = {
    message: 'upload accepted without checking the file type',
    path: 'src/media.js',
    line: 1,
    rule: 'untrusted-input',
    evidence: 'no type check',
    command: null,
  };
  const run = async (labels?: string[], flow: 'pair' | 'solo' = 'pair') => {
    const f = fixture((p) => {
      p.harnessMode = 'thin';
      p.thinFlow = flow;
    });
    const g = graphOf({ w: [] });
    if (labels) (g.orders[0] as { labels?: string[] }).labels = labels;
    ready(f.engine, g);
    const a = f.engine.claim('c1')!;
    f.engine.phase(a.id, a.token, 'running', { baseSha: f.base });
    f.engine.phase(a.id, a.token, 'verifying', { candidateSha: f.head });
    f.engine.phase(a.id, a.token, 'integrating', { integrationSha: f.head });
    if (flow === 'solo')
      for (const kind of ['test', 'review'] as const)
        f.engine.evidence(a.id, a.token, {
          kind,
          phase: 'integration',
          sha: f.head,
          gate: kind === 'test' ? 'unit' : 'independent-review',
          passed: true,
          command: ['x'],
          exitCode: 0,
          log: '',
          digest: digestOf(kind),
          summary: 'ok',
          ...(kind === 'review' ? { findings: [] } : {}),
        });
    f.engine.finish(a.id, a.token, f.head);
    f.scenario({
      reviewer: [
        { ...verdict(true, { summary: 'No blocking findings established' }), recordPrompt: true },
        verdict(true, { summary: 'No blocking findings established' }),
      ],
      refuter: { result: { summary: 'пропущено', verdicts: [], missed: [missed] } },
    });
    const record = await f.review();
    return { record, prompt: recordedPrompt(f.scenarioPath, 'reviewer', 0) };
  };
  const plain = await run();
  assert.match(plain.prompt, /Pair flow: the works of this release had no gates and no review/);
  assert.match(plain.prompt, /tests weakened so that they pass without proving the behaviour/);
  assert.match(plain.prompt, /fall back to standard ports, default hosts or default services/);
  assert.match(plain.prompt, /untrusted input accepted without decoding or validating/);
  assert.doesNotMatch(plain.prompt, /Every work already passed its own gates/);
  // Решение владельца: у поручений драйвера pair меток нет — строгий второй
  // проход без меток, статическая пропущенная находка блокирует.
  assert.equal(plain.record.approved, false, 'работа pair без меток: строгий второй проход');
  assert.equal(plain.record.passes?.missed, 1);
  // solo: запрос прежний, второй проход ревью выпуска не строгий и с меткой.
  const solo = await run(['auth'], 'solo');
  assert.match(
    solo.prompt,
    /Every work already passed its own gates and per-attempt review; your job is/,
  );
  assert.doesNotMatch(solo.prompt, /Pair flow/);
  assert.equal(solo.record.approved, true);
});

// alpha.84 (A4, D2): полный прогон gates и первые проходы — одновременно на
// одном коммите. Gate ждёт начала прохода reviewer, reviewer — начала gate:
// последовательный порядок не дождался бы ни одного из них.
test('alpha.84: полный прогон gates идёт одновременно с проходами reviewer; стена раунда — не сумма', async () => {
  const g = fixture((p) => (p.review.passes = { release: 'off' }));
  const held = g.scenarioPath + '.gate-started';
  const reviewerStarted = g.scenarioPath + '.reviewer.0.started';
  // Gate пишет свою метку и ждёт начала reviewer (не дождался — провал);
  // политика fixture — тот же объект, что у review-release.
  g.policy.repositories[0]!.gates[0]!.command[2] = `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(held)}, '');
const end = Date.now() + 30000;
const tick = () => {
  if (fs.existsSync(${JSON.stringify(reviewerStarted)})) {
    ${junit('<testcase classname="app" name="ok"/>')};
    process.exit(0);
  }
  if (Date.now() > end) process.exit(1);
  setTimeout(tick, 20);
};
tick();`;
  ready(g.engine, graphOf({ a: [] }));
  accept(g.engine, g.base, g.head);
  // Шаг reviewer держится, пока gate не начался (`holdUntil`).
  g.scenario({ reviewer: { ...verdict(true), holdUntil: held, recordPrompt: true } });
  const r = await g.review();
  assert.equal(r.approved, true, r.summary);
  assert.ok(r.gatesRun, 'прогон этого раунда записан');
  assert.equal(r.gatesRun.passed, true);
  assert.equal(r.gates?.id, r.gatesRun.id, 'evidence раунда — этот прогон');
  assert.ok(
    r.gatesRun.wallMs < r.gatesRun.durationMs + r.gatesRun.reviewMs,
    `стена ${r.gatesRun.wallMs} < gates ${r.gatesRun.durationMs} + ревью ${r.gatesRun.reviewMs}`,
  );
  assert.match(
    recordedPrompt(g.scenarioPath, 'reviewer', 0),
    /runs the full gates of this repository on head in parallel with this review/,
  );
  // Годный прогон уже есть — второй вызов на том же head его не повторяет.
  const again = await g.review();
  assert.equal(again.id, r.id, 'прежний одобренный раунд');
});

// alpha.84 (D2): красный gate — находка того же раунда рядом с находками
// reviewer; следующий раунд с зелёным gate закрывает её сам controller.
test('alpha.84: красный gate — блокирующая находка раунда; зелёный в следующем раунде — закрыта controller, reviewer её не называет', async () => {
  const f = fixture((p) => {
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      `if (!require('fs').existsSync('FIXED')) { console.error('expected FIXED'); process.exit(1); } ${junit('<testcase classname="app" name="ok"/>')}`,
    ];
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: [verdict(false, { findings: [finding('Медиа не через Caddy')] }), verdict(true)],
  });
  const r1 = await f.review();
  assert.equal(fixtureCalls(f.scenarioPath, 'codex', 'reviewer'), 2, 'ревью шло, не отказ до него');
  assert.equal(r1.approved, false);
  assert.deepEqual(r1.findings.map((x) => x.rule ?? null).sort(), ['controller-gate:unit', null]);
  assert.equal(r1.gatesRun?.passed, false);
  assert.match(r1.summary, /controller: controller-gate:unit/);
  const gateFinding = r1.findings.find((x) => x.rule === 'controller-gate:unit')!;
  const reviewerFinding = r1.findings.find((x) => !x.rule)!;

  const fixed = f.commit({ FIXED: '1\n' }, 'fix');
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({
    reviewer: {
      ...verdict(true, {
        previous: [{ id: reviewerFinding.id, status: 'closed', basis: 'маршрут в Caddyfile' }],
      }),
      recordPrompt: true,
    },
  });
  const r2 = await f.review();
  assert.equal(r2.approved, true, r2.summary);
  const closed = r2.findings.find((x) => x.id === gateFinding.id)!;
  assert.equal(closed.status, 'closed');
  assert.match(closed.basis ?? '', /^controller: gate passed/);
  const prompt = recordedPrompt(f.scenarioPath, 'reviewer', 2);
  assert.ok(!prompt.includes(gateFinding.id), 'находку controller reviewer не видит в прежних');
  assert.ok(prompt.includes(reviewerFinding.id));
});

// alpha.84 (A4): прерванный прогон останавливает и проходы — раунд не
// записан, деревья убраны.
test('alpha.84: прерванный прогон gates останавливает проходы reviewer; раунда нет, деревьев нет', async () => {
  const f = fixture((p) => {
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = [process.execPath, '-e', 'setTimeout(() => {}, 60000)'];
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: { ...verdict(true), holdUntil: f.scenarioPath + '.never' } });
  const abort = new AbortController();
  const started = `${f.scenarioPath}.reviewer.0.started`;
  const poll = setInterval(() => {
    if (existsSync(started)) {
      clearInterval(poll);
      abort.abort(new Error('отменено'));
    }
  }, 50);
  try {
    await assert.rejects(
      f.review({ signal: abort.signal }),
      (e: unknown) =>
        e instanceof HarnessError &&
        e.code === 'NOT_READY' &&
        /прерван .* это не провал кода/.test(e.message),
    );
  } finally {
    clearInterval(poll);
  }
  assert.equal(
    f.engine.read((v) => v.locals('code-reviews', WORKSPACE_OWNER).length),
    0,
    'раунд не записан',
  );
  const trees = f
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(trees.length, 1, trees.join('\n'));
});

// Решение D8: прогон, где каждый провал — окружение или инструмент, сразу
// останавливает проходы reviewer: раунд не тратится и не ждёт reviewer.
test('alpha.84 review (D8): провал gates только по окружению останавливает проходы; раунда нет', async () => {
  const f = fixture((p) => {
    p.review.passes = { release: 'off' };
    p.repositories[0].gates[0].command = ['sh', '-c', 'harness-no-such-tool-xyz --run'];
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: { ...verdict(true), holdUntil: f.scenarioPath + '.never' } });
  const started = Date.now();
  await assert.rejects(
    f.review(),
    (e: unknown) =>
      e instanceof HarnessError &&
      e.code === 'NOT_READY' &&
      /только по окружению или инструменту/.test(e.message),
  );
  assert.ok(Date.now() - started < 60_000, 'проходы не дождались reviewer');
  assert.equal(
    f.engine.read((v) => v.locals('code-reviews', WORKSPACE_OWNER).length),
    0,
    'раунд не записан',
  );
});

// alpha.84 (B4): переменная, добавленная изменениями раунда в пример
// окружения, но не в генератор окружения (место того же семейства), —
// блокирующая находка без вызова модели; добавили — controller закрывает.
test('alpha.84: сверка настроек раунда 2+ — пропуск переменной в месте семейства — находка controller; исправление закрывает её', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  const keys = 'API_URL=http://api\nMEDIA_URL=http://media\nSESSION_TTL=60\nUPLOAD_LIMIT=5\n';
  const base2 = f.commit(
    {
      'apps/console/.env.example': keys,
      'scripts/worktrees/environment.mjs':
        'export const consoleApp = { API_URL: port(1), MEDIA_URL: port(2), SESSION_TTL: 60, UPLOAD_LIMIT: 5 };\n',
      'README.md': 'Set API_URL.\n',
    },
    'settings',
  );
  f.git('update-ref', f.targetRef, base2);
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, base2);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.equal(r1.approved, true, r1.summary);

  const added = f.commit(
    {
      'apps/console/.env.example': keys + 'INTERNAL_API_URL=http://api:3000\n',
      // alpha.85: настройку читает код продукта — иначе она не находка.
      'apps/console/src/api.js': 'module.exports = process.env.INTERNAL_API_URL;\n',
    },
    'internal url',
  );
  f.git('update-ref', f.targetRef, added);
  f.scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
  const r2 = await f.review();
  assert.equal(r2.approved, false, 'пропуск держит раунд при одобрении reviewer');
  const miss = r2.findings.filter((x) => x.rule?.startsWith('controller-setting:'));
  assert.deepEqual(
    miss.map((x) => [x.rule, x.path, x.severity]),
    [['controller-setting:INTERNAL_API_URL', 'scripts/worktrees/environment.mjs', 'blocking']],
    'README (1 из 4) — не место семейства',
  );
  assert.match(
    recordedPrompt(f.scenarioPath, 'reviewer', 2),
    /Mechanical setting check by the controller .*INTERNAL_API_URL/,
  );

  const fixed = f.commit(
    {
      'scripts/worktrees/environment.mjs':
        'export const consoleApp = { API_URL: port(1), MEDIA_URL: port(2), SESSION_TTL: 60, UPLOAD_LIMIT: 5, INTERNAL_API_URL: port(3) };\n',
    },
    'generator',
  );
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({ reviewer: verdict(true) });
  const r3 = await f.review();
  assert.equal(r3.approved, true, r3.summary);
  const closed = r3.findings.find((x) => x.id === miss[0]!.id)!;
  assert.equal(closed.status, 'closed');
  assert.match(closed.basis ?? '', /^controller: INTERNAL_API_URL is present in/);
});

test('alpha.84: классы дефектов ревью сдачи — в запросе каждого прохода ревью выпуска', async () => {
  const f = fixture((p) => (p.review.passes = { release: 'off' }));
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
  await f.review();
  for (const n of [0, 1]) {
    const prompt = recordedPrompt(f.scenarioPath, 'reviewer', n);
    assert.match(prompt, /tests weakened so that they pass without proving the behaviour/);
    assert.match(prompt, /fall back to standard ports, default hosts or default services/);
    assert.match(prompt, /untrusted input accepted without decoding or validating/);
  }
});

test('alpha.84: pair — release.maxRounds выше maxAttempts * 2 достижим: раунды ревью выпуска не обрываются ATTEMPTS_EXHAUSTED', async () => {
  const f = fixture((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'pair';
    p.maxAttempts = 1;
    p.release = { review: 'required', maxRounds: 3 };
    p.review.passes = { release: 'off' };
  });
  ready(f.engine, graphOf({ w: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(false, { findings: [finding('Медиа не через Caddy')] }) });
  const rounds: number[] = [];
  for (let i = 0; i < 3; i++) rounds.push((await f.review()).round);
  assert.deepEqual(rounds, [1, 2, 3], 'раунд 3 из release.maxRounds 3 при maxAttempts 1');
  // Сверх предела без продолжения владельца — прежний отказ.
  await assert.rejects(f.review(), (e: unknown) => {
    assert.ok(e instanceof HarnessError, String(e));
    assert.equal(e.code, 'ATTEMPTS_EXHAUSTED');
    return true;
  });
});
