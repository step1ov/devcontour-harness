/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.86, трек B: что говорят ревью выпуска и запрос исправлений.
 * B1 — правило «настройку — во все места» без безусловных compose и файлов
 * выкладки, защищённые пути в запросах потока agent; B2 — сверка настроек не
 * указывает на `.harness/**` и защищённые пути, окружение gates без
 * настройки — одна находка у файла выпуска, который её читает; B3 — находки
 * одной причины (идентификатор, введённый выпуском) считаются и уходят
 * одной находкой. Сквозной случай — по раунду 3 пилота: новая настройка,
 * находка turbo.json, молчаливое умолчание, рамки, две находки сверки о
 * файлах harness и два gate, называющие настройку.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { codeReviewRecordSchema, digestOf, type CodeReviewRecord } from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease } from '../src/control/review-release.ts';
import { SECOND_FIRST_PASS_TEXT } from '../src/control/review-code.ts';
import { RELEASE_FIX_SETTING_TEXT } from '../src/thin/prompt.ts';
import {
  answerMessage,
  firstPrompt,
  fixMessage,
  protectedPathsText,
} from '../src/control/agent.ts';
import { roundBalance } from '../src/control/pair.ts';
import {
  GATES_ENVIRONMENT_TEXT,
  guardedSettingPlace,
  settingMissEnvironment,
  settingMissMessage,
  settingMissOpen,
  settingMissSource,
  settingMisses,
} from '../src/control/setting-check.ts';
import {
  findingIdentifiers,
  groupedBlocking,
  introducedIdentifiers,
  rootCauseGroups,
} from '../src/control/root-cause.ts';
import { engineOf, graphOf, policyOf, ready } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { verdict } from './review-fixture.ts';

const KEY = 'TEA_PHOTO_S3_ENDPOINT';
const FAMILY = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'DATABASE_URL'];
const env = (keys: string[]) => keys.map((k) => `${k}=x`).join('\n') + '\n';
const composeOf = (keys: string[], extra = '') =>
  'services:\n  backend:\n    environment:\n' +
  keys.map((k) => `      ${k}: \${${k}}\n`).join('') +
  extra;
