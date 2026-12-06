/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.85, ревью выпуска: каскад `not-run` (провал предпосылки — одна
 * находка у корня), блокирует только дефект выпуска (находка о файле вне
 * diff выпуска — заметка «existing, outside the release»), устойчивые ID
 * заметок между раундами, проход в чистом окружении. Reviewer — fixture
 * executable (fake-codex), не живая модель.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type CodeReviewRecord } from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease, type ReleaseReviewInput } from '../src/control/review-release.ts';
import {
  cleanEnvFallbackGates,
  cleanEnvGatesOf,
  conclusiveFailure,
  foldHeldBack,
  packageManagerOf,
} from '../src/control/release-gates.ts';
import { briefFrameConditions, pairFixGraph, roundBalance } from '../src/control/pair.ts';
import {
  OUTSIDE_RELEASE_NOTE,
  RELEASE_SCOPE_TEXT,
  addedTokens,
  findingPaths,
  lockOrGeneratedFile,
  outsideReleaseFinding,
} from '../src/control/review-code.ts';
import { RELEASE_FRAME_FIX_TEXT } from '../src/thin/prompt.ts';
import { engineOf, graphOf, policyOf, ready } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { recordedPrompt, verdict } from './review-fixture.ts';

function fixture(patch: (p: Record<string, any>) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a85-release-')));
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
    { 'README.md': 'app\n', 'src/images.js': 'exports.verify = (b) => b.length > 0;\n' },
    'init',
  );
  const head = commit(
    { 'src/photos.js': 'exports.upload = (b) => require("./images").verify(b);\n' },
    'photos',
  );
  const scenarioPath = join(root, 'scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  scenario({ reviewer: { ...verdict(true), recordPrompt: true } });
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
  const review = (input: ReleaseReviewInput = {}) => reviewRelease(ctx, input);
  const move = (files: Record<string, string>, message: string) => {
    const sha = commit(files, message);
    git('update-ref', targetRef, sha);
    return sha;
  };
  return { ...env, policy, app, git, commit, move, base, head, scenario, scenarioPath, review };
}

/** Принять текущую попытку работы на `sha`. */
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

const gateRules = (r: CodeReviewRecord) =>
  r.findings
    .filter((x) => x.rule?.startsWith('controller-gate:') && x.status === 'open')
    .map((x) => x.rule)
    .sort();

test('alpha.85 R2: foldHeldBack — not-run из-за предпосылки держит корень; иной not-run — корень', () => {
  const gates = [
    { id: 'gen', dependsOn: [] },
    { id: 'clean', dependsOn: ['gen'] },
    { id: 'build', dependsOn: ['clean'] },
    { id: 'web', dependsOn: ['build'] },
    { id: 'lint', dependsOn: [] },
    { id: 'reaped', dependsOn: [] },
  ] as any;
  const { roots, held } = foldHeldBack({ gates }, [
    { gate: 'gen', status: 'failed' },
    { gate: 'clean', status: 'not-run' },
    { gate: 'build', status: 'not-run' },
    { gate: 'web', status: 'not-run' },
    { gate: 'lint', status: 'failed' },
    { gate: 'reaped', status: 'not-run' },
  ]);
  assert.deepEqual(roots, ['gen', 'lint', 'reaped']);
  assert.deepEqual(held.get('gen'), ['clean', 'build', 'web']);
  assert.deepEqual(held.get('lint'), []);
  assert.deepEqual(held.get('reaped'), []);
});

