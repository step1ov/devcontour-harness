/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return --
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
import { foldHeldBack } from '../src/control/release-gates.ts';
import { roundBalance } from '../src/control/pair.ts';
import { engineOf, graphOf, policyOf, ready } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { verdict } from './review-fixture.ts';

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