const PROTECTED = ['.github/', '.harness/', 'scripts/worktrees/'];

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-b-')));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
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
  const commit = (files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) git('rm', '-q', file);
      else {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'c', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  return { root, commit, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Дерево до раунда: семейство S3 в примере окружения, compose, harness, генераторе, документе. */
const settingsTree = () => ({
  'infra/dokploy/.env.example': env(FAMILY),
  'docker-compose.yml': composeOf(FAMILY),
  '.harness/compose.acceptance.yml': composeOf(FAMILY),
  '.harness/policy.json': JSON.stringify({
    environment: Object.fromEntries(FAMILY.map((k) => [k, 'x'])),
  }),
  'scripts/worktrees/environment.mjs': `export const backend = { ${FAMILY.map((k) => `${k}: 1`).join(', ')} };\n`,
  'docs/setup.md': FAMILY.join(', ') + '\n',
  // Код продукта читает часть семейства: не место семейства.
  'apps/backend/src/storage.config.ts': FAMILY.slice(0, 2)
    .map((k) => `export const ${k.toLowerCase()} = process.env.${k};\n`)
    .join(''),
});

/** Изменения раунда: новая настройка в примере, production compose и коде продукта. */
const settingChange = () => ({
  'infra/dokploy/.env.example': env([...FAMILY, KEY]),
  'docker-compose.yml': composeOf(FAMILY, `      ${KEY}: \${${KEY}:-http://minio:9000}\n`),
  'apps/backend/src/tea-photo-storage.config.ts': `export const endpoint = process.env.${KEY};\n`,
});

test('alpha.86 B1: правило настройки — только места, которые выпуск вправе менять; запретные и защищённые не правятся', () => {
  assert.doesNotMatch(
    RELEASE_FIX_SETTING_TEXT,
    /the environment example, the compose and deploy files/,
  );
  assert.match(RELEASE_FIX_SETTING_TEXT, /compose or deploy files only where the brief allows/);
  assert.match(RELEASE_FIX_SETTING_TEXT, /Never edit a place that the brief forbids/);
  assert.match(
    RELEASE_FIX_SETTING_TEXT,
    /protected path \(the harness configuration under \.harness\/ included\)/,
  );
  assert.match(RELEASE_FIX_SETTING_TEXT, /optional with a safe default/);
  assert.doesNotMatch(SECOND_FIRST_PASS_TEXT, /\(environment examples, compose and deploy files,/);
  assert.match(
    SECOND_FIRST_PASS_TEXT,
    /compose and deploy files where the briefs allow changing them/,
  );
  assert.match(
    SECOND_FIRST_PASS_TEXT,
    /protected path such as the harness configuration \(\.harness\/\) are not places to update/,
  );
});

test('alpha.86 B1: первый запрос, сообщение исправлений и ответ владельца несут защищённые пути рядом с рамками', () => {
  const brief = '# Tea photos\n\n## Не трогать\n- инфраструктуру выкладки\n';
  const repo = {
    id: 'app',
    gates: [{ id: 'unit', kind: 'test', command: ['pnpm', 'test'] }],
    protectedPaths: PROTECTED,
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
  const list = protectedPathsText(PROTECTED);
  assert.match(list, /^Protected paths of this repository \(policy\): never edit them/);
  assert.match(list, /\n- \.harness\/\n- scripts\/worktrees\/$/);
  for (const [name, text] of [
    ['first', first],
    ['fix', fixMessage(record, brief, { protectedPaths: PROTECTED })],
    ['continued', fixMessage(record, brief, { continued: true, protectedPaths: PROTECTED })],
    ['answer', answerMessage('Grid?', 'Grid', brief, PROTECTED)],
  ] as const) {
    assert.ok(text.includes(list), `${name}: ${text}`);
    // Рядом с рамками: после «Frame conditions found in the brief».
    assert.ok(text.indexOf(list) > text.indexOf('Frame conditions found in the brief'), name);
  }
  // Пустой список — раздела нет.
  assert.equal(protectedPathsText([]), '');
  assert.ok(!fixMessage(record, brief).includes('Protected paths'));
});

test('alpha.86 B2: сверка настроек не указывает на .harness и защищённые пути; окружение gates без настройки — одна находка у файла выпуска', async () => {
  const r = repo();
  try {
    const from = r.commit(settingsTree());
    const head = r.commit(settingChange());
    // Без политики защищённых путей генератор — место, .harness — нет.
    const plain = await settingMisses(r.root, from, head);
    assert.deepEqual(
      plain.filter((m) => !m.environment).map((m) => m.place),
      ['docs/setup.md', 'scripts/worktrees/environment.mjs'],
    );
    const misses = await settingMisses(r.root, from, head, {
      protectedPaths: PROTECTED,
      releaseFiles: ['apps/backend/src/tea-photo-storage.config.ts'],
    });
    assert.ok(
      misses.every((m) => !guardedSettingPlace(m.place, PROTECTED)),
      JSON.stringify(misses),
    );
    assert.deepEqual(
      misses.map((m) => [m.key, m.place, m.environment ?? null]),
      [
        [KEY, 'docs/setup.md', null],
        [
          KEY,
          'apps/backend/src/tea-photo-storage.config.ts',
          ['.harness/compose.acceptance.yml', '.harness/policy.json'],
        ],
      ],
    );
    const gatesEnv = misses[1]!;
    const message = settingMissMessage(gatesEnv);
    assert.ok(message.startsWith(`${GATES_ENVIRONMENT_TEXT} ${KEY}`), message);
    assert.match(
      message,
      /The release must work without it, or make it optional with a safe default/,
    );
    assert.doesNotMatch(message, /Add .* to \.harness/);
    assert.equal(settingMissSource(message), 'infra/dokploy/.env.example');
    assert.deepEqual(settingMissEnvironment(message), [
      '.harness/compose.acceptance.yml',
      '.harness/policy.json',
    ]);
    assert.equal(settingMissEnvironment(settingMissMessage(misses[0]!)), undefined);
    assert.equal(settingMissSource(settingMissMessage(misses[0]!)), 'infra/dokploy/.env.example');

    // Пересверка находки окружения gates.
    const open = (rev: string) =>
      settingMissOpen(r.root, rev, KEY, gatesEnv.place, 'infra/dokploy/.env.example', {
        protectedPaths: PROTECTED,
        environment: gatesEnv.environment!,
      });
    assert.deepEqual(await open(head), { open: true });
    // Владелец дал настройку стеку приёмки и политике — закрыта.
    const provided = r.commit({
      '.harness/compose.acceptance.yml': composeOf([...FAMILY, KEY]),
      '.harness/policy.json': JSON.stringify({ environment: { [KEY]: 'x' } }),
    });
    assert.match(JSON.stringify(await open(provided)), /the gates environment provides/);
    // Настройку убрали из примера — закрыта.
    const dropped = r.commit({ 'infra/dokploy/.env.example': env(FAMILY) });
    assert.match(
      JSON.stringify(await open(dropped)),
      /no longer set in infra\/dokploy\/\.env\.example/,
    );

    // Прежняя находка о файле harness или защищённом пути (записи alpha.85) — закрыта.
    for (const place of ['.harness/policy.json', 'scripts/worktrees/environment.mjs'])
      assert.match(
        JSON.stringify(
          await settingMissOpen(r.root, head, KEY, place, 'infra/dokploy/.env.example', {
            protectedPaths: PROTECTED,
          }),
        ),
        /harness configuration or a protected path/,
        place,
      );
  } finally {
    r.done();
  }
});

/** Находки раунда 3 пилота (тексты сокращены, имена и места — как были). */
const r3 = () => {
  const id = (n: number) => digestOf({ n });
  return [
    {
      id: id(1),
      rule: 'controller-gate:client-api',
      path: 'gate:client-api',
      message: `Gate client-api failed: POST /tea-photos/beloe-oblako: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT.`,
    },
    {
      id: id(2),
      rule: 'controller-gate:admin-api',
      path: 'gate:admin-api',
      message: `Gate admin-api failed: POST /tea-photos/vesenniy-list: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT.`,
    },
    {
      id: id(3),
      rule: 'New-setting check',
      path: 'turbo.json',
      message: `New ${KEY} is lost when started through the root pnpm dev: apps/backend/src/tea-photo-storage.config.ts adds it, but the backend env list in turbo.json does not pass it.`,
    },
    {
      id: id(4),
      rule: 'Defect-class check',
      path: 'apps/backend/src/tea-photo-storage.config.ts',
      message: `The new photo config silently falls back to localhost:9000 when ${KEY} is missing (StorageConfig default).`,
    },
    {
      id: id(5),
      rule: 'Frame condition: do not change the deploy infrastructure',
      path: 'docker-compose.yml',
      message: `The round-3 fix adds ${KEY} to the production compose and infra/dokploy/.env.example although the brief forbids touching the deploy infrastructure.`,
    },
    {
      id: id(6),
      rule: 'Unrelated',
      path: 'apps/web/src/photo.tsx',
      message: 'The photo placeholder has no alt text (S3_ENDPOINT unrelated).',
    },
  ];
};

test('alpha.86 B3: находки, называющие один идентификатор, введённый выпуском, — одна группа; прочие и старые имена — нет', async () => {
  const findings = r3();
  assert.deepEqual([...findingIdentifiers(findings[0]!)].sort(), ['S3_ENDPOINT', KEY].sort());
  const groups = rootCauseGroups(findings, new Set([KEY]));
  assert.deepEqual(
    findings.map((f) => groups.get(f.id) ?? null),
    [KEY, KEY, KEY, KEY, KEY, null],
  );
  // Общее имя, которое выпуск не ввёл (S3_ENDPOINT был до него), — не
  // основание слияния: без введённых имён групп нет.
  assert.equal(rootCauseGroups(findings, new Set()).size, 0, 'не введён выпуском');
  // Один называющий — не группа.
  assert.equal(rootCauseGroups([findings[2]!, findings[5]!], new Set([KEY])).size, 0);
  // Введённый выпуском — по дереву merge-base и добавленным строкам.
  const r = repo();
  try {
    const base = r.commit(settingsTree());
    r.commit(settingChange());
    assert.deepEqual(
      [
        ...(await introducedIdentifiers(
          r.root,
          base,
          [KEY, 'S3_ENDPOINT', 'NOT_ADDED_KEY'],
          new Set([KEY, 'S3_ENDPOINT']),
        )),
      ],
      [KEY],
    );
    // Отказ git (нет ревизии) — без слияния.
    assert.equal(
      (await introducedIdentifiers(r.root, 'f'.repeat(40), [KEY], new Set([KEY]))).size,
      0,
    );
  } finally {
    r.done();
  }
});

test('alpha.86 B3: баланс раунда и сообщение исправлений — по группам: 7 находок одной причины против 1 закрытой — 1 новая', () => {
  const previous = {
    round: 2,
    findings: [
      {
        id: digestOf({ n: 0 }),
        severity: 'blocking',
        status: 'open',
        message: 'internal address',
        openedIn: 2,
        changedIn: 2,
      },
    ],
  } as unknown as CodeReviewRecord;
  const group = r3().slice(0, 5);
  const record = {
    round: 3,
    approved: false,
    head: 'c'.repeat(40),
    summary: 's',
    findings: [
      { ...previous.findings[0]!, status: 'closed', changedIn: 3 },
      ...group.map((f) => ({
        ...f,
        severity: 'blocking',
        status: 'open',
        openedIn: 3,
        changedIn: 3,
        rootCause: KEY,
      })),
      { ...r3()[5]!, severity: 'note', status: 'open', openedIn: 3, changedIn: 3 },
    ],
  } as unknown as CodeReviewRecord;
  assert.deepEqual(roundBalance(record, previous), { added: 1, closed: 1 });
  // Без групп — по находке.
  const plain = {
    ...record,
    findings: record.findings.map((f) => {
      const rest = { ...f };
      delete rest.rootCause;
      return rest;
    }),
  } as CodeReviewRecord;
  assert.deepEqual(roundBalance(plain, previous), { added: 5, closed: 1 });
  // Группа с прежней открытой находкой — не новая; закрытая находка группы,
  // у которой остались открытые, — не закрытие.
  const carried = {
    ...record,
    findings: [{ ...previous.findings[0]!, rootCause: KEY }, ...record.findings.slice(1)],
  };
  assert.deepEqual(roundBalance(carried, previous), { added: 0, closed: 0 });

  const text = fixMessage(record, '# Brief\n');
  assert.match(text, /found 1 blocking defect in your branch/);
  assert.match(
    text,
    new RegExp(`1\\. One root cause: ${KEY}, introduced by this release, is named by 5 findings`),
  );
  for (const f of group) assert.ok(text.includes(`   - [${f.id.slice(0, 8)}]`), f.rule);
  assert.ok(!text.includes('2. '), 'одна запись списка');
  assert.deepEqual(
    groupedBlocking(
      record.findings.filter((f) => f.severity === 'blocking' && f.status === 'open'),
    ).map((g) => [g.rootCause ?? null, g.members.length]),
    [[KEY, 5]],
  );
});

/* ------------------------------------------------------------------ */
/* Сквозной случай раунда 3 через review-release                       */
/* ------------------------------------------------------------------ */

function releaseFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-b-release-')));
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
  const base = commit(
    { 'README.md': 'app\n', 'turbo.json': '{"tasks":{"dev":{"env":["S3_ENDPOINT"]}}}\n' },
    'init',
  );
  const head = commit(settingsTree(), 'settings');
  const scenarioPath = join(root, 'scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  // Gate красный, когда код продукта требует настройку, которой окружение
  // gates не даёт (необязательная — зелёный); вывод называет её (как бэкенд пилота).
  const gate = `const cfg = 'apps/backend/src/tea-photo-storage.config.ts'; if (require('fs').existsSync(cfg) && !require('fs').readFileSync(cfg, 'utf8').includes('optional')) { console.error('POST /tea-photos: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT'); process.exit(1); } ${junit('<testcase classname="app" name="ok"/>')}`;
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.repositories[0].protectedPaths = PROTECTED;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath } };
    p.release = { review: 'required' };
    p.review.passes = { release: 'off' };
    const gates = p.repositories[0].gates as Record<string, any>[];
    gates[0]!.command = [process.execPath, '-e', gate];
    gates.push({ ...structuredClone(gates[0]), id: 'api' });
  });
  const targetRef = policy.repositories[0]!.targetRef;
  git('update-ref', targetRef, head);
  const state = join(root, 'state');
  mkdirSync(state);
  const e = engineOf(policy, state);
  const ctx = {
    engine: e.engine,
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
  return {
    engine: e.engine,
    git,
    commit,
    base,
    head,
    targetRef,
    scenario,
    review: () => reviewRelease(ctx, {}),
  };
}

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

test('alpha.86 B2+B3: раунд по образцу пилота — находок сверки о .harness нет, остальное — одна причина; баланс 1 новая против 1 закрытой', async () => {
  const f = releaseFixture();
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  const internal = reviewerFinding(
    'apps/backend/src/storage.config.ts',
    'Photo address',
    'Photo URLs in apps/backend/src/storage.config.ts use the internal address.',
  );
  // Раунд 1 — два независимых первых прохода; находка одного держит.
  f.scenario({ reviewer: [verdict(false, { findings: [internal] }), verdict(true)] });
  const first = await f.review();
  assert.equal(first.approved, false, first.summary);
  const [blocking, ...more] = first.findings.filter(
    (x) => x.status === 'open' && x.severity === 'blocking',
  );
  assert.ok(blocking && !more.length, JSON.stringify(first.findings));

  const fixed = f.commit(settingChange(), 'tea photo endpoint');
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({
    reviewer: verdict(false, {
      previous: [{ id: blocking.id, status: 'closed', basis: 'a separate endpoint setting' }],
      findings: [
        reviewerFinding(
          'turbo.json',
          'New-setting check',
          `New ${KEY} is lost when started through the root pnpm dev: apps/backend/src/tea-photo-storage.config.ts adds it, but the backend env list in turbo.json does not pass it.`,
        ),
        reviewerFinding(
          'apps/backend/src/tea-photo-storage.config.ts',
          'Defect-class check',
          `The new photo config silently falls back to localhost:9000 when ${KEY} is missing.`,
        ),
        reviewerFinding(
          'docker-compose.yml',
          'Frame condition: do not change the deploy infrastructure',
          `The fix adds ${KEY} to the production compose although the brief forbids touching the deploy infrastructure.`,
        ),
      ],
    }),
  });
  const r = await f.review();
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  const open = r.findings.filter((x) => x.status === 'open' && x.severity === 'blocking');
  // Находок о файлах harness и защищённых путях нет.
  assert.deepEqual(
    open.filter((x) => guardedSettingPlace(x.path ?? '', PROTECTED)).map((x) => x.path),
    [],
  );
  assert.deepEqual(
    open.map((x) => [x.rule, x.path]).sort(),
    [
      [`controller-gate:api`, 'gate:api'],
      [`controller-gate:unit`, 'gate:unit'],
      [`controller-setting:${KEY}`, 'apps/backend/src/tea-photo-storage.config.ts'],
      [`controller-setting:${KEY}`, 'docs/setup.md'],
      ['Defect-class check', 'apps/backend/src/tea-photo-storage.config.ts'],
      ['Frame condition: do not change the deploy infrastructure', 'docker-compose.yml'],
      ['New-setting check', 'turbo.json'],
    ].sort(),
    JSON.stringify(open, null, 1),
  );
  const environment = open.find((x) => x.message.startsWith(GATES_ENVIRONMENT_TEXT))!;
  assert.equal(environment.path, 'apps/backend/src/tea-photo-storage.config.ts');
  // Все блокирующие — одна причина.
  assert.deepEqual(
    open.map((x) => x.rootCause ?? null),
    open.map(() => KEY),
  );
  assert.deepEqual(roundBalance(r, first), { added: 1, closed: 1 });
  const text = fixMessage(r, '# Brief\n', { protectedPaths: PROTECTED });
  assert.match(text, /found 1 blocking defect in your branch/);
  assert.match(
    text,
    /One root cause: TEA_PHOTO_S3_ENDPOINT, introduced by this release, is named by 7 findings/,
  );
  assert.doesNotMatch(text, /Add TEA_PHOTO_S3_ENDPOINT to \.harness/);

  // Настройка стала необязательной, документ её называет: gates зелёные —
  // находку окружения gates закрывает controller, группа закрыта одной.
  const optional = f.commit(
    {
      'apps/backend/src/tea-photo-storage.config.ts': `// optional: falls back to S3_ENDPOINT\nexport const endpoint = process.env.${KEY} ?? process.env.S3_ENDPOINT;\n`,
      'docs/setup.md': [...FAMILY, KEY].join(', ') + '\n',
    },
    'optional endpoint',
  );
  f.git('update-ref', f.targetRef, optional);
  const reviewer = open.filter((x) => !x.rule?.startsWith('controller-'));
  f.scenario({
    reviewer: verdict(true, {
      previous: reviewer.map((x) => ({ id: x.id, status: 'closed', basis: 'optional setting' })),
    }),
  });
  const done = await f.review();
  assert.equal(done.approved, true, done.summary);
  const closedEnv = done.findings.find((x) => x.id === environment.id)!;
  assert.equal(closedEnv.status, 'closed');
  assert.match(
    closedEnv.basis ?? '',
    /full gates passed on .* without it in the gates environment/,
  );
  assert.deepEqual(roundBalance(done, r), { added: 0, closed: 1 });
});