test('alpha.85 R2: каскад not-run — одна находка у корня с удержанными gates; удержанный, позже упавший, — находка, но не «новая» в балансе', async () => {
  const fail = (file: string) =>
    `if (!require('fs').existsSync(${JSON.stringify(file)})) { console.error('missing ${file}'); process.exit(1); } ${junit('<testcase classname="app" name="ok"/>')}`;
  const f = fixture((p) => {
    const unit = p.repositories[0].gates[0];
    unit.command = [process.execPath, '-e', fail('GEN_OK')];
    const dep = (id: string, on: string, file: string) => ({
      ...structuredClone(unit),
      id,
      dependsOn: [on],
      command: [process.execPath, '-e', fail(file)],
    });
    p.repositories[0].gates.push(
      dep('types', 'unit', 'TYPES_OK'),
      dep('build', 'types', 'BUILD_OK'),
    );
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.equal(r1.approved, false);
  assert.deepEqual(gateRules(r1), ['controller-gate:unit'], 'удержанные gates — не находки');
  const root = r1.findings.find((x) => x.rule === 'controller-gate:unit')!;
  assert.match(root.message, /held back 2 gates .*: types, build/);
  assert.deepEqual(root.heldBack, ['types', 'build'], 'удержанные — в записи находки корня');
  assert.deepEqual(roundBalance(r1), { added: 1, closed: 0 });

  // Корень исправлен; удержанный types теперь исполнен и упал — новая находка.
  const sha2 = f.move({ GEN_OK: '1\n' }, 'gen');
  void sha2;
  f.scenario({ reviewer: verdict(true) });
  const r2 = await f.review();
  assert.deepEqual(gateRules(r2), ['controller-gate:types']);
  assert.match(
    r2.findings.find((x) => x.rule === 'controller-gate:types')!.message,
    /held back 1 gate that depends on it and did not run: build/,
  );
  assert.equal(r2.findings.find((x) => x.id === root.id)!.status, 'closed');
  // Ревью B-S5: удержанный закрытым корнем gate — не «новая» находка баланса.
  assert.deepEqual(roundBalance(r2, r1), { added: 0, closed: 1 });
});

const at = (
  path: string,
  message: string,
  severity: 'blocking' | 'note' = 'blocking',
  rule = 'r',
) => ({
  severity,
  message,
  path,
  line: 3,
  rule,
  consequence: null,
  evidence: null,
  reproduction: null,
});

test('alpha.85 R1: страховка — блокирующая находка о файле вне diff без связи с выпуском — вне выпуска', () => {
  const changed = ['src/photos.js', 'apps/web/src/upload.tsx', 'docker-compose.yml'];
  const outside = (path: string | null, message: string, rule = 'security') =>
    outsideReleaseFinding({ severity: 'blocking', path, message, rule }, changed);
  assert.equal(outside('src/images.js', 'Images accept any bytes without decoding'), true);
  assert.equal(outside('./src/photos.js:12', 'x'), false, 'файл выпуска');
  assert.equal(outside('/tmp/w/worktree/apps/web/src/upload.tsx', 'x'), false, 'абсолютный путь');
  assert.equal(outside('apps/web', 'x'), false, 'каталог с файлами выпуска');
  assert.equal(outside(null, 'x'), false, 'без пути');
  assert.equal(
    outside('infra/Caddyfile', 'The new /photos route in src/photos.js is not routed'),
    false,
    'называет изменённый файл',
  );
  assert.equal(outside('infra/Caddyfile', 'upload.tsx posts to /api/photos, not routed'), false);
  assert.equal(outside('src/gallery.js', 'Acceptance criterion 3 is not met: no gallery'), false);
  assert.equal(outside('src/images.js', 'Брифом запрещено: рамки нарушены'), false);
  assert.equal(
    outsideReleaseFinding({ severity: 'note', path: 'src/images.js', message: 'x' }, changed),
    false,
    'заметка не трогается',
  );
  // Ревью B-S7: отрицание и пометка «было до выпуска» — не ссылка на договор.
  assert.equal(
    outside('src/images.js', 'Pre-existing, not a regression of this release: no size limit'),
    true,
  );
  assert.equal(outside('src/images.js', 'В рамках модуля нет проверки размера'), true);
  assert.equal(outside('src/images.js', 'The brief does not mention this; no size check'), true);
  assert.equal(
    outside('src/images.js', 'Regression against criterion 2, uploads now fail'),
    false,
    'положительная ссылка на договор держит находку',
  );
  // Ревью B-S6: имя из добавленных строк diff выпуска (символ, маршрут, ключ).
  const added = addedTokens(
    [
      '+++ b/src/orders.js',
      '+export function createOrder(id, opts) { return opts.total; }',
      "+app.get('/api/v2/photos', list);",
      '+const limit = process.env.PHOTO_MAX_BYTES;',
      ' unchanged contextLine',
    ].join('\n'),
  );
  const outsideWith = (message: string) =>
    outsideReleaseFinding(
      { severity: 'blocking', path: 'src/cart/checkout.ts:45', message, rule: 'bug' },
      changed,
      () => true,
      { added },
    );
  assert.equal(
    outsideWith('`createOrder()` now requires `opts`; this caller passes one arg'),
    false,
  );
  assert.equal(outsideWith('The new /api/v2/photos route is not served by nginx'), false);
  assert.equal(outsideWith('PHOTO_MAX_BYTES is not validated here'), false);
  assert.equal(outsideWith('contextLine is unused'), true, 'строка контекста diff — не добавлена');
  assert.equal(outsideWith('Checkout total ignores discounts'), true);
  // Ревью R2-N4: строки lock-файлов и сгенерированных файлов — не имена выпуска.
  const bump = addedTokens(
    [
      'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
      '--- a/pnpm-lock.yaml',
      '+++ b/pnpm-lock.yaml',
      '+  left-pad-utils: 1.0.0',
      'diff --git a/web/dist/app.min.js b/web/dist/app.min.js',
      '--- a/web/dist/app.min.js',
      '+++ b/web/dist/app.min.js',
      '+var renderGallery=function(){}',
      'diff --git a/src/gallery.js b/src/gallery.js',
      '--- /dev/null',
      '+++ b/src/gallery.js',
      '+export function showGallery() {}',
      '++++ counter_value',
    ].join('\n'),
  );
  assert.ok(bump.has('showGallery'));
  assert.ok(!bump.has('left-pad-utils'), 'lock-файл');
  assert.ok(!bump.has('renderGallery'), 'сгенерированный файл');
  assert.ok(bump.has('counter_value'), 'строка «+++» в коде — не заголовок файла');
  assert.equal(lockOrGeneratedFile('packages/api/yarn.lock'), true);
  assert.equal(lockOrGeneratedFile('src/__generated__/schema.ts'), true);
  assert.equal(lockOrGeneratedFile('src/locker.ts'), false);
  // Ревью B-N7: `a/`/`b/` снимается только у пути в стиле diff.
  assert.deepEqual(
    findingPaths('a/b.js', () => false),
    ['a/b.js'],
  );
  assert.deepEqual(
    findingPaths('b/src/x.js:3', (p) => p === 'b/src/x.js'),
    ['src/x.js'],
  );
  assert.equal(
    outsideReleaseFinding(
      { severity: 'blocking', path: 'deploy/prod.env', message: 'no MEDIA_URL' },
      changed,
      (p) => p !== 'deploy/prod.env',
    ),
    false,
    'файла не было до выпуска (или он в топологии) — выпуск отвечает за него',
  );
});

test('alpha.85 R1: находка вне выпуска — заметка «existing, outside the release», раунд её не держит; запись считает понижения', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: {
      ...verdict(false, {
        findings: [
          at('src/images.js', 'Images verifier accepts any bytes without decoding'),
          at('src/photos.js', 'Photos upload stores the payload without validation'),
        ],
      }),
      recordPrompt: true,
    },
  });
  const r1 = await f.review();
  assert.ok(recordedPrompt(f.scenarioPath, 'reviewer', 1).includes(RELEASE_SCOPE_TEXT));
  assert.match(RELEASE_SCOPE_TEXT, /Frame conditions/);
  assert.match(RELEASE_SCOPE_TEXT, /HARNESS_\* variable/);
  const images = r1.findings.find((x) => x.path === 'src/images.js')!;
  const photos = r1.findings.find((x) => x.path === 'src/photos.js')!;
  assert.equal(images.severity, 'note');
  assert.ok(images.message.startsWith(OUTSIDE_RELEASE_NOTE + ': '));
  assert.equal(photos.severity, 'blocking');
  assert.equal(r1.approved, false);
  assert.deepEqual(r1.outsideRelease, { count: 1, ids: [images.id] });
  assert.match(r1.summary, /1 blocking finding about files outside the release diff/);

  // Исправление: осталась только находка вне выпуска — раунд одобрен.
  f.move({ 'src/photos.js': 'exports.upload = (b) => b;\n' }, 'fix');
  f.scenario({
    reviewer: verdict(false, {
      findings: [at('src/images.js', 'Images verifier accepts any bytes without decoding')],
      previous: [
        { id: photos.id, status: 'closed', basis: 'validated' },
        { id: images.id, status: 'open', basis: 'still there' },
      ],
    }),
  });
  const r2 = await f.review();
  assert.equal(r2.approved, true, r2.summary);
  assert.equal(r2.findings.find((x) => x.id === images.id)!.severity, 'note');

  // Поручение исправлений — только блокирующие находки и рамки постановки.
  const graph = pairFixGraph(f.policy, r1, ['Не трогать раздел «Изображения»']);
  const goal = graph.orders[0]!.goal;
  assert.ok(goal.includes(photos.message.trim()));
  assert.ok(!goal.includes(OUTSIDE_RELEASE_NOTE), 'заметки вне выпуска — не в поручении');
  assert.ok(goal.includes(RELEASE_FRAME_FIX_TEXT));
  assert.match(goal, /Frame conditions found in the brief:\n- Не трогать раздел «Изображения»/);
  assert.equal(graph.orders[0]!.acceptance.length, 1);
});

