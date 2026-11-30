/**
 * 0.1.0-alpha.80: какие gates вне поручения исполняет сдача потока solo —
 * gates, чьё определение задевает правка работы (база..кандидат):
 * конфигурация раннера (как совет THIN_GATE_CONFIG) и script `package.json`,
 * которым gate зовёт раннер; их предпосылки — тоже, в порядке профиля.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GatePolicy } from '../src/contracts/index.ts';
import { configChangedGates, packageScript } from '../src/thin/config-gates.ts';
import { repo, write } from './git-fixture.ts';

const gate = (id: string, command: string[], extra: Partial<GatePolicy> = {}) =>
  ({ id, kind: 'check', command, ...extra }) as GatePolicy;

test('packageScript: npm run, npm test, pnpm без run, --prefix; прочие команды — нет', () => {
  assert.deepEqual(packageScript(gate('a', ['npm', 'run', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
  });
  assert.deepEqual(packageScript(gate('a', ['npm', 'test'], { cwd: 'web' })), {
    dir: 'web',
    script: 'test',
  });
  assert.deepEqual(packageScript(gate('a', ['pnpm', 'e2e'])), { dir: undefined, script: 'e2e' });
  assert.deepEqual(packageScript(gate('a', ['npm', '--prefix', 'site', 'run', 'e2e'])), {
    dir: 'site',
    script: 'e2e',
  });
  assert.equal(packageScript(gate('a', ['npm', 'exec', 'x'])), undefined);
  assert.equal(packageScript(gate('a', ['npx', 'playwright', 'test'])), undefined);
  assert.equal(packageScript(gate('a', ['node', 'run.js'])), undefined);
});

test('configChangedGates: конфигурация раннера, script package.json и предпосылки; gates поручения не берутся', async () => {
  const r = repo({
    'package.json': JSON.stringify({ scripts: { e2e: 'playwright test', unit: 'vitest run' } }),
    'README.md': 'app\n',
  });
  const base = r.head();
  const gates = [
    gate('build', ['npm', 'run', 'build']),
    gate('unit', ['npm', 'run', 'unit']),
    gate('site-browser', ['npm', 'run', 'e2e'], { dependsOn: ['build'] }),
    gate('admin-browser', ['npx', 'playwright', 'test', '-c', 'admin/pw.config.ts']),
    gate('lint', ['node', 'lint.js']),
  ];
  // Новый playwright.config.ts в корне — конфигурация site-browser (через script).
  write(r.dir, { 'playwright.config.ts': 'export default {}\n', 'admin/pw.config.ts': 'x\n' });
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'configs');
  const head = r.head();
  const changed = r.git('diff', '--name-only', base, head).split('\n');
  const out = await configChangedGates(gates, ['unit'], changed, {
    cwd: r.dir,
    from: base,
    to: head,
  });
  assert.deepEqual(out, [
    { gate: 'build', paths: [], prerequisiteOf: 'site-browser' },
    { gate: 'site-browser', paths: ['playwright.config.ts'] },
    { gate: 'admin-browser', paths: ['admin/pw.config.ts'] },
  ]);
  // Предпосылка уже в поручении — не повторяется.
  const scoped = await configChangedGates(gates, ['build', 'unit'], changed, {
    cwd: r.dir,
    from: base,
    to: head,
  });
  assert.deepEqual(
    scoped.map((g) => g.gate),
    ['site-browser', 'admin-browser'],
  );
  // Изменённый текст script — gate его определения; package.json без смены script — нет.
  write(r.dir, {
    'package.json': JSON.stringify({
      scripts: { e2e: 'playwright test --reporter=junit', unit: 'vitest run' },
      dependencies: { a: '1' },
    }),
  });
  r.git('commit', '-q', '-am', 'script');
  const next = r.head();
  const touched = r.git('diff', '--name-only', head, next).split('\n');
  const script = await configChangedGates(gates, ['build', 'unit'], touched, {
    cwd: r.dir,
    from: head,
    to: next,
  });
  assert.deepEqual(script, [{ gate: 'site-browser', paths: ['package.json'] }]);
  // Правка без файлов определения — ничего.
  assert.deepEqual(
    await configChangedGates(gates, [], ['src/a.ts'], { cwd: r.dir, from: head, to: next }),
    [],
  );
});
