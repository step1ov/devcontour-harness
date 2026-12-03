import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewProbes, type ProbeSpec } from '../src/agents/review-probe.ts';
import { isolationSupport } from '../src/environment/isolation.ts';
import { controllerTemp } from '../src/environment/controller-temp.ts';
import { approve, implement, setup } from './runner-fixture.ts';
import { copyNoFollow } from '../src/engine/runner.ts';
import { write } from './git-fixture.ts';

const probeDirs = () => readdirSync(controllerTemp.dir()).filter((n) => n.startsWith('hx-probe-'));

type Copy = {
  cwd: string;
  links: string[];
  dropped?: { count: number };
  dispose: () => Promise<void>;
};
const made = (c: Awaited<ReturnType<ReturnType<typeof setup>['runner']['probeCopy']>>): Copy => {
  assert.ok('cwd' in c, 'копия создана: ' + JSON.stringify(c));
  return c;
};

test('A4, ревью A1 M3: копия коммита чиста для git status, видит игнорируемые файлы кандидата (node_modules, .env); дерево кандидата не меняется; копия убирается', async (t) => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'node_modules/\n.env\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
    '.env': 'API_URL=http://localhost\n',
  });
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const before = ctx.repo.git('status', '--porcelain', '--untracked-files=all');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  assert.notEqual(copy.cwd, ctx.repo.dir);
  assert.equal(ctx.repo.git('-C', copy.cwd, 'rev-parse', 'HEAD'), sha);
  // Проверка чистого дерева проходит в копии так же, как в кандидате.
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(existsSync(join(copy.cwd, 'node_modules/dep/index.js')));
  assert.equal(await readFile(join(copy.cwd, '.env'), 'utf8'), 'API_URL=http://localhost\n');
  assert.deepEqual([...copy.links].sort(), ['.env', 'node_modules']);
  const support = isolationSupport();
  if (support.ok) {
    for (const harnessMode of ['strict', 'light'] as const) {
      const spec = (writable: boolean): ProbeSpec => ({
        cwd: copy.cwd,
        controller: [],
        readable: [copy.cwd, ctx.repo.dir],
        isolation: { mode: 'os', domains: [] },
        harnessMode,
        commandTimeoutMs: 30000,
        budgetMs: 120000,
        deadline: Date.now() + 600000,
        env: ['PATH', 'HOME'],
        secrets: [],
        settingsDir: join(dir, `settings-${harnessMode}-${writable}`),
        log: join(dir, `${harnessMode}-${writable}.jsonl`),
        ...(writable ? { writable: true } : {}),
      });
      const wrote = await new ReviewProbes(spec(true)).run({
        argv: ['sh', '-c', `mkdir -p dist && echo built > dist/${harnessMode}.txt`],
      });
      assert.equal(wrote.status, 'passed', harnessMode + ': ' + wrote.stderr);
      assert.equal(await readFile(join(copy.cwd, `dist/${harnessMode}.txt`), 'utf8'), 'built\n');
      // Облегчённый режим — граница записи, не песочница: каталог кандидата
      // теста лежит во временном каталоге пользователя, открытом на запись
      // (docs/light-mode.md); границу ссылки и только чтения проверяет строгий.
      if (harnessMode === 'light') continue;
      // Запись через ссылку попадает в кандидата — отклоняется.
      const through = await new ReviewProbes(spec(true)).run({
        argv: ['sh', '-c', 'echo x > node_modules/dep/planted.js'],
      });
      assert.equal(through.status, 'failed', harnessMode + ': запись через ссылку');
      assert.ok(!existsSync(join(ctx.repo.dir, 'node_modules/dep/planted.js')));
      // Без копии (прежнее поведение) запись в дерево отклоняется.
      const readOnly = await new ReviewProbes(spec(false)).run({
        argv: ['sh', '-c', 'echo x > other.txt'],
      });
      assert.equal(readOnly.status, 'failed', harnessMode);
    }
  } else t.diagnostic('песочница ОС недоступна: запись в копию проверена без неё');
  // Проверяемое дерево не изменилось.
  assert.equal(ctx.repo.git('status', '--porcelain', '--untracked-files=all'), before);
  assert.ok(!existsSync(join(ctx.repo.dir, 'dist')));
  await copy.dispose();
  assert.ok(!existsSync(copy.cwd), 'копия убрана');
  assert.doesNotMatch(ctx.repo.git('worktree', 'list'), /hx-probe-/);
  ctx.store.close();
});