test('alpha.85 R1: рамки постановки — разделы «не трогать» и «Готово, когда», строки «как раньше»', () => {
  const brief = [
    '# Фото чая',
    'Нужна загрузка фото к записи о чае.',
    '- Раздел «Изображения» работает как раньше.',
    '## Не трогать',
    '- infra/ и docker-compose.yml',
    '- админку',
    '## Готово, когда',
    '- pnpm check и pnpm test зелёные на чистом checkout',
    '## Критерии',
    '- фото видно в карточке',
  ].join('\n');
  assert.deepEqual(briefFrameConditions(brief), [
    'Раздел «Изображения» работает как раньше.',
    'infra/ и docker-compose.yml',
    'админку',
    'pnpm check и pnpm test зелёные на чистом checkout',
  ]);
  assert.deepEqual(briefFrameConditions('# X\n- do the thing\n'), []);
});

test('alpha.85 R5: заметка, выданная снова другими словами в том же месте, сохраняет ID; другая заметка — новая', async () => {
  const f = fixture();
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({
    reviewer: verdict(true, {
      findings: [
        at('README.md', 'README does not describe the photo upload limit', 'note', 'docs'),
      ],
    }),
  });
  const r1 = await f.review();
  const note = r1.findings[0]!;
  assert.equal(note.severity, 'note');

  f.move({ 'src/photos.js': 'exports.upload = (b) => b.slice(0);\n' }, 'more');
  f.scenario({
    reviewer: verdict(true, {
      findings: [
        at('README.md', 'The README still lacks the photo upload size limit', 'note', 'docs'),
        // Другая заметка рядом: одно общее слово и другое правило — не та же (B-N6).
        { ...at('README.md', 'Typo in the photo heading', 'note', 'style'), line: 4 },
        at('src/photos.js', 'Consider streaming large uploads', 'note', 'perf'),
      ],
      // Reviewer закрыл прежнюю заметку и выдал её снова другими словами.
      previous: [{ id: note.id, status: 'closed', basis: 'reissued' }],
    }),
  });
  const r2 = await f.review();
  assert.equal(r2.approved, true, r2.summary);
  const readme = r2.findings.filter((x) => x.path === 'README.md');
  assert.deepEqual(
    readme.filter((x) => x.openedIn === 1).map((x) => [x.id, x.status]),
    [[note.id, 'open']],
    'та же заметка, открыта, не новая',
  );
  assert.deepEqual(
    readme.filter((x) => x.openedIn === 2).map((x) => x.message),
    ['Typo in the photo heading'],
    'другая заметка рядом — новая, не поглощена',
  );
  const fresh = r2.findings.find((x) => x.path === 'src/photos.js')!;
  assert.equal(fresh.openedIn, 2);
  assert.equal(r2.findings.length, 3);
});

