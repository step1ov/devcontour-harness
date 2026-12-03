/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call --
 * Тест правит сырой JSON политики до разбора схемой.
 */
/**
 * 0.1.0-alpha.83: gate, покрытый другим gate того же профиля (статический
 * разбор команд и scripts package.json), — совет doctor и пропуск
 * `skipped-covered` в полном прогоне gates; поручения не меняются.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GatePolicy } from '../src/contracts/index.ts';
import {
  coveredSkips,
  gateCoverage,
  gateCoverageAt,
  type ScriptTree,
} from '../src/verification/gate-coverage.ts';
import { checkGates } from '../src/control/gates-check.ts';
import { fullGatesProblem, recordGatesRun } from '../src/control/release-gates.ts';
import { coveredGateNotes } from '../src/control/doctor.ts';
import { engineOf, policyOf } from './engine-fixture.ts';
import { junit, nodeGate, repo } from './git-fixture.ts';

type G = Pick<GatePolicy, 'id' | 'command' | 'kind'> & Partial<GatePolicy>;
const gate = (id: string, command: string, extra: Partial<GatePolicy> = {}): G => ({
  id,
  kind: 'test',
  command: command.split(' '),
  ...extra,
});

/** Монорепозиторий pnpm: корневой test рекурсивен, пакеты — свои test. */
const tree = (root: Record<string, string> = { test: 'pnpm -r run test' }): ScriptTree => ({
  packages: [
    { dir: '.', name: 'mono', scripts: root },
    {
      dir: 'packages/engine',
      name: '@m/engine',
      scripts: { test: 'node --test', lint: 'eslint .' },
    },
    { dir: 'apps/mobile', name: 'mobile', scripts: { test: 'jest --ci', typecheck: 'tsc' } },
    {
      dir: 'apps/pro',
      name: 'pro',
      scripts: { test: 'vitest run', pretest: 'node prep.js', typecheck: 'tsc' },
    },
  ],
  workspace: ['apps/mobile', 'apps/pro', 'packages/engine'],
});
const pairs = (gates: G[], t: ScriptTree) => gateCoverage(gates, t).map((c) => `${c.gate}<${c.by}`);

test('alpha.83: корневой pnpm run test с pnpm -r покрывает test пакетов (фильтр по имени и каталогу, cwd), но не test пакета с pretest', () => {
  const gates = [
    gate('root-test', 'pnpm run test'),
    gate('engine', 'pnpm --filter @m/engine run test'),
    gate('mobile', 'pnpm test', { cwd: 'apps/mobile' }),
    gate('mobile-dir', 'pnpm -C apps/mobile run test'),
    gate('pro', 'pnpm --filter pro test'),
    gate('engine-lint', 'pnpm --filter @m/engine run lint', { kind: 'check' }),
  ];
  assert.deepEqual(pairs(gates, tree()), [
    'engine<root-test',
    'mobile<root-test',
    'mobile<mobile-dir',
    'mobile-dir<root-test',
    'mobile-dir<mobile',
  ]);
  const covers = gateCoverage(gates, tree());
  assert.match(
    covers.find((c) => c.gate === 'engine')!.reason,
    /root-test runs script "test" in packages\/engine/,
  );
});