// P11-4: в пилоте 12 ни одно ревью не смогло повторить gates в копии:
// pnpm отказывался от `node_modules`-ссылки (ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH),
// а gate с путём JUnit в argv отклонялся как «запись в дерево только для чтения».
test('P11-4: в копии проверок node_modules — настоящий каталог; gate с путём JUnit в argv исполняется, отчёт перенесён в scratch', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'node_modules/\npackages/a/node_modules/\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
    'node_modules/.modules.yaml': 'layout: 5\n',
    'packages/a/package.json': '{}\n',
    'packages/a/node_modules/inner/index.js': 'module.exports = 2;\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'workspace');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  for (const m of ['node_modules', 'packages/a/node_modules']) {
    const st = lstatSync(join(copy.cwd, m));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${m} — каталог, не ссылка`);
  }
  assert.ok(lstatSync(join(copy.cwd, 'node_modules/dep')).isSymbolicLink());
  assert.ok(existsSync(join(copy.cwd, 'node_modules/dep/index.js')));
  assert.ok(existsSync(join(copy.cwd, 'node_modules/.modules.yaml')));
  assert.ok(existsSync(join(copy.cwd, 'packages/a/node_modules/inner/index.js')));
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  const script = [
    "const fs = require('fs');",
    // Файл состояния в node_modules копии (как каталог состояния задач pnpm).
    "if (fs.lstatSync('node_modules').isSymbolicLink()) { console.error('node_modules is a symbolic link'); process.exit(1); }",
    "fs.writeFileSync('node_modules/.task-state', 'x');",
    "const dest = process.argv.find((a) => a.startsWith('--dest=')).slice(7);",
    "fs.mkdirSync(require('path').dirname(dest), { recursive: true });",
    'fs.writeFileSync(dest, \'<testsuite tests="1"><testcase classname="a" name="b"/></testsuite>\');',
  ].join('\n');
  const spec: ProbeSpec = {
    cwd: copy.cwd,
    controller: [],
    readable: [copy.cwd, ctx.repo.dir],
    isolation: { mode: 'none', domains: [] },
    harnessMode: 'light',
    commandTimeoutMs: 30000,
    budgetMs: 120000,
    deadline: Date.now() + 600000,
    env: ['PATH', 'HOME'],
    secrets: [],
    settingsDir: join(dir, 'settings'),
    log: join(dir, 'probes.jsonl'),
    writable: true,
    gates: [
      {
        id: 'unit',
        kind: 'test',
        command: [process.execPath, '-e', script, '--', '--dest=reports/junit.xml'],
        timeoutMs: 30000,
        report: { type: 'junit', path: 'reports/junit.xml' },
      },
    ],
  };
  const r = await new ReviewProbes(spec).run({ gate: 'unit' });
  assert.equal(r.status, 'passed', `${r.note}\n${r.stdout}\n${r.stderr}`);
  assert.equal(r.gate?.report?.status, 'fresh');
  assert.equal(r.gate?.report?.tests, 1);
  assert.ok(!existsSync(join(ctx.repo.dir, 'node_modules/.task-state')), 'кандидат не тронут');
  assert.ok(!existsSync(join(ctx.repo.dir, 'reports')));
  await copy.dispose();
  ctx.store.close();
});

// Ревью alpha.78 L2: каталог состояния инструмента в node_modules кандидата —
// ссылка (на общий кэш или в никуда); в копии она не повторяется.
test('ревью alpha.78 L2: элемент состояния инструмента — ссылка в кандидате; в копии свой пустой каталог', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const shared = realpathSync(mkdtempSync(join(tmpdir(), 'harness-shared-cache-')));
  write(ctx.repo.dir, {
    '.gitignore': 'node_modules/\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
  });
  symlinkSync(shared, join(ctx.repo.dir, 'node_modules/.cache'));
  symlinkSync(join(shared, 'missing'), join(ctx.repo.dir, 'node_modules/.pnpm-task-run-state-v1'));
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'workspace');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  for (const m of ['node_modules/.cache', 'node_modules/.pnpm-task-run-state-v1']) {
    const st = lstatSync(join(copy.cwd, m));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${m} — настоящий каталог, не ссылка`);
    assert.deepEqual(readdirSync(join(copy.cwd, m)), []);
  }
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  await copy.dispose();
  ctx.store.close();
});