test('alpha.85 R3: gates прохода в чистом окружении — явный список или check/test и сценарии менеджера пакетов', () => {
  const repo = {
    gates: [
      { id: 'unit', command: ['node', '--test'] },
      { id: 'test', command: ['make', 't'] },
      { id: 'root-check', command: ['pnpm', 'check'] },
      { id: 'npm-test', command: ['/usr/local/bin/npm', 'run', 'test'] },
      { id: 'web-build', command: ['pnpm', 'run', 'build'] },
      { id: 'filtered', command: ['pnpm', '--filter', 'web', 'test'] },
    ],
  } as any;
  assert.deepEqual(cleanEnvGatesOf({}, repo), ['test', 'root-check', 'npm-test']);
  assert.deepEqual(cleanEnvGatesOf({ release: { cleanEnvGates: ['unit', 'nope'] } }, repo), [
    'unit',
  ]);
  assert.deepEqual(cleanEnvGatesOf({ release: { cleanEnvGates: [] } }, repo), []);
});

/**
 * Проверка проекта (check.js) для прохода в чистом окружении: переменная
 * политики (APP_MODE) обязательна всегда; в чистом прогоне (нет
 * DEVCONTOUR_RUN_ID) — ни одной переменной harness, своё имя проекта compose,
 * файлы node_modules и `env_file` compose целы; `needsDotenv` — проверка
 * требует `.env`, который пишет только подготовка harness.
 */
const cleanCheck = (needsDotenv: boolean) => `const fs = require('fs');
if (process.env.APP_MODE !== 'dev') { console.error('policy APP_MODE missing'); process.exit(5); }
const clean = !process.env.DEVCONTOUR_RUN_ID;
const leaked = Object.keys(process.env).filter((k) => /^(HARNESS_|DEVCONTOUR_)/.test(k) && !/(REPORT_PATH|PROCESS_MARK|PROCESS_HOST)$/.test(k));
if (clean && leaked.length) { console.error('leaked: ' + leaked.join(',')); process.exit(4); }
if (clean && !/^hx-/.test(process.env.COMPOSE_PROJECT_NAME || '')) { console.error('compose project: ' + process.env.COMPOSE_PROJECT_NAME); process.exit(7); }
if (!fs.existsSync('node_modules/pkg/.env') || !fs.existsSync('.env.stack')) { console.error('vendor or compose env file removed'); process.exit(6); }
${needsDotenv ? "if (!fs.existsSync('.env')) { console.error('.env is missing'); process.exit(1); }" : ''}
`;