test('alpha.83: npm --workspaces, yarn workspace и буквальная команда в script; turbo не покрывает', () => {
  // Ревью alpha.83 S4: turbo (кэш, строгий env) — не то же исполнение.
  for (const all of [
    'pnpm turbo run test lint --continue',
    'turbo run test',
    'turbo test',
    'npx turbo run test',
    'pnpm exec turbo run test',
    'yarn turbo run test',
  ])
    assert.deepEqual(
      pairs([gate('all', all), gate('m', 'yarn workspace mobile test')], tree({})),
      [],
      all,
    );
  assert.deepEqual(
    pairs(
      [gate('r', 'pnpm run test'), gate('m', 'yarn workspace mobile test')],
      tree({ test: 'turbo run test' }),
    ),
    [],
    'script корня с turbo',
  );
  assert.deepEqual(
    pairs(
      [gate('all', 'yarn workspaces run test'), gate('m', 'yarn workspace mobile test')],
      tree({}),
    ),
    ['m<all'],
  );
  assert.deepEqual(
    pairs(
      [gate('all', 'npm run test --workspaces'), gate('m', 'npm -w mobile run test')],
      tree({}),
    ),
    ['m<all'],
  );
  // Script корня буквально содержит команду gate (цепочка &&, cd меняет каталог).
  const literal = tree({ check: 'node scripts/scenarios.js && cd apps/mobile && jest --ci' });
  assert.deepEqual(
    pairs(
      [
        gate('check', 'npm run check'),
        gate('scenarios', 'node scripts/scenarios.js'),
        gate('jest', 'jest --ci', { cwd: 'apps/mobile' }),
        gate('jest-root', 'jest --ci'),
      ],
      literal,
    ),
    ['scenarios<check', 'jest<check'],
  );
});

test('alpha.83: нет уверенности — нет покрытия (;, ||, |, аргументы script, фильтр-шаблон, env, UI, dependsOn, артефакты)', () => {
  const none = (root: Record<string, string>, gates: G[]) =>
    assert.deepEqual(pairs(gates, tree(root)), [], JSON.stringify(root));
  const engine = gate('engine', 'pnpm --filter @m/engine run test');
  none({ test: 'pnpm -r run test; true' }, [gate('r', 'pnpm run test'), engine]);
  none({ test: 'pnpm -r run test || true' }, [gate('r', 'pnpm run test'), engine]);
  none({ test: 'pnpm -r run test | tee out' }, [gate('r', 'pnpm run test'), engine]);
  none({ test: 'pnpm -r run test -- --bail' }, [gate('r', 'pnpm run test'), engine]);
  none({ test: 'pnpm --filter "./packages/*" run test' }, [gate('r', 'pnpm run test'), engine]);
  none({ test: 'pnpm -r run test' }, [gate('r', 'pnpm run test --coverage'), engine]);
  none({ test: 'pnpm -r --filter @m/engine run test' }, [gate('r', 'pnpm run test'), engine]);
  none({}, [gate('r', 'pnpm -r run test'), gate('e', 'pnpm --filter @m/engine run test --watch')]);
  none({}, [gate('r', 'env CI=1 pnpm -r run test'), engine]);
  none({ test: 'pnpm -r run test' }, [
    gate('r', 'pnpm run test'),
    { ...engine, ui: { type: 'browser' } } as G,
  ]);
  none({ test: 'pnpm -r run test' }, [
    gate('r', 'pnpm run test'),
    { ...engine, artifacts: ['out'] },
  ]);
  none({ test: 'pnpm -r run test' }, [
    gate('r', 'pnpm run test'),
    engine,
    gate('after', 'node x.js', { dependsOn: ['engine'] }),
  ]);
});

test('ревью alpha.83 B2: #, exit, exec, false и другие слова оболочки в цепочке — нет покрытия', () => {
  const unit = (root: Record<string, string>) =>
    pairs([gate('check', 'npm run check', { kind: 'check' }), gate('unit', 'npm run unit')], {
      ...tree(root),
    });
  const base = { unit: 'node --test' };
  assert.deepEqual(
    unit({ ...base, check: 'npm run lint && npm run unit' }),
    ['unit<check'],
    'контроль',
  );
  for (const check of [
    'npm run lint # && npm run unit',
    'exit 0 && npm run unit',
    'exec eslint . && npm run unit',
    'false && npm run unit',
    'set +e && npm run unit',
    'eval npm && npm run unit',
    'source env.sh && npm run unit',
    '. env.sh && npm run unit',
    ': && npm run unit',
    'export CI=1 && npm run unit',
    'CI=1 npm run lint && npm run unit',
    'trap x EXIT && npm run unit',
    'kill 1 && npm run unit',
    '/usr/bin/false && npm run unit',
    'wait && npm run unit',
  ])
    assert.deepEqual(unit({ ...base, check }), [], check);
});