// P13b-4: 9 из 10 ревью пилота 13b получали EPERM: `.artifacts` был
// настоящим каталогом только ради пути JUnit, а `acceptance/`, `browser/` в
// нём — ссылками на кандидата (только чтение в песочнице).
test('P13b-4: .artifacts и объявленные выходы gates — рабочие каталоги копии: каталоги пустые свои, файлы — копии; запись не уходит в кандидата', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': '.artifacts/\nout/\n',
    '.artifacts/junit/old.xml': '<testsuite tests="9"/>',
    '.artifacts/acceptance/a1/state.json': '{"candidate":true}\n',
    '.artifacts/browser/site/.last-run.json': '{"status":"passed"}\n',
    '.artifacts/top.json': '{"top":true}\n',
    'out/e2e/trace.txt': 'candidate trace\n',
    'out/keep.txt': 'keep\n',
  });
  ctx.repo.git('add', '.gitignore');
  ctx.repo.git('commit', '-q', '-m', 'ignore outputs');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(
    await ctx.runner.probeCopy(
      ctx.repo.dir,
      sha,
      dir,
      ['.artifacts/junit/report.xml'],
      ['out/e2e'],
    ),
  );
  const real = (m: string) => {
    const st = lstatSync(join(copy.cwd, m));
    assert.ok(!st.isSymbolicLink(), `${m} — не ссылка на кандидата`);
    return st;
  };
  for (const m of [
    '.artifacts',
    '.artifacts/junit',
    '.artifacts/acceptance',
    '.artifacts/browser',
    'out/e2e',
  ])
    assert.ok(real(m).isDirectory(), m);
  for (const m of ['.artifacts/acceptance', '.artifacts/browser', 'out/e2e'])
    assert.deepEqual(readdirSync(join(copy.cwd, m)), [], `${m} — пустой`);
  assert.ok(real('.artifacts/top.json').isFile(), 'файл — копия');
  assert.ok(lstatSync(join(copy.cwd, 'out/keep.txt')).isSymbolicLink(), 'вне выходов — как раньше');
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  const script = [
    "const fs = require('fs');",
    "fs.mkdirSync('.artifacts/acceptance/a2', { recursive: true });",
    "fs.writeFileSync('.artifacts/acceptance/a2/state.json', 'probe');",
    "fs.mkdirSync('.artifacts/browser/site', { recursive: true });",
    "fs.writeFileSync('.artifacts/browser/site/.last-run.json', 'probe');",
    "fs.writeFileSync('.artifacts/top.json', 'probe');",
    "fs.writeFileSync('out/e2e/trace.txt', 'probe');",
  ].join('\n');
  const r = await new ReviewProbes(lightSpec(copy.cwd, ctx.repo.dir, dir, [])).run({
    argv: [process.execPath, '-e', script],
  });
  assert.equal(r.status, 'passed', `${r.note}\n${r.stdout}\n${r.stderr}`);
  for (const [m, text] of [
    ['.artifacts/browser/site/.last-run.json', '{"status":"passed"}\n'],
    ['.artifacts/top.json', '{"top":true}\n'],
    ['out/e2e/trace.txt', 'candidate trace\n'],
  ] as const)
    assert.equal(await readFile(join(ctx.repo.dir, m), 'utf8'), text, `${m} кандидата не тронут`);
  assert.ok(!existsSync(join(ctx.repo.dir, '.artifacts/acceptance/a2')));
  await copy.dispose();
  ctx.store.close();
});