const CLEAN_BASE_FILES = {
  '.gitignore': 'node_modules/\n.env\n.env.stack\n',
  'compose.yaml': 'services:\n  app:\n    image: app\n    env_file:\n      - .env.stack\n',
};

function cleanFixture(baseNeedsDotenv: boolean) {
  const f = fixture((p) => {
    p.repositories[0].environment = { values: { APP_MODE: 'dev' } };
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      `require(require('path').resolve('check.js')); ${junit('<testcase classname="app" name="ok"/>')}`,
    ];
    // Подготовка пишет .env (генератор окружения), файл пакета и env_file compose.
    p.repositories[0].prepare = [
      {
        id: 'dotenv',
        command: [
          process.execPath,
          '-e',
          "const fs = require('fs'); fs.writeFileSync('.env','X=1\\n'); fs.mkdirSync('node_modules/pkg', { recursive: true }); fs.writeFileSync('node_modules/pkg/.env','Y=1\\n'); fs.writeFileSync('.env.stack','Z=1\\n');",
        ],
      },
    ];
    p.release.cleanEnvGates = ['unit', 'nope'];
  });
  // База выпуска: проверка уже есть; голова — выпуск делает её зависимой от .env.
  const base = f.move({ ...CLEAN_BASE_FILES, 'check.js': cleanCheck(baseNeedsDotenv) }, 'check');
  const head = f.move({ 'check.js': cleanCheck(true), 'src/photos.js': 'exports.x = 1;\n' }, 'rel');
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, base, head);
  return f;
}

test('alpha.85 R3 (ревью B-B1): gate зелёный в полном прогоне и красный без окружения harness, а на merge-base в том же чистом окружении зелёный — блокирующая находка; переменные политики остаются; повтор на том же head с годным прогоном снова проверяет; gate вне набора — находка закрыта', async () => {
  const f = cleanFixture(false);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.equal(r1.approved, false, r1.summary);
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.ok(clean, JSON.stringify(r1.findings));
  assert.equal(clean.severity, 'blocking');
  assert.equal(clean.path, 'clean-env:unit');
  assert.match(clean.message, /passes in the full gates run but fails in a clean environment/);
  assert.match(clean.message, /\(exit 1\)/);
  assert.match(clean.message, /passes in the same clean environment at the merge base/);
  assert.match(clean.message, /make the check self-sufficient without adding default hosts/);
  assert.doesNotMatch(clean.message, /safe defaults/);
  assert.equal(gateRules(r1).length, 0, 'полный прогон зелёный');
  assert.equal(r1.gatesRun?.passed, true);
  assert.deepEqual(r1.cleanEnv && { gates: r1.cleanEnv.gates, passed: r1.cleanEnv.passed }, {
    gates: ['unit'],
    passed: false,
  });
  assert.deepEqual(r1.cleanEnv?.unknown, ['nope'], 'неизвестный ID — в записи');

  // Тот же head: полный прогон годен и не повторяется, проход проверен снова — по кэшу итогов (B-S1, R2-S5).
  f.scenario({ reviewer: verdict(true) });
  const r2 = await f.review();
  assert.equal(r2.gatesRun, undefined, 'полный прогон взят прежний');
  assert.equal(r2.findings.find((x) => x.id === clean.id)!.status, 'open');
  assert.equal(r2.approved, false);

  // Исправление: проверка снова самодостаточна — закрыта.
  f.move({ 'check.js': cleanCheck(false) }, 'fix');
  f.scenario({ reviewer: verdict(true) });
  const r3 = await f.review();
  assert.equal(r3.approved, true, r3.summary);
  const closed = r3.findings.find((x) => x.id === clean.id)!;
  assert.equal(closed.status, 'closed');
  assert.match(closed.basis ?? '', /^controller: gate passed in a clean environment/);

  // Gate вне набора прохода (политика его убрала) — открытая находка закрыта.
  const g = cleanFixture(false);
  g.scenario({ reviewer: verdict(true) });
  const g1 = await g.review();
  const open = g1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.equal(open.status, 'open');
  g.policy.release!.cleanEnvGates = [];
  g.scenario({ reviewer: verdict(true) });
  const g2 = await g.review();
  const gone = g2.findings.find((x) => x.id === open.id)!;
  assert.equal(gone.status, 'closed');
  assert.match(gone.basis ?? '', /no longer checked in the clean-environment pass/);
  assert.equal(g2.approved, true, g2.summary);
});