test('ревью alpha.83 B1: gate с JUnit report не покрыт; check-gate без report — покрыт', () => {
  const report = { type: 'junit' as const, path: 'j.xml' };
  assert.deepEqual(
    pairs(
      [
        gate('root-test', 'pnpm run test', { report }),
        gate('engine', 'pnpm --filter @m/engine run test', { report }),
      ],
      tree(),
    ),
    [],
  );
  assert.deepEqual(
    pairs(
      [
        gate('root-lint', 'pnpm -r run lint', { kind: 'check', report }),
        gate('engine-lint', 'pnpm --filter @m/engine run lint', { kind: 'check' }),
      ],
      tree(),
    ),
    ['engine-lint<root-lint'],
    'покрывающий с report — допустим',
  );
});

test('alpha.83: набор пропуска — из одинаковых остаётся ранний; покрывающий позже покрытого check — только без gates между ними', () => {
  const same = [gate('a', 'node t.js'), gate('b', 'node t.js')];
  assert.deepEqual(
    coveredSkips(same, gateCoverage(same, tree({}))).map((c) => `${c.gate}<${c.by}`),
    ['b<a'],
  );
  const t = tree({ lint: 'pnpm -r run lint' });
  const lint = gate('engine-lint', 'pnpm --filter @m/engine run lint', { kind: 'check' });
  const root = gate('root-lint', 'pnpm run lint', { kind: 'check' });
  const between = gate('build', 'node build.js', { kind: 'check' });
  const skips = (gates: G[]) =>
    coveredSkips(gates, gateCoverage(gates, t)).map((c) => `${c.gate}<${c.by}`);
  assert.deepEqual(skips([root, between, lint]), ['engine-lint<root-lint'], 'покрывающий раньше');
  assert.deepEqual(skips([lint, root]), ['engine-lint<root-lint'], 'соседи');
  assert.deepEqual(skips([lint, between, root]), [], 'check между — исполняется');
  const test2 = gate('engine-test', 'pnpm --filter @m/engine run test');
  const rootTest = gate('root-test', 'pnpm -r run test');
  assert.deepEqual(
    coveredSkips(
      [test2, between, rootTest],
      gateCoverage([test2, between, rootTest], tree({})),
    ).map((c) => c.gate),
    ['engine-test'],
    'test-gate: его исход другим gates не нужен',
  );
});

/** Репозиторий pnpm workspace на диске (только git-объекты, без установки). */
function monorepo() {
  return repo({
    'package.json': JSON.stringify({ name: 'mono', scripts: { test: 'pnpm -r run test' } }),
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'packages/engine/package.json': JSON.stringify({
      name: '@m/engine',
      scripts: { test: 'node --test' },
    }),
    'packages/web/package.json': JSON.stringify({ name: 'web', scripts: { test: 'vitest run' } }),
  });
}

