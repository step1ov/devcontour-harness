import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gateProbePrompt, ReviewProbes, type ProbeSpec } from '../src/agents/review-probe.ts';
import { approve, implement, setup } from './runner-fixture.ts';
import { write } from './git-fixture.ts';

type Made = Awaited<ReturnType<ReturnType<typeof setup>['runner']['probeCopy']>>;
const made = (c: Made) => {
  assert.ok('cwd' in c, 'копия создана: ' + JSON.stringify(c));
  return c;
};

const spec = (cwd: string, candidate: string, dir: string, name: string): ProbeSpec => ({
  cwd,
  controller: [],
  readable: [cwd, candidate],
  isolation: { mode: 'none', domains: [] },
  harnessMode: 'light',
  commandTimeoutMs: 30000,
  budgetMs: 120000,
  deadline: Date.now() + 600000,
  env: ['PATH', 'HOME'],
  secrets: [],
  settingsDir: join(dir, 'settings-' + name),
  log: join(dir, name + '.jsonl'),
  writable: true,
});

// P-ii1-3: в pnpm-монорепозитории ссылки workspace в `node_modules` (корня и
// пакетов) вели из копии в пакеты кандидата: модуль `@acme/lib` разрешался в
// исходники кандидата, а не копии (два экземпляра пакета, сборка копии не
// видна, tsc с project references — файлы вне проекта). Внешние пакеты
// (`.pnpm`) по-прежнему — ссылки на кандидата.
test('P-ii1-3: ссылки workspace в node_modules копии ведут в пакеты копии; внешние пакеты — в хранилище кандидата; разрешение модулей node — как в дереве writer', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const repo = ctx.repo.dir;
  write(repo, {
    '.gitignore': 'node_modules/\n',
    'package.json': '{"name":"root","private":true}\n',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/lib/package.json': '{"name":"@acme/lib","main":"index.js"}\n',
    'packages/lib/index.js': 'module.exports = __filename;\n',
    'packages/app/package.json': '{"name":"@acme/app"}\n',
    'node_modules/.pnpm/zod@1.0.0/node_modules/zod/package.json': '{"name":"zod","main":"i.js"}\n',
    'node_modules/.pnpm/zod@1.0.0/node_modules/zod/i.js': 'module.exports = __filename;\n',
    'node_modules/.modules.yaml': 'layout: 5\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'workspace');
  mkdirSync(join(repo, 'node_modules/@acme'), { recursive: true });
  mkdirSync(join(repo, 'packages/app/node_modules/@acme'), { recursive: true });
  // Ссылки как у pnpm: относительные; ещё одна — абсолютная (другие менеджеры).
  symlinkSync('../../packages/lib', join(repo, 'node_modules/@acme/lib'));
  symlinkSync('.pnpm/zod@1.0.0/node_modules/zod', join(repo, 'node_modules/zod'));
  symlinkSync('../../../lib', join(repo, 'packages/app/node_modules/@acme/lib'));
  symlinkSync(join(repo, 'packages/lib'), join(repo, 'packages/app/node_modules/@acme/abs'));
  symlinkSync(
    '../../../node_modules/.pnpm/zod@1.0.0/node_modules/zod',
    join(repo, 'packages/app/node_modules/zod'),
  );
  symlinkSync('../../../no-such-package', join(repo, 'packages/app/node_modules/@acme/gone'));
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const before = ctx.repo.git('status', '--porcelain', '--untracked-files=all', '--ignored');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-ws-')));
  const copy = made(await ctx.runner.probeCopy(repo, sha, dir));
  const root = realpathSync(copy.cwd);
  const real = (p: string) => realpathSync(join(copy.cwd, p));
  for (const p of [
    'node_modules/@acme/lib',
    'packages/app/node_modules/@acme/lib',
    'packages/app/node_modules/@acme/abs',
  ])
    assert.equal(real(p), join(root, 'packages/lib'), p + ' — пакет копии');
  for (const p of ['node_modules/zod', 'packages/app/node_modules/zod'])
    assert.equal(
      real(p),
      join(realpathSync(repo), 'node_modules/.pnpm/zod@1.0.0/node_modules/zod'),
      p + ' — хранилище кандидата',
    );
  assert.ok(lstatSync(join(copy.cwd, 'node_modules/@acme')).isDirectory());
  assert.ok(!lstatSync(join(copy.cwd, 'node_modules/@acme')).isSymbolicLink());
  // Ссылка в никуда остаётся ссылкой на кандидата (как прежде), не теряется.
  assert.ok(lstatSync(join(copy.cwd, 'packages/app/node_modules/@acme/gone')).isSymbolicLink());
  // node из пакета копии разрешает workspace-пакет в копию, внешний — в хранилище.
  const resolved = execFileSync(
    process.execPath,
    ['-p', "require('@acme/lib') + '\\n' + require('zod')"],
    { cwd: join(copy.cwd, 'packages/app'), encoding: 'utf8' },
  )
    .trim()
    .split('\n');
  assert.equal(resolved[0], join(root, 'packages/lib/index.js'));
  assert.match(resolved[1]!, /node_modules\/\.pnpm\/zod@1\.0\.0\/node_modules\/zod\/i\.js$/);
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  // Сборка в копии видна потребителю копии и не трогает кандидата.
  const r = await new ReviewProbes(spec(copy.cwd, repo, dir, 'build')).run({
    argv: [
      'sh',
      '-c',
      'echo \'module.exports = "built";\' > packages/lib/index.js && cd packages/app && node -p "require(\'@acme/lib\')"',
    ],
  });
  assert.equal(r.status, 'passed', r.stderr);
  assert.match(r.stdout, /built/);
  assert.equal(
    readFileSync(join(repo, 'packages/lib/index.js'), 'utf8'),
    'module.exports = __filename;\n',
  );
  assert.equal(
    ctx.repo.git('status', '--porcelain', '--untracked-files=all', '--ignored'),
    before,
    'кандидат не изменён',
  );
  await copy.dispose();
  ctx.store.close();
});

// P-ii1-3: репортеры проекта и проверки с настоящими сервисами пишут в
// `.reports` (JUnit, квитанции сервисов) не только по пути отчёта gate. В
// копии этот каталог (и каталог пути отчёта gate) — рабочий: свои каталоги,
// файлы — копии, записи не уходят в кандидата и не получают EPERM.
test('P-ii1-3: .reports и каталоги путей отчётов gates — рабочие каталоги копии; запись репортеров и квитанций — в копию', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const repo = ctx.repo.dir;
  write(repo, {
    '.gitignore': '.reports/\ntest-results/\nnode_modules/\n',
    'package.json': '{"name":"root"}\n',
    '.reports/junit.xml': '<testsuite/>\n',
    '.reports/services/receipt.json': '{"old":true}\n',
    '.reports/vitest/unit.xml': '<testsuite/>\n',
    'test-results/unit/junit.xml': '<testsuite/>\n',
    'test-results/unit/trace.txt': 'old\n',
    'test-results/other.txt': 'keep\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'reports');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const before = ctx.repo.git('status', '--porcelain', '--untracked-files=all', '--ignored');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-reports-')));
  const copy = made(
    await ctx.runner.probeCopy(repo, sha, dir, [
      '.reports/junit.xml',
      'test-results/unit/junit.xml',
    ]),
  );
  const own = (p: string) => {
    const st = lstatSync(join(copy.cwd, p));
    assert.ok(!st.isSymbolicLink(), p + ' — не ссылка на кандидата');
    return st;
  };
  for (const d of ['.reports', '.reports/services', '.reports/vitest', 'test-results/unit'])
    assert.ok(own(d).isDirectory(), d);
  // Прежние отчёты кандидата в рабочих каталогах не переносятся ссылкой.
  assert.ok(!existsSync(join(copy.cwd, '.reports/junit.xml')), 'отчёт gate не перенесён');
  assert.ok(!existsSync(join(copy.cwd, 'test-results/unit/junit.xml')));
  assert.ok(own('node_modules').isDirectory());
  assert.ok(lstatSync(join(copy.cwd, 'node_modules/dep')).isSymbolicLink(), 'пакеты — ссылки');
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  const r = await new ReviewProbes(spec(copy.cwd, repo, dir, 'write')).run({
    argv: [
      'sh',
      '-c',
      [
        'mkdir -p .reports/services .reports/vitest test-results/unit',
        'echo new > .reports/services/receipt.json',
        'echo new > .reports/vitest/unit.xml',
        'echo new > .reports/junit.xml',
        'echo new > test-results/unit/trace.txt',
        'echo new > .reports/fresh.json',
      ].join(' && '),
    ],
  });
  assert.equal(r.status, 'passed', r.stderr);
  assert.equal(readFileSync(join(copy.cwd, '.reports/services/receipt.json'), 'utf8'), 'new\n');
  assert.equal(
    readFileSync(join(repo, '.reports/services/receipt.json'), 'utf8'),
    '{"old":true}\n',
  );
  assert.equal(readFileSync(join(repo, '.reports/vitest/unit.xml'), 'utf8'), '<testsuite/>\n');
  assert.equal(readFileSync(join(repo, 'test-results/unit/trace.txt'), 'utf8'), 'old\n');
  assert.ok(!existsSync(join(repo, '.reports/fresh.json')));
  assert.equal(
    ctx.repo.git('status', '--porcelain', '--untracked-files=all', '--ignored'),
    before,
    'кандидат не изменён',
  );
  await copy.dispose();
  ctx.store.close();
});