// Ревью alpha.78 L1, L2, L3: копия рабочих каталогов ограничена на вызов (диск
// мал), не перенесённое записано; копия файла не идёт по ссылке.
test('ревью alpha.78 L1–L3: предел копии рабочих каталогов, не перенесённое — в probe-copy.json; копия без перехода по ссылке', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const files: Record<string, string> = { '.gitignore': '.artifacts/\n' };
  for (let i = 0; i < 2001; i++) files[`.artifacts/many-${String(i).padStart(4, '0')}.txt`] = 'x';
  files['.artifacts/sub/inner.txt'] = 'inner';
  write(ctx.repo.dir, files);
  writeFileSync(join(ctx.repo.dir, '.artifacts/big.bin'), Buffer.alloc(1024 * 1024 + 1));
  symlinkSync('/etc/hosts', join(ctx.repo.dir, '.artifacts/link'));
  ctx.repo.git('add', '.gitignore');
  ctx.repo.git('commit', '-q', '-m', 'ignore');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  const copied = readdirSync(join(copy.cwd, '.artifacts')).filter((f) => f.startsWith('many-'));
  assert.equal(copied.length, 2000, 'не больше 2000 файлов');
  assert.ok(!existsSync(join(copy.cwd, '.artifacts/big.bin')));
  assert.ok(!existsSync(join(copy.cwd, '.artifacts/link')));
  const saved = JSON.parse(await readFile(join(dir, 'probe-copy.json'), 'utf8')) as {
    dropped: { count: number; bytes: number; entries: { path: string; reason: string }[] };
  };
  assert.equal(saved.dropped.count, 4, JSON.stringify(saved.dropped));
  const reasons = Object.fromEntries(saved.dropped.entries.map((e) => [e.path, e.reason]));
  assert.equal(reasons['.artifacts/big.bin'], 'too-large');
  assert.equal(reasons['.artifacts/link'], 'symlink');
  assert.equal(reasons['.artifacts/sub'], 'emptied-dir');
  assert.ok(Object.values(reasons).includes('budget'));
  assert.deepEqual(copy.dropped?.count, 4);
  await copy.dispose();
  // Подмена файла ссылкой после lstat: копия не идёт по ссылке.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-nofollow-')));
  writeFileSync(join(root, 'a.txt'), 'file');
  const seen = lstatSync(join(root, 'a.txt'));
  rmSync(join(root, 'a.txt'));
  symlinkSync('/etc/hosts', join(root, 'a.txt'));
  assert.equal(await copyNoFollow(join(root, 'a.txt'), join(root, 'out.txt'), seen), false);
  assert.ok(!existsSync(join(root, 'out.txt')));
  ctx.store.close();
});

// Ревью alpha.77 H1: writer тонкого режима уже прогнал gates, и `reports/`
// кандидата существует (игнорируемый). Ссылка на него в копии уводила отчёт
// gate копии в кандидата: EPERM под write guard (пилот) или перезапись.
const junitGate = (id: string, path: string): NonNullable<ProbeSpec['gates']>[number] => ({
  id,
  kind: 'test',
  command: [
    process.execPath,
    '-e',
    [
      "const fs = require('fs');",
      "const dest = process.argv.find((a) => a.startsWith('--dest=')).slice(7);",
      "fs.mkdirSync(require('path').dirname(dest), { recursive: true });",
      'fs.writeFileSync(dest, \'<testsuite tests="1"><testcase classname="a" name="b"/></testsuite>\');',
    ].join('\n'),
    '--',
    '--dest=' + path,
  ],
  timeoutMs: 30000,
  report: { type: 'junit', path },
});
const lightSpec = (
  cwd: string,
  candidate: string,
  dir: string,
  gates: ProbeSpec['gates'],
): ProbeSpec => ({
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
  settingsDir: join(dir, 'settings'),
  log: join(dir, 'probes.jsonl'),
  writable: true,
  gates,
});

