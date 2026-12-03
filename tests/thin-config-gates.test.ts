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
import {
  applicableCheap,
  cheapGate,
  configChangedGates,
  packageScript,
  releaseFixCandidates,
  releaseFixGates,
  releaseFixHandover,
  sameGateRun,
} from '../src/thin/config-gates.ts';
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

test('ревью alpha.80 M1/L7: значения флагов менеджера — не имя script; выбор пакета; bun test — не script', () => {
  assert.deepEqual(packageScript(gate('a', ['pnpm', '--filter', '@oim/web', 'run', 'build'])), {
    dir: undefined,
    script: 'build',
    selector: '@oim/web',
  });
  assert.deepEqual(packageScript(gate('a', ['pnpm', '-F', 'web', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
    selector: 'web',
  });
  assert.deepEqual(packageScript(gate('a', ['pnpm', '--filter=./apps/web', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
    selector: './apps/web',
  });
  assert.deepEqual(packageScript(gate('a', ['npm', '--workspace', 'site', 'run', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
    selector: 'site',
  });
  assert.deepEqual(packageScript(gate('a', ['npm', '-w', 'site', 'test'])), {
    dir: undefined,
    script: 'test',
    selector: 'site',
  });
  assert.deepEqual(packageScript(gate('a', ['npm', '--loglevel', 'silent', 'run', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
  });
  assert.deepEqual(packageScript(gate('a', ['pnpm', '-C', 'apps/web', 'e2e'])), {
    dir: 'apps/web',
    script: 'e2e',
  });
  assert.deepEqual(packageScript(gate('a', ['yarn', 'workspace', 'web', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
    selector: 'web',
  });
  assert.deepEqual(packageScript(gate('a', ['yarn', 'workspace', 'web', 'run', 'e2e'])), {
    dir: undefined,
    script: 'e2e',
    selector: 'web',
  });
  assert.equal(packageScript(gate('a', ['bun', 'test'])), undefined);
  assert.deepEqual(packageScript(gate('a', ['bun', 'run', 'test'])), {
    dir: undefined,
    script: 'test',
  });
});

test('ревью alpha.80 M1: выбор пакета — его package.json и конфигурация раннера по графу workspace; не нашёлся — любой package.json с изменённым script; --config="…" без кавычек', async () => {
  const r = repo({
    'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'] }),
    'apps/web/package.json': JSON.stringify({
      name: '@oim/web',
      scripts: { e2e: 'playwright test' },
    }),
    'apps/site/package.json': JSON.stringify({
      name: '@oim/site',
      scripts: { e2e: 'playwright test --config="pw/e2e.config.ts"' },
    }),
  });
  const base = r.head();
  const gates = [
    gate('web-e2e', ['pnpm', '--filter', '@oim/web', 'run', 'e2e'], { kind: 'test' }),
    gate('site-e2e', ['pnpm', '--filter', './apps/site', 'e2e'], { kind: 'test' }),
    gate('glob-e2e', ['pnpm', '--filter', '@oim/*', 'e2e'], { kind: 'test' }),
  ];
  write(r.dir, {
    'apps/web/playwright.config.ts': 'export default {}\n',
    'apps/site/pw/e2e.config.ts': 'export default {}\n',
  });
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'configs');
  const head = r.head();
  const changed = r.git('diff', '--name-only', base, head).split('\n');
  const at = { cwd: r.dir, from: base, to: head };
  assert.deepEqual(await configChangedGates(gates, [], changed, at), [
    { gate: 'web-e2e', paths: ['apps/web/playwright.config.ts'] },
    { gate: 'site-e2e', paths: ['apps/site/pw/e2e.config.ts'] },
  ]);
  // Нерешённый выбор (glob): изменённый script того же имени в любом package.json.
  write(r.dir, {
    'apps/site/package.json': JSON.stringify({
      name: '@oim/site',
      scripts: { e2e: 'playwright test --reporter=junit' },
    }),
  });
  r.git('commit', '-q', '-am', 'script');
  const next = r.head();
  const touched = r.git('diff', '--name-only', head, next).split('\n');
  assert.deepEqual(
    await configChangedGates(gates, [], touched, { cwd: r.dir, from: head, to: next }),
    [
      { gate: 'site-e2e', paths: ['apps/site/package.json'] },
      { gate: 'glob-e2e', paths: ['apps/site/package.json'] },
    ],
  );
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
    gate('site-browser', ['npm', 'run', 'e2e'], { dependsOn: ['build'], kind: 'test' }),
    // Без dependsOn: предпосылки — более ранние check gates профиля (build; unit в поручении).
    gate('admin-browser', ['npx', 'playwright', 'test', '-c', 'admin/pw.config.ts'], {
      kind: 'test',
    }),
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

test('ревью alpha.80 M2: предпосылки по порядку профиля (без dependsOn) — тоже; --config="…" без кавычек', async () => {
  const { gateConfigPaths } = await import('../src/planning/check.ts');
  assert.deepEqual(
    gateConfigPaths({ command: ['playwright', 'test', '--config="e2e/pw.config.ts"'] }),
    ['e2e/pw.config.ts'],
  );
  const gates = [
    gate('prepare-db', ['node', 'db.js']),
    gate('unit', ['node', 'unit.js']),
    gate('e2e', ['npx', 'playwright', 'test', '-c', 'e2e/pw.config.ts'], { kind: 'test' }),
  ];
  const at = { cwd: '/nonexistent', from: 'a', to: 'b' };
  assert.deepEqual(await configChangedGates(gates, ['unit'], ['e2e/pw.config.ts'], at), [
    { gate: 'prepare-db', paths: [], prerequisiteOf: 'e2e' },
    { gate: 'e2e', paths: ['e2e/pw.config.ts'] },
  ]);
});

test('alpha.82: releaseFixGates — дешёвые вне исполненных, с предпосылками, в порядке профиля; ui и test — не дешёвые', () => {
  const ui = { type: 'browser' } as GatePolicy['ui'];
  const gates = [
    gate('lint', ['npm', 'run', 'lint']),
    gate('env-check', ['pnpm', 'run', 'env:check'], { when: { always: true } }),
    gate('unit', ['npm', 'test']),
    gate('browser', ['npx', 'playwright', 'test'], { ui }),
    { id: 'suite', kind: 'test', command: ['npm', 'run', 'suite'] } as unknown as GatePolicy,
  ];
  assert.deepEqual(
    gates.filter(cheapGate).map((g) => g.id),
    ['lint', 'env-check', 'unit'],
    'ui gate и test gate — не дешёвые',
  );
  // Исполнен свой `unit`; `env-check` — дешёвый вне исполненных, его
  // предпосылка `lint` (более ранний check профиля) — тоже.
  assert.deepEqual(
    releaseFixGates(gates, ['unit'], ['env-check']),
    [{ gate: 'lint', prerequisiteOf: 'env-check' }, { gate: 'env-check' }],
    'предпосылка раньше, в порядке профиля',
  );
  // Gate из списка изменённой конфигурации (в scope) не повторяется.
  assert.deepEqual(
    releaseFixGates(gates, ['unit', 'lint', 'env-check'], ['lint', 'env-check']),
    [],
    'исполненные и выбранные по конфигурации gates — не дважды',
  );
  assert.deepEqual(
    releaseFixGates(gates, ['unit'], ['env-check', 'lint']),
    [{ gate: 'lint' }, { gate: 'env-check' }],
    'дешёвый сам по себе — без пометки предпосылки',
  );
});

test('alpha.82: releaseFixHandover — раунд ревью выпуска после прежнего release done', () => {
  const view = (reviews: { kind: string; at: string }[], doneAt?: string) =>
    ({
      locals: (k: string) => (k === 'code-reviews' ? reviews.map((value) => ({ value })) : []),
      local: (k: string) => (k === 'lead' && doneAt ? { release: { doneAt } } : undefined),
    }) as unknown as Parameters<typeof releaseFixHandover>[0];
  assert.equal(releaseFixHandover(view([])), false, 'раундов нет — не исправление');
  assert.equal(
    releaseFixHandover(view([{ kind: 'code', at: '2026-12-01T10:00:00.000Z' }])),
    false,
    'ревью ветки — не ревью выпуска',
  );
  assert.equal(
    releaseFixHandover(view([{ kind: 'release', at: '2026-12-01T10:00:00.000Z' }])),
    true,
    'раунд выпуска без прежнего итога',
  );
  assert.equal(
    releaseFixHandover(
      view([{ kind: 'release', at: '2026-12-01T10:00:00.000Z' }], '2026-12-01T11:00:00.000Z'),
    ),
    false,
    'раунд прежнего выпуска не считается',
  );
  assert.equal(
    releaseFixHandover(
      view(
        [
          { kind: 'release', at: '2026-12-01T10:00:00.000Z' },
          { kind: 'release', at: '2026-12-01T12:00:00.000Z' },
        ],
        '2026-12-01T11:00:00.000Z',
      ),
    ),
    true,
    'раунд нынешнего выпуска',
  );
});

test('alpha.82: applicableCheap — when.always и gate без when исполняются; when.paths — только если правка их задела; без записей', async () => {
  const r = repo({ 'src/a.js': '1\n', 'docs/a.md': 'a\n' });
  const base = r.head();
  write(r.dir, { 'src/a.js': '2\n' });
  r.git('commit', '-q', '-am', 'src');
  const head = r.head();
  const gates = [
    gate('env-check', ['node', 'env.js'], { when: { always: true } }),
    gate('lint', ['node', 'lint.js']),
    gate('src-check', ['node', 'src.js'], { when: { paths: ['src/**'] } }),
    // Последний: более ранний check — предпосылка исполняемого и исполнился бы.
    gate('docs-check', ['node', 'docs.js'], { when: { paths: ['docs/**'] } }),
  ];
  const repoOf = { gates, protectedPaths: ['.github/'] };
  assert.deepEqual(
    await applicableCheap(repoOf, gates, r.dir, [{ from: base, to: head }]),
    { run: ['env-check', 'lint', 'src-check'], skipped: ['docs-check'] },
    'docs/ не задеты — docs-check пропущен',
  );
  assert.deepEqual(
    await applicableCheap(repoOf, [], r.dir, [{ from: base, to: head }]),
    { run: [], skipped: [] },
    'без кандидатов — пусто',
  );
});

// Ревью a82 M1: неявные предпосылки дешёвого gate — только дешёвые и
// применимые; явный `dependsOn` — всегда.
test('ревью a82 M1: releaseFixGates — ранний ui-gate и неприменимый check не тянутся неявно; явный dependsOn — да', () => {
  const ui = { type: 'browser' } as GatePolicy['ui'];
  const gates = [
    gate('docs-check', ['npm', 'run', 'docs'], { when: { paths: ['docs/**'] } }),
    gate('browser', ['npx', 'playwright', 'test'], { ui }),
    gate('env-check', ['pnpm', 'run', 'env:check'], { when: { always: true } }),
  ];
  assert.deepEqual(
    releaseFixGates(gates, [], ['env-check'], ['docs-check']).map((g) => g.gate),
    ['env-check'],
    'ни ui-gate, ни неприменимый check не исполняются предпосылкой',
  );
  const explicit = [
    gates[1]!,
    gate('env-check', ['pnpm', 'run', 'env:check'], { dependsOn: ['browser'] }),
  ];
  assert.deepEqual(
    releaseFixGates(explicit, [], ['env-check']).map((g) => g.gate),
    ['browser', 'env-check'],
    'явная предпосылка исполняется',
  );
});

test('ревью alpha.83 N4/B3: sameGateRun — та же команда, каталог, вид и report; двойник неисполненного gate — кандидат', () => {
  const cmd = ['node', 'lint.js'];
  const report = { type: 'junit' as const, path: 'l.xml' };
  assert.equal(sameGateRun(gate('a', cmd), gate('b', cmd, { cwd: '.' })), true);
  assert.equal(sameGateRun(gate('a', cmd), gate('b', cmd, { kind: 'test' })), false, 'вид');
  assert.equal(sameGateRun(gate('a', cmd), gate('b', cmd, { report })), false, 'report у одного');
  assert.equal(
    sameGateRun(gate('a', cmd, { report }), gate('b', cmd, { report: { ...report } })),
    true,
    'одинаковый report',
  );
  assert.equal(
    sameGateRun(gate('a', cmd, { report }), gate('b', cmd, { report: { ...report, path: 'x' } })),
    false,
  );
  const order = gate('lint', cmd, { when: { paths: ['docs/**'] } });
  const copy = gate('lint-copy', cmd);
  const withReport = gate('lint-report', cmd, { report });
  const repoGates = [order, copy, withReport];
  assert.deepEqual(releaseFixCandidates(repoGates, [order]), {
    candidates: [withReport],
    duplicates: [{ gate: 'lint-copy', of: 'lint' }],
  });
  assert.deepEqual(
    releaseFixCandidates(repoGates, [order], new Set(), []),
    { candidates: [copy, withReport], duplicates: [] },
    'gate поручения не исполнен — двойник исполняется; сам он — нет',
  );
});