// Ревью alpha.83: ссылки workspace ставятся после всех элементов копии; если
// под каталогом пакета что-то не перенесено (предел копии выходов сборки), пакет
// копии неполон — ссылка ведёт в пакет кандидата, как до alpha.83.
test('ревью alpha.83: пакет workspace с не перенесённым выходом сборки (предел копии) — ссылка на пакет кандидата; полный пакет — в копию', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const repo = ctx.repo.dir;
  write(repo, {
    '.gitignore': 'node_modules/\ndist/\n',
    'package.json': '{"name":"root","private":true}\n',
    'packages/big/package.json': '{"name":"@acme/big","main":"dist/0.js"}\n',
    'packages/small/package.json': '{"name":"@acme/small","main":"dist/index.js"}\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'workspace');
  const many: Record<string, string> = {};
  for (let i = 0; i < 2001; i++) many[`packages/big/dist/${i}.js`] = 'x';
  write(repo, { ...many, 'packages/small/dist/index.js': 'module.exports = 1;\n' });
  mkdirSync(join(repo, 'node_modules/@acme'), { recursive: true });
  symlinkSync('../../packages/big', join(repo, 'node_modules/@acme/big'));
  symlinkSync('../../packages/small', join(repo, 'node_modules/@acme/small'));
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-ws-budget-')));
  const copy = made(await ctx.runner.probeCopy(repo, sha, dir));
  const root = realpathSync(copy.cwd);
  assert.ok(
    copy.dropped?.entries.some((e) => e.path === 'packages/big/dist' && e.reason === 'budget'),
    JSON.stringify(copy.dropped),
  );
  const real = (p: string) => realpathSync(join(copy.cwd, p));
  assert.equal(real('node_modules/@acme/big'), join(realpathSync(repo), 'packages/big'));
  assert.equal(real('node_modules/@acme/small'), join(root, 'packages/small'));
  assert.ok(existsSync(join(copy.cwd, 'packages/small/dist/index.js')));
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  await copy.dispose();
  ctx.store.close();
});

// Ревью alpha.83: каталог пути отчёта gate становится рабочим, только если он не
// отслеживается git. Отслеживаемый каталог пакета (`packages/web/junit.xml`)
// рабочим не становится: его выход сборки — копия целиком, а не пустые каталоги.
test('ревью alpha.83: отслеживаемый каталог пакета с отчётом gate — не рабочий каталог; его dist копируется целиком; неотслеживаемый каталог отчёта и .reports — рабочие', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const repo = ctx.repo.dir;
  write(repo, {
    '.gitignore': 'dist/\njunit.xml\ntest-results/\n.reports/\n',
    'package.json': '{"name":"root"}\n',
    'packages/web/package.json': '{"name":"web"}\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'web');
  write(repo, {
    'packages/web/dist/assets/app.js': 'built\n',
    'packages/web/dist/index.html': '<html/>\n',
    'packages/web/junit.xml': '<testsuite/>\n',
    'test-results/unit/trace.txt': 'old\n',
    '.reports/services/receipt.json': '{}\n',
  });
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-tracked-report-')));
  const copy = made(
    await ctx.runner.probeCopy(repo, sha, dir, [
      'packages/web/junit.xml',
      'test-results/unit/junit.xml',
    ]),
  );
  assert.equal(
    readFileSync(join(copy.cwd, 'packages/web/dist/assets/app.js'), 'utf8'),
    'built\n',
    'dist пакета — копия целиком, вложенные каталоги не пустые',
  );
  assert.ok(!lstatSync(join(copy.cwd, 'packages/web/dist')).isSymbolicLink());
  assert.ok(!existsSync(join(copy.cwd, 'packages/web/junit.xml')), 'отчёт gate не перенесён');
  assert.ok(
    !copy.dropped?.entries.some((e) => e.path.startsWith('packages/web')),
    JSON.stringify(copy.dropped),
  );
  for (const d of ['test-results/unit', '.reports/services']) {
    const st = lstatSync(join(copy.cwd, d));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), d + ' — рабочий каталог');
  }
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  await copy.dispose();
  ctx.store.close();
});

test('P-ii1-3: запрос reviewer в записываемой копии не называет .reports только для чтения; без копии — прежнее предупреждение о EPERM', () => {
  const gates = [
    {
      id: 'unit',
      kind: 'test' as const,
      command: ['npm', 'test'],
      timeoutMs: 1000,
      report: { type: 'junit' as const, path: '.reports/junit.xml' },
    },
  ];
  const copy = gateProbePrompt(gates, true);
  assert.doesNotMatch(copy, /read-only|EPERM/);
  assert.match(copy, /copy and its \.reports are writable/);
  assert.match(gateProbePrompt(gates), /\.reports are read-only/);
});