// P13-1: в пилоте 13a 6 из 14 ревью не смогли запустить `pnpm run`: каталог
// состояния задач pnpm (`node_modules/.pnpm-task-run-state-v1`, его оставил
// writer) в копии был ссылкой на кандидата, и pnpm отказывался от него.
test('P13-1: каталоги состояния инструментов в node_modules (pnpm task-run-state, .cache) — в копии свои пустые каталоги; запись не уходит в кандидата', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'node_modules/\npackages/a/node_modules/\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
    'node_modules/.pnpm-task-run-state-v1/state.json': '{"writer":true}\n',
    'node_modules/.cache/tool/x.json': '{}\n',
    'packages/a/package.json': '{}\n',
    'packages/a/node_modules/.pnpm-task-run-state-v1/state.json': '{}\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'workspace');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  for (const m of [
    'node_modules/.pnpm-task-run-state-v1',
    'node_modules/.cache',
    'packages/a/node_modules/.pnpm-task-run-state-v1',
  ]) {
    const st = lstatSync(join(copy.cwd, m));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${m} — настоящий каталог, не ссылка`);
    assert.deepEqual(readdirSync(join(copy.cwd, m)), [], `${m} — пустой`);
  }
  assert.ok(lstatSync(join(copy.cwd, 'node_modules/dep')).isSymbolicLink());
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  // Проверка pnpm (`ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH`): каталог состояния —
  // не ссылка и каталог; затем pnpm пишет в него своё состояние.
  const script = [
    "const fs = require('fs');",
    "const d = 'node_modules/.pnpm-task-run-state-v1';",
    'const st = fs.lstatSync(d);',
    "if (st.isSymbolicLink() || !st.isDirectory()) { console.error('[ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH] Refusing'); process.exit(1); }",
    "fs.writeFileSync(d + '/state.json', '{\"probe\":true}');",
    "fs.mkdirSync('node_modules/.cache/tool', { recursive: true });",
    "fs.writeFileSync('node_modules/.cache/tool/x.json', 'probe');",
  ].join('\n');
  const r = await new ReviewProbes(lightSpec(copy.cwd, ctx.repo.dir, dir, [])).run({
    argv: [process.execPath, '-e', script],
  });
  assert.equal(r.status, 'passed', `${r.note}\n${r.stdout}\n${r.stderr}`);
  assert.equal(
    await readFile(join(ctx.repo.dir, 'node_modules/.pnpm-task-run-state-v1/state.json'), 'utf8'),
    '{"writer":true}\n',
    'состояние writer в кандидате не тронуто',
  );
  assert.equal(
    await readFile(join(ctx.repo.dir, 'node_modules/.cache/tool/x.json'), 'utf8'),
    '{}\n',
  );
  await copy.dispose();
  ctx.store.close();
});

test('ревью alpha.77 H1: существующий игнорируемый reports/ кандидата — в копии настоящий каталог; отчёт gate пишется в копию, кандидат не тронут', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'reports/\ncoverage/\n',
    'reports/junit.xml': '<testsuite tests="9"/>',
    'reports/other.txt': 'keep\n',
    'coverage/lcov.info': 'TN:\n',
  });
  ctx.repo.git('add', '.gitignore');
  ctx.repo.git('commit', '-q', '-m', 'ignore reports');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir, ['reports/junit.xml']));
  const st = lstatSync(join(copy.cwd, 'reports'));
  assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'reports — каталог копии, не ссылка');
  // С alpha.83 (P-ii1-3) каталог пути отчёта — рабочий: прочие файлы — копии, не ссылки.
  const other = lstatSync(join(copy.cwd, 'reports/other.txt'));
  assert.ok(other.isFile() && !other.isSymbolicLink(), 'прочее — копии');
  assert.equal(await readFile(join(copy.cwd, 'reports/other.txt'), 'utf8'), 'keep\n');
  assert.ok(!existsSync(join(copy.cwd, 'reports/junit.xml')), 'прежний отчёт не повторён');
  assert.ok(lstatSync(join(copy.cwd, 'coverage')).isSymbolicLink(), 'не отчётный каталог — ссылка');
  assert.equal(ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'), '');
  const r = await new ReviewProbes(
    lightSpec(copy.cwd, ctx.repo.dir, dir, [junitGate('unit', 'reports/junit.xml')]),
  ).run({ gate: 'unit' });
  assert.equal(r.status, 'passed', `${r.note}\n${r.stdout}\n${r.stderr}`);
  assert.equal(r.gate?.report?.status, 'fresh');
  assert.equal(
    await readFile(join(ctx.repo.dir, 'reports/junit.xml'), 'utf8'),
    '<testsuite tests="9"/>',
    'отчёт кандидата не перезаписан',
  );
  await copy.dispose();
  ctx.store.close();
});

test('ревью alpha.77 H1: отчёт, записанный через ссылку внутри копии, не принимается', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  mkdirSync(join(copy.cwd, 'elsewhere'));
  symlinkSync('elsewhere', join(copy.cwd, 'rep'));
  const r = await new ReviewProbes(
    lightSpec(copy.cwd, ctx.repo.dir, dir, [junitGate('unit', 'rep/junit.xml')]),
  ).run({ gate: 'unit' });
  assert.equal(r.gate?.report?.status, 'missing', JSON.stringify(r.gate?.report));
  await copy.dispose();
  ctx.store.close();
});

test('ревью A1 M3/L4: отказ создания копии или подмодули — причина, временный каталог убран', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-copy-')));
  const leftBefore = probeDirs().length;
  const failed = await ctx.runner.probeCopy(ctx.repo.dir, 'f'.repeat(40), dir);
  assert.ok('skipped' in failed && /^copy-failed: /.test(failed.skipped), JSON.stringify(failed));
  assert.equal(probeDirs().length, leftBefore, 'временный каталог убран при отказе');
  write(ctx.repo.dir, { '.gitmodules': '[submodule "lib"]\n\tpath = lib\n\turl = ../lib\n' });
  ctx.repo.git('add', '.gitmodules');
  ctx.repo.git('commit', '-qm', 'submodule');
  const sub = await ctx.runner.probeCopy(ctx.repo.dir, ctx.repo.git('rev-parse', 'HEAD'), dir);
  assert.ok('skipped' in sub && /^submodules: /.test(sub.skipped), JSON.stringify(sub));
  assert.equal(probeDirs().length, leftBefore);
  ctx.store.close();
});

test('ревью A1 L4: брошенные копии старше предела попытки убираются при старте controller; свежие — нет', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const stale = join(controllerTemp.dir(), `hx-probe-stale${process.pid}`);
  const fresh = join(controllerTemp.dir(), `hx-probe-fresh${process.pid}`);
  mkdirSync(join(stale, 'tree'), { recursive: true });
  mkdirSync(join(fresh, 'tree'), { recursive: true });
  const old = (Date.now() - ctx.policy.runTimeoutMs - 3_600_000) / 1000;
  utimesSync(stale, old, old);
  await ctx.runner.sweepProbeCopies();
  assert.ok(!existsSync(stale), 'брошенная копия убрана');
  assert.ok(existsSync(fresh), 'свежая копия (идущее ревью) цела');
  await ctx.runner.sweepProbeCopies(Date.now() + ctx.policy.runTimeoutMs + 3_600_000);
  assert.ok(!existsSync(fresh));
  ctx.store.close();
});

// P14a-8 (alpha.79): проба reviewer пересобирает выходы сборки и генерации
// (`dist/assets`, `src/generated/prisma`), а ссылка на кандидата под
// песочницей давала EPERM. В копии они — свои записываемые копии (клон, где
// ФС умеет) в пределе копии рабочих каталогов; сверх предела — пустые, с
// причиной в `dropped`. Пакеты `node_modules` с тем же именем не трогаются.
test('P14a-8: каталоги сборки (dist, .next, build) и generatedPaths в копии — свои записываемые копии, кандидат цел', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'node_modules/\ndist/\n.next/\nbuild/\n**/src/generated/\n',
    'apps/admin/dist/assets/app.js': 'built\n',
    'apps/site/.next/BUILD_ID': 'x\n',
    'build/out.txt': 'x\n',
    'apps/backend/src/generated/prisma/index.js': 'client\n',
    'apps/backend/src/generated/other/keep.js': 'keep\n',
    'node_modules/build/index.js': 'module.exports = "pkg";\n',
    'apps/admin/src/main.ts': 'export {};\n',
    'apps/site/src/page.ts': 'export {};\n',
    'apps/backend/src/app.ts': 'export {};\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'apps');
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-fresh-')));
  const copy = made(
    await ctx.runner.probeCopy(
      ctx.repo.dir,
      sha,
      dir,
      [],
      [],
      ['apps/backend/src/generated/prisma/'],
    ),
  );
  try {
    for (const [d, file] of [
      ['apps/admin/dist', 'assets/app.js'],
      ['apps/site/.next', 'BUILD_ID'],
      ['build', 'out.txt'],
      ['apps/backend/src/generated/prisma', 'index.js'],
    ] as const) {
      const st = lstatSync(join(copy.cwd, d));
      assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${d} — свой каталог`);
      assert.ok(!lstatSync(join(copy.cwd, d, file)).isSymbolicLink(), `${d}/${file} — копия`);
      assert.ok(existsSync(join(copy.cwd, d, file)), `${d}/${file} перенесён`);
      // Проба пересобирает: удаляет и пишет — в копии, не в кандидате.
      rmSync(join(copy.cwd, d, file));
      writeFileSync(join(copy.cwd, d, 'probe.txt'), 'written by probe\n');
    }
    assert.ok(lstatSync(join(copy.cwd, 'apps/backend/src/generated/other')).isSymbolicLink());
    assert.ok(lstatSync(join(copy.cwd, 'node_modules/build')).isSymbolicLink());
    assert.equal(
      ctx.repo.git('-C', copy.cwd, 'status', '--porcelain', '--untracked-files=all'),
      '',
    );
    assert.ok(existsSync(join(ctx.repo.dir, 'apps/admin/dist/assets/app.js')));
    assert.ok(existsSync(join(ctx.repo.dir, 'apps/backend/src/generated/prisma/index.js')));
    assert.equal(existsSync(join(ctx.repo.dir, 'apps/admin/dist/probe.txt')), false);
    assert.equal(copy.dropped, undefined, 'в пределе — ничего не опустошено');
  } finally {
    await copy.dispose();
  }
  // Сверх предела копии (2000 файлов) — пустой каталог, причина `budget`.
  const many: Record<string, string> = {};
  for (let i = 0; i < 2001; i++) many[`dist/chunk-${i}.js`] = 'x';
  write(ctx.repo.dir, many);
  const big = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  try {
    assert.deepEqual(readdirSync(join(big.cwd, 'dist')), []);
    assert.ok(
      (big.dropped as { entries?: { path: string; reason: string }[] } | undefined)?.entries?.some(
        (e) => e.path === 'dist' && e.reason === 'budget',
      ),
      JSON.stringify(big.dropped),
    );
  } finally {
    await big.dispose();
  }
});