test('alpha.85 R3 (ревью B-B1): красный в чистом окружении и на merge-base — заметка «existing, outside the release», раунд одобрен', async () => {
  const f = cleanFixture(true);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  const note = r1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.ok(note, JSON.stringify(r1.findings));
  assert.equal(note.severity, 'note');
  assert.ok(note.message.startsWith(OUTSIDE_RELEASE_NOTE + ':'), note.message);
  assert.deepEqual(r1.cleanEnv?.preexisting, ['unit']);
  assert.equal(r1.approved, true, r1.summary);
});

test('ревью R2-S3: на merge-base gate не исполнен (не прошла предпосылка) — сравнения нет, находка блокирующая с причиной; провал окружения и предел времени — не «провал там тоже»', async () => {
  const f = fixture((p) => {
    p.repositories[0].environment = { values: { APP_MODE: 'dev' } };
    const unit = p.repositories[0].gates[0];
    unit.command = [
      process.execPath,
      '-e',
      `require(require('path').resolve('check.js')); ${junit('<testcase classname="app" name="ok"/>')}`,
    ];
    unit.dependsOn = ['prep'];
    p.repositories[0].gates.unshift({
      ...structuredClone(unit),
      id: 'prep',
      dependsOn: [],
      command: [
        process.execPath,
        '-e',
        `if (!require('fs').existsSync('PREP_OK')) { console.error('no PREP_OK'); process.exit(1); } ${junit('<testcase classname="app" name="prep"/>')}`,
      ],
    });
    p.repositories[0].prepare = [
      {
        id: 'dotenv',
        command: [
          process.execPath,
          '-e',
          "const fs = require('fs'); fs.writeFileSync('.env','X=1\\n'); fs.mkdirSync('node_modules/pkg', { recursive: true }); fs.writeFileSync('node_modules/pkg/.env','Y=1\\n'); fs.writeFileSync('.env.stack','Z=1\\n');",
        ],
      },
    ];
    p.release.cleanEnvGates = ['unit'];
  });
  // На базе предпосылка не проходит — unit там не исполняется (not-run).
  const base = f.move({ ...CLEAN_BASE_FILES, 'check.js': cleanCheck(true) }, 'check');
  const head = f.move({ PREP_OK: '1\n', 'src/photos.js': 'exports.x = 1;\n' }, 'rel');
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, base, head);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.ok(clean, JSON.stringify(r1.findings));
  assert.equal(clean.severity, 'blocking', clean.message);
  assert.match(clean.message, /gave no conclusive result .*\(not-run\).*kept blocking/);
  assert.doesNotMatch(clean.message, new RegExp(OUTSIDE_RELEASE_NOTE));
  assert.equal(r1.cleanEnv?.preexisting, undefined);
  assert.equal(r1.approved, false);

  // Только настоящий провал — «провал там тоже».
  assert.equal(conclusiveFailure({ status: 'failed' }), true);
  assert.equal(conclusiveFailure({ status: 'failed', environment: 'sandbox-launch' }), false);
  assert.equal(
    conclusiveFailure({
      status: 'failed',
      message: 'Проверка прервана или превысила timeout: предел gate 120 с',
    }),
    false,
  );
  for (const status of ['not-run', 'cancelled', 'skipped', 'passed'])
    assert.equal(conclusiveFailure({ status }), false, status);
});

test('ревью R2-S5: итоги прохода в чистом окружении — в кэше по репозиторию, SHA и основанию gate: повтор на том же head и merge-base следующих раундов не исполняются снова; красный в полном прогоне gate в проходе не судится', async () => {
  const f = cleanFixture(false);
  const runs = () => readdirSync(join(f.dir, 'gates-at')).filter((n) => n.startsWith('GA-')).length;
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.equal(clean.severity, 'blocking');
  assert.equal(runs(), 3, 'полный прогон, проход на head и на merge-base');
  const cache = readdirSync(join(f.dir, 'gates-at', 'clean-env-cache')).sort();
  assert.equal(cache.length, 2, cache.join(', '));

  // Тот же head: полный прогон годен, оба чистых итога — из кэша.
  f.scenario({ reviewer: verdict(true) });
  const r2 = await f.review();
  assert.equal(runs(), 3, 'ни одного нового прогона');
  assert.equal(r2.findings.find((x) => x.id === clean.id)!.status, 'open');
  assert.match(
    r2.findings.find((x) => x.id === clean.id)!.message,
    /passes in the same clean environment at the merge base/,
  );

  // Новый head с той же merge-base: полный прогон и проход на head, база — из кэша.
  f.move({ 'src/other.js': 'exports.y = 2;\n' }, 'more');
  f.scenario({ reviewer: verdict(true) });
  const r3 = await f.review();
  assert.equal(runs(), 5, 'merge-base не исполнена снова');
  assert.equal(r3.findings.find((x) => x.id === clean.id)!.severity, 'blocking');

  // Смена определения gate (основание) — кэш не годен.
  f.policy.repositories[0]!.gates[0]!.timeoutMs += 1;
  f.scenario({ reviewer: verdict(true) });
  await f.review();
  assert.equal(runs(), 8, 'полный прогон, head и merge-base под новым основанием');

  // Красный в полном прогоне gate — находка полного прогона; в проходе не исполняется.
  const g = fixture((p) => {
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = [process.execPath, '-e', 'process.exit(3)'];
  });
  ready(g.engine, graphOf({ a: [] }));
  accept(g.engine, g.base, g.head);
  g.scenario({ reviewer: verdict(true) });
  const red = await g.review();
  assert.deepEqual(gateRules(red), ['controller-gate:unit']);
  assert.ok(!red.findings.some((x) => x.rule === 'controller-clean-env:unit'));
  assert.equal(
    red.cleanEnv,
    undefined,
    'итог прохода по красному в полном прогоне gate не судится',
  );
  // alpha.86 (A4): проход идёт рядом с полным прогоном — исполнен, но не судится.
  assert.equal(readdirSync(join(g.dir, 'gates-at')).filter((n) => n.startsWith('GA-')).length, 2);
});

