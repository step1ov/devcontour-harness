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
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type CodeReviewRecord } from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease, type ReleaseReviewInput } from '../src/control/review-release.ts';
import {
  cleanEnvFallbackGates,
  cleanEnvGatesOf,
  foldHeldBack,
  packageManagerOf,
} from '../src/control/release-gates.ts';
import { briefFrameConditions, pairFixGraph, roundBalance } from '../src/control/pair.ts';
import {
  OUTSIDE_RELEASE_NOTE,
  RELEASE_SCOPE_TEXT,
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

test('alpha.85 R2: каскад not-run — одна находка у корня с удержанными gates; удержанный, позже упавший, — обычная новая находка', async () => {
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
  assert.deepEqual(roundBalance(r2, r1), { added: 1, closed: 1 });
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
    readme.map((x) => [x.id, x.status, x.openedIn]),
    [[note.id, 'open', 1]],
    'та же заметка, открыта, не новая',
  );
  const fresh = r2.findings.find((x) => x.path === 'src/photos.js')!;
  assert.equal(fresh.openedIn, 2);
  assert.equal(r2.findings.length, 2);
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

test('alpha.85 R3: gate зелёный с переменными политики и красный в чистом окружении — блокирующая находка; .env дерева не помогает; исправление закрывает', async () => {
  const check = `const fs = require('fs');
const clean = !process.env.APP_MODE;
if (clean && fs.existsSync('.env')) { console.error('.env present in a clean run'); process.exit(3); }
const leaked = Object.keys(process.env).filter((k) => /^(HARNESS_|DEVCONTOUR_|FIXTURE_)/.test(k) && !/(REPORT_PATH|PROCESS_MARK|PROCESS_HOST)$/.test(k));
if (clean && leaked.length) { console.error('leaked: ' + leaked.join(',')); process.exit(4); }
if (clean && !fs.existsSync('DEFAULTS')) { console.error('APP_MODE is not set'); process.exit(1); }
${junit('<testcase classname="app" name="ok"/>')}`;
  const f = fixture((p) => {
    p.repositories[0].environment = { values: { APP_MODE: 'dev' } };
    p.repositories[0].gates[0].command = [process.execPath, '-e', check];
    // Подготовка пишет .env (как генератор окружения): чистый проход его убирает.
    p.repositories[0].prepare = [
      {
        id: 'dotenv',
        command: [process.execPath, '-e', "require('fs').writeFileSync('.env','APP_MODE=dev\\n')"],
      },
    ];
    p.release.cleanEnvGates = ['unit'];
  });
  ready(f.engine, graphOf({ a: [] }));
  accept(f.engine, f.base, f.head);
  f.scenario({ reviewer: verdict(true) });
  const r1 = await f.review();
  assert.equal(r1.approved, false, r1.summary);
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:unit')!;
  assert.ok(clean, JSON.stringify(r1.findings));
  assert.equal(clean.severity, 'blocking');
  assert.equal(clean.path, 'clean-env:unit');
  assert.match(clean.message, /passes in the full gates run but fails in a clean environment/);
  assert.match(clean.message, /APP_MODE is not set/);
  assert.equal(gateRules(r1).length, 0, 'полный прогон зелёный');
  assert.equal(r1.gatesRun?.passed, true);
  assert.deepEqual(
    r1.gatesRun?.cleanEnv && {
      gates: r1.gatesRun.cleanEnv.gates,
      passed: r1.gatesRun.cleanEnv.passed,
    },
    {
      gates: ['unit'],
      passed: false,
    },
  );

  f.move({ DEFAULTS: '1\n' }, 'defaults');
  f.scenario({ reviewer: verdict(true) });
  const r2 = await f.review();
  assert.equal(r2.approved, true, r2.summary);
  const closed = r2.findings.find((x) => x.id === clean.id)!;
  assert.equal(closed.status, 'closed');
  assert.match(closed.basis ?? '', /^controller: gate passed in a clean environment/);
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
    { id: 'clean-env:check', kind: 'check', command: ['pnpm', 'run', 'check'], timeoutMs: 600_000 },
    { id: 'clean-env:test', kind: 'check', command: ['pnpm', 'run', 'test'], timeoutMs: 600_000 },
  ]);
  assert.equal(packageManagerOf({ packageManager: 'yarn@4.1.0' }, ['pnpm-lock.yaml']), 'yarn');
  assert.equal(packageManagerOf({ packageManager: 'bun@1' }, ['yarn.lock']), 'yarn');
  assert.equal(packageManagerOf({}, ['package-lock.json']), 'npm');
  assert.equal(packageManagerOf({}, []), 'npm');
  // Только test — один gate; нет сценариев, нет файла, не JSON — ничего.
  assert.deepEqual(
    cleanEnvFallbackGates({}, repo, pkg({ scripts: { test: 'x' } }), []).map((g) => g.id),
    ['clean-env:test'],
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
  const check = `if (!process.env.APP_MODE && !require('fs').existsSync('DEFAULTS')) { console.error('APP_MODE is not set'); process.exit(1); }`;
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
  assert.deepEqual(r1.gatesRun?.cleanEnv?.gates, ['clean-env:check', 'clean-env:test']);
  assert.equal(r1.gatesRun?.cleanEnv?.passed, false, JSON.stringify(r1.gatesRun));
  assert.equal(r1.gatesRun?.passed, true, 'полный прогон зелёный');
  const clean = r1.findings.find((x) => x.rule === 'controller-clean-env:clean-env:check')!;
  assert.ok(clean, JSON.stringify(r1.findings));
  assert.equal(clean.severity, 'blocking');
  assert.match(clean.message, /root package\.json script "check"/);
  assert.match(clean.message, /\(exit 1\)/);
  assert.match(clean.message, /Command: npm run check\./);
  assert.ok(!r1.findings.some((x) => x.rule === 'controller-clean-env:clean-env:test'));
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
  assert.equal(off.gatesRun?.cleanEnv, undefined, 'пустой список выключает проход');
  assert.equal(off.approved, true, off.summary);
});