test('alpha.83: разбор scripts на коммите из объектов Git; doctor называет покрытые gates', async () => {
  const r = monorepo();
  const gates = [
    gate('root-test', 'pnpm run test'),
    gate('engine', 'pnpm --filter @m/engine run test'),
    gate('web', 'pnpm test', { cwd: 'packages/web' }),
  ];
  assert.deepEqual(
    (await gateCoverageAt(r.dir, r.head(), gates)).map((c) => `${c.gate}<${c.by}`),
    ['engine<root-test', 'web<root-test'],
  );
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = r.dir;
    p.repositories[0].gates = gates.map((g) => ({
      ...g,
      report: { type: 'junit', path: 'j.xml' },
    }));
  });
  // Ревью alpha.83 B1: gates с JUnit report не пропускаются — заметки нет.
  assert.deepEqual(await coveredGateNotes(policy, '/'), []);
  // Без report у покрытых (test-gate с отчётом нужен профилю — у root-test).
  const plain = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = r.dir;
    p.repositories[0].gates = gates.map((g) =>
      g.id === 'root-test'
        ? { ...g, report: { type: 'junit', path: 'j.xml' } }
        : { ...g, kind: 'check' },
    );
  });
  const notes = await coveredGateNotes(plain, '/');
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /^GATE_COVERED app \(engine — в root-test, web — в root-test\)/);
  assert.match(notes[0]!, /skipped-covered/);
  // Checkout не читается — заметки нет, не отказ.
  const lost = policyOf((p: Record<string, any>) => (p.repositories[0].path = '/nonexistent/x'));
  assert.deepEqual(await coveredGateNotes(lost, '/'), []);
});

test('alpha.83: полный прогон gates не исполняет покрытый gate (skipped-covered, coveredBy) и засчитывается; явный --gate исполняет оба; провал покрывающего — провал прогона', async () => {
  const setup = (script: string) => {
    const r = repo({ 'README.md': 'cov\n' });
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-coverage-')));
    const state = join(root, 'state');
    mkdirSync(state);
    const policy = policyOf((p: Record<string, any>) => {
      p.repositories[0].path = r.dir;
      p.isolation = { mode: 'none', domains: [] };
      const unit = p.repositories[0].gates[0];
      unit.command = nodeGate(script);
      // Покрытый — без report (ревью alpha.83 B1: gate с report не пропускается).
      const again = { ...structuredClone(unit), id: 'unit-again', kind: 'check' };
      delete again.report;
      p.repositories[0].gates.push(again);
    });
    const env = engineOf(policy, state);
    const run = (gates?: string[]) =>
      checkGates({
        policy,
        baseDir: '',
        repoPath: (x) => x.path,
        stateDir: state,
        repositoryId: 'app',
        rev: r.head(),
        ...(gates ? { gates } : {}),
      });
    return { r, policy, env, state, run };
  };
  // Отчёт пишет только gate с report (у покрытого его нет).
  const ok = setup(
    `if (process.env.DEVCONTOUR_REPORT_PATH) ${junit('<testcase classname="app" name="ok"/>')}`,
  );
  const full = await ok.run();
  assert.equal(full.passed, true);
  assert.deepEqual(
    full.gates.map((g) => [g.gate, g.status, g.coveredBy]),
    [
      ['unit', 'passed', undefined],
      ['unit-again', 'skipped-covered', 'unit'],
    ],
  );
  assert.match(full.gates[1]!.message ?? '', /покрыт gate unit/);
  recordGatesRun(ok.env.engine, ok.policy, full);
  assert.equal(
    ok.env.engine.read((v) =>
      fullGatesProblem(
        v,
        ok.state,
        ok.policy,
        ok.policy.repositories[0]!,
        ok.r.head(),
        ok.env.engine.version,
      ),
    ),
    undefined,
    'прогон с покрытым gate — полный и годный',
  );
  const explicit = await ok.run(['unit', 'unit-again']);
  assert.deepEqual(
    explicit.gates.map((g) => g.status),
    ['passed', 'passed'],
    'названные явно — исполняются оба',
  );
  const bad = setup('process.exit(1)');
  const failed = await bad.run();
  assert.equal(failed.passed, false);
  assert.deepEqual(
    failed.gates.map((g) => g.status),
    ['failed', 'skipped-covered'],
  );
  recordGatesRun(bad.env.engine, bad.policy, failed);
  assert.match(
    bad.env.engine.read((v) =>
      fullGatesProblem(
        v,
        bad.state,
        bad.policy,
        bad.policy.repositories[0]!,
        bad.r.head(),
        bad.env.engine.version,
      ),
    ) ?? '',
    /не прошёл: unit$|не прошёл: unit\./,
  );
});