// Ревью alpha.79 N3: `cp` переносил ссылки каталога выходов как есть —
// абсолютная или выходящая за каталог относительная ссылка уводила запись
// пробы в кандидата. Они убираются (причина `symlink`), ссылки внутри — нет.
test('ревью alpha.79 N3: ссылки копии каталога выходов, ведущие наружу, убраны; внутренние остаются', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  write(ctx.repo.dir, {
    '.gitignore': 'dist/\n',
    'dist/keep.js': 'built\n',
    'dist/assets/app.js': 'built\n',
    'src/main.ts': 'export {};\n',
  });
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-q', '-m', 'app');
  symlinkSync(join(ctx.repo.dir, 'src'), join(ctx.repo.dir, 'dist/abs'));
  symlinkSync('../src', join(ctx.repo.dir, 'dist/up'));
  symlinkSync('../keep.js', join(ctx.repo.dir, 'dist/assets/in'));
  // Ревью alpha.80 L1: ссылка «внутри» через ссылку наружу — по настоящему пути наружу.
  mkdirSync(join(ctx.repo.dir, 'dist/a'));
  symlinkSync('../z/main.ts', join(ctx.repo.dir, 'dist/a/via'));
  symlinkSync(join(ctx.repo.dir, 'src'), join(ctx.repo.dir, 'dist/z'));
  const sha = ctx.repo.git('rev-parse', 'HEAD');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-probe-links-')));
  const copy = made(await ctx.runner.probeCopy(ctx.repo.dir, sha, dir));
  try {
    assert.ok(!lstatSync(join(copy.cwd, 'dist')).isSymbolicLink());
    for (const gone of ['dist/abs', 'dist/up'])
      assert.equal(lstatOrNull(join(copy.cwd, gone)), false, gone);
    assert.ok(lstatSync(join(copy.cwd, 'dist/assets/in')).isSymbolicLink(), 'ссылка внутри — цела');
    assert.equal(readFileSync(join(copy.cwd, 'dist/assets/in'), 'utf8'), 'built\n');
    const entries =
      (copy.dropped as { entries?: { path: string; reason: string }[] } | undefined)?.entries ?? [];
    assert.deepEqual(
      entries
        .filter((e) => e.reason === 'symlink')
        .map((e) => e.path)
        .sort(),
      ['dist/a/via', 'dist/abs', 'dist/up', 'dist/z'],
    );
    assert.ok(lstatSync(join(ctx.repo.dir, 'dist/abs')).isSymbolicLink(), 'кандидат цел');
  } finally {
    await copy.dispose();
  }
});

function lstatOrNull(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