test('ревью R2-S1: одобренный прежний раунд возвращается без прохода в чистом окружении — ни прогона в фоне, ни дерева', async () => {
  const runs = (f: { scenarioPath: string }) => {
    try {
      return readFileSync(f.scenarioPath + '.runs', 'utf8').length;
    } catch {
      return 0;
    }
  };
  const f = fixture((p) => {
    p.release.cleanEnvGates = ['unit'];
    p.repositories[0].gates[0].command = [
      process.execPath,
      '-e',
      `require('fs').appendFileSync(process.env.FIXTURE_SCENARIO + '.runs', 'x'); ${junit('<testcase classname="app" name="ok"/>')}`,
    ];
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.equal(r1.approved, true, r1.summary);
  assert.deepEqual(r1.cleanEnv && { gates: r1.cleanEnv.gates, passed: r1.cleanEnv.passed }, {
    gates: ['unit'],
    passed: true,
  });
  const gatesAt = () => readdirSync(join(f.dir, 'gates-at')).length;
  const before = { dirs: gatesAt(), runs: runs(f) };
  assert.equal(before.runs, 2, 'полный прогон и проход в чистом окружении');

  const r2 = await f.review();
  assert.equal(r2.round, r1.round, 'прежний одобренный раунд');
  assert.equal(r2.approved, true);
  // Проход, оставленный в фоне, успел бы создать каталог прогона и исполнить gate.
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.deepEqual({ dirs: gatesAt(), runs: runs(f) }, before, 'проход не начат');
  const trees = f
    .git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
  assert.equal(trees.length, 1, trees.join('\n'));
});

test('alpha.85 I3: запасные gates чистого прохода — сценарии check/test корневого package.json, менеджер по packageManager или lockfile', () => {
  const repo = {
    gates: [
      { id: 'unit', command: ['pnpm', '--filter', 'api', 'test'], timeoutMs: 120_000 },
      { id: 'web', command: ['pnpm', '--filter', 'web', 'build'], timeoutMs: 600_000 },
    ],
  } as any;
  const pkg = (x: unknown) => JSON.stringify(x);
  const scripts = { scripts: { check: 'tsc', test: 'vitest run', build: 'vite build' } };
  assert.deepEqual(cleanEnvFallbackGates({}, repo, pkg(scripts), ['pnpm-lock.yaml']), [
    {
      id: 'root-check',
      kind: 'check',
      command: ['pnpm', 'run', 'check'],
      timeoutMs: 600_000,
      dependsOn: [],
    },
    {
      id: 'root-test',
      kind: 'check',
      command: ['pnpm', 'run', 'test'],
      timeoutMs: 600_000,
      dependsOn: [],
    },
  ]);
  // Ревью R2-N3: установка зависимостей — gate репозитория: запасные зависят от неё.
  const withInstall = {
    gates: [
      { id: 'deps', command: ['pnpm', 'install', '--frozen-lockfile'], timeoutMs: 1 },
      { id: 'script', command: ['pnpm', 'run', 'install-deps'], timeoutMs: 1 },
      ...repo.gates,
    ],
  } as any;
  assert.deepEqual(
    cleanEnvFallbackGates({}, withInstall, pkg(scripts), ['pnpm-lock.yaml']).map((g) => [
      g.id,
      g.dependsOn,
    ]),
    [
      ['root-check', ['deps']],
      ['root-test', ['deps']],
    ],
  );
  assert.equal(packageManagerOf({ packageManager: 'yarn@4.1.0' }, ['pnpm-lock.yaml']), 'yarn');
  assert.equal(packageManagerOf({ packageManager: 'bun@1' }, ['yarn.lock']), 'bun');
  assert.equal(packageManagerOf({}, ['bun.lockb']), 'bun');
  assert.equal(packageManagerOf({}, ['bun.lock']), 'bun');
  // gate репозитория с ID запасного — запасного нет (ID не сталкиваются).
  assert.deepEqual(
    cleanEnvFallbackGates(
      {},
      { gates: [...repo.gates, { id: 'root-test', command: ['make'], timeoutMs: 1 }] } as any,
      pkg(scripts),
      [],
    ).map((g) => g.id),
    ['root-check'],
  );
  assert.equal(packageManagerOf({}, ['package-lock.json']), 'npm');
  assert.equal(packageManagerOf({}, []), 'npm');
  // Только test — один gate; нет сценариев, нет файла, не JSON — ничего.
  assert.deepEqual(
    cleanEnvFallbackGates({}, repo, pkg({ scripts: { test: 'x' } }), []).map((g) => g.id),
    ['root-test'],
  );
  assert.deepEqual(cleanEnvFallbackGates({}, repo, pkg({ scripts: { build: 'x' } }), []), []);
  assert.deepEqual(cleanEnvFallbackGates({}, repo, undefined, []), []);
  assert.deepEqual(cleanEnvFallbackGates({}, repo, '{', []), []);
  // Явный список (и пустой) или gate по умолчанию — запасных нет.
  assert.deepEqual(
    cleanEnvFallbackGates({ release: { cleanEnvGates: [] } }, repo, pkg(scripts), []),
    [],
  );
  assert.deepEqual(
    cleanEnvFallbackGates({ release: { cleanEnvGates: ['unit'] } }, repo, pkg(scripts), []),
    [],
  );
  const withCheck = { gates: [...repo.gates, { id: 'check', command: ['make'], timeoutMs: 1 }] };
  assert.deepEqual(cleanEnvFallbackGates({}, withCheck as any, pkg(scripts), []), []);
});

test('alpha.85 I3: gates — только сценарии пакетов: чистый проход исполняет корневые check/test, красный check — блокирующая находка без пары в полном прогоне; исправление закрывает; cleanEnvGates: [] — прохода нет', async () => {
  // Без переменной, которую даёт только harness (DEVCONTOUR_*), сценарий
  // падает: в чистом окружении её нет; переменная политики (APP_MODE) — есть.
  const check = `if (process.env.APP_MODE !== 'dev') { console.error('policy APP_MODE missing'); process.exit(5); }
if (!process.env.DEVCONTOUR_RUN_ID && !require('fs').existsSync('DEFAULTS')) { console.error('run id is not set'); process.exit(1); }`;
  const f = fixture((p) => {
    p.repositories[0].environment = { values: { APP_MODE: 'dev' } };
  });
  const head = f.move(
    {
      'package.json': JSON.stringify({
        name: 'app',
        private: true,
        scripts: { check: 'node check.js', test: 'node -e "process.exit(0)"' },
      }),
      'check.js': check + '\n',
    },
    'root scripts',
  );
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, head);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.deepEqual(r1.cleanEnv?.gates, ['root-check', 'root-test']);
  assert.equal(r1.cleanEnv?.passed, false, JSON.stringify(r1.cleanEnv));
  assert.equal(r1.gatesRun?.passed, true, 'полный прогон зелёный');
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:root-check')!;
  assert.ok(clean, JSON.stringify(r1.findings));
  assert.equal(clean.severity, 'blocking', 'сценария на merge-base нет — выпуск его добавил');
  assert.match(clean.message, /root package\.json script "check"/);
  assert.match(clean.message, /\(exit 1\)/);
  assert.match(clean.message, /Command: npm run check\./);
  assert.match(clean.message, /does not exist at the merge base/);
  assert.ok(!r1.findings.some((x) => x.rule === 'controller-clean-env:root-test'));
  assert.equal(r1.approved, false);

  f.move({ DEFAULTS: '1\n' }, 'defaults');
  f.scenario({ reviewer: verdict(true) });
  const r2 = await f.review();
  assert.equal(r2.approved, true, r2.summary);
  assert.equal(r2.findings.find((x) => x.id === clean.id)?.status, 'closed');

  const g = fixture((p) => {
    p.release.cleanEnvGates = [];
  });
  const gHead = g.move({ 'package.json': JSON.stringify({ scripts: { check: 'exit 1' } }) }, 'pkg');
  ready(g.engine, graphOf({ a: [] }));
  accept(g.engine, g.base, gHead);
  g.scenario({ reviewer: verdict(true) });
  const off = await g.review();
  assert.equal(off.cleanEnv, undefined, 'пустой список выключает проход');
  assert.equal(off.approved, true, off.summary);
});
