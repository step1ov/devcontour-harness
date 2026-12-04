import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  CONTROLLER_TEMP_MARKER,
  controllerTemp,
  controllerTempBase,
  controllerTempRoot,
  sweepControllerTemp,
} from '../src/environment/controller-temp.ts';
import { approve, implement, setup } from './runner-fixture.ts';

const uid = userInfo().uid;
const DAY = 24 * 60 * 60 * 1000;
let n = 0;
const hexName = (u = uid) => `hx-${(++n).toString(16).padStart(12, 'a')}-${u}`;

/** Каталог уборки — внутри TMPDIR тестового процесса, никогда не системный `/tmp`. */
const scope = () => {
  assert.ok(tmpdir().includes('harness-test-'), 'TMPDIR тестового процесса: ' + tmpdir());
  return realpathSync(mkdtempSync(join(tmpdir(), 'sweep-base-')));
};

/** Каталог с файлами; время изменения элементов и самого каталога — `ageMs` назад. */
function dir(base: string, name: string, ageMs: number, files: Record<string, string> = {}) {
  const path = join(base, name);
  mkdirSync(path, { recursive: true });
  const at = (Date.now() - ageMs) / 1000;
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(path, file), text);
    utimesSync(join(path, file), at, at);
  }
  utimesSync(path, at, at);
  return path;
}
const marker = (stateDir?: string) =>
  JSON.stringify({
    owner: 'devcontour-harness',
    kind: 'controller-temp',
    createdAt: new Date().toISOString(),
    ...(stateDir ? { stateDir } : {}),
  });

test('alpha.83: уборка корней controller — только hx-<12 hex>-<uid> этого пользователя, брошенные; чужое, свежее, живое, ссылки и соседние файлы остаются', async () => {
  const base = scope();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-outside-')));
  writeFileSync(join(outside, 'precious.txt'), 'keep\n');
  const liveState = mkdtempSync(join(tmpdir(), 'sweep-state-'));
  const dead = 2_147_483_000;
  const paths = {
    legacyOld: dir(base, hexName(), 8 * DAY, { 'dc-gate-1': 'x' }),
    legacyRecent: dir(base, hexName(), 2 * DAY, { 'dc-gate-1': 'x' }),
    stateGone: dir(base, hexName(), 60_000, {
      [CONTROLLER_TEMP_MARKER]: marker(join(tmpdir(), 'no-such-state-dir')),
    }),
    stateLive: dir(base, hexName(), 60_000, { [CONTROLLER_TEMP_MARKER]: marker(liveState) }),
    markedOld: dir(base, hexName(), 2 * DAY, {
      [CONTROLLER_TEMP_MARKER]: marker(liveState),
      [`.hx-pid-${dead}`]: '',
    }),
    liveOwner: dir(base, hexName(), 2 * DAY, {
      [CONTROLLER_TEMP_MARKER]: marker(join(tmpdir(), 'gone-too')),
      [`.hx-pid-${process.pid}`]: '',
    }),
    otherUid: dir(base, hexName(uid + 1), 2 * DAY),
    probe: dir(base, 'hx-probe-abc123', 2 * DAY),
    shortHash: dir(base, `hx-abc-${uid}`, 2 * DAY),
    suffix: dir(base, `hx-${'b'.repeat(12)}-${uid}-x`, 2 * DAY),
    upper: dir(base, `hx-${'B'.repeat(12)}-${uid}`, 2 * DAY),
    unrelated: dir(base, 'project-data', 2 * DAY, { 'file.txt': 'keep' }),
  };
  // Ссылка с именем корня — на чужой каталог: не разыменовывается и не убирается.
  const link = join(base, hexName());
  symlinkSync(outside, link);
  // Внутри брошенного корня — ссылки наружу и каталог только для чтения.
  const withLinks = dir(base, hexName(), 2 * DAY, { [CONTROLLER_TEMP_MARKER]: marker(liveState) });
  chmodSync(outside, 0o755);
  symlinkSync(outside, join(withLinks, 'out-dir'));
  symlinkSync(join(outside, 'precious.txt'), join(withLinks, 'out-file'));
  mkdirSync(join(withLinks, 'gomod/pkg'), { recursive: true });
  writeFileSync(join(withLinks, 'gomod/pkg/m.go'), 'package m\n');
  chmodSync(join(withLinks, 'gomod/pkg'), 0o500);
  chmodSync(join(withLinks, 'gomod'), 0o500);
  const at = (Date.now() - 2 * DAY) / 1000;
  for (const e of ['out-dir', 'out-file']) lutimesSync(join(withLinks, e), at, at);
  utimesSync(join(withLinks, 'gomod'), at, at);
  utimesSync(withLinks, at, at);
  writeFileSync(join(base, 'loose-file'), 'keep');

  const alive = (pid: number) => pid === process.pid;
  const dry = await sweepControllerTemp({ base, dryRun: true, legacy: true, alive });
  assert.equal(dry.removed, 0);
  assert.deepEqual(
    dry.entries
      .filter((e) => e.action === 'removable')
      .map((e) => e.path)
      .sort(),
    [paths.legacyOld, paths.stateGone, paths.markedOld, withLinks].sort(),
  );
  for (const p of Object.values(paths)) assert.ok(existsSync(p), 'dry run ничего не убирает: ' + p);

  const result = await sweepControllerTemp({ base, legacy: true, alive });
  const by = (path: string) => result.entries.find((e) => e.path === path);
  assert.equal(by(paths.legacyOld)?.reason, 'legacy-stale');
  assert.equal(by(paths.stateGone)?.reason, 'state-gone');
  assert.equal(by(paths.markedOld)?.reason, 'stale');
  assert.equal(by(withLinks)?.action, 'removed');
  assert.equal(by(paths.legacyRecent)?.reason, 'recent');
  assert.equal(by(paths.stateLive)?.reason, 'recent');
  assert.equal(by(paths.liveOwner)?.reason, 'live-owner');
  assert.equal(by(link)?.reason, 'not-directory');
  assert.equal(result.removed, 4);
  assert.equal(result.failed, 0);
  for (const p of [paths.legacyOld, paths.stateGone, paths.markedOld, withLinks])
    assert.ok(!existsSync(p), 'убран: ' + p);
  for (const p of [
    paths.legacyRecent,
    paths.stateLive,
    paths.liveOwner,
    paths.otherUid,
    paths.probe,
    paths.shortHash,
    paths.suffix,
    paths.upper,
    paths.unrelated,
    join(paths.unrelated, 'file.txt'),
    join(base, 'loose-file'),
    link,
    base,
  ])
    assert.ok(existsSync(p), 'остался: ' + p);
  // Цели ссылок вне корня целы.
  assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'keep\n');
  assert.deepEqual(readdirSync(outside), ['precious.txt']);
  assert.equal(statSync(outside).mode & 0o777, 0o755, 'права цели ссылки не менялись');
  // Надгробий не осталось.
  assert.deepEqual(
    readdirSync(base).filter((name) => name.startsWith('.hx-sweep-')),
    [],
  );
  assert.ok(existsSync(liveState));
});

test('alpha.83: корень этого процесса не убирается; выбор корня пишет метку владения с каталогом состояния и метку процесса; убранный корень создаётся заново', async () => {
  const base = scope();
  const state = join(tmpdir(), 'state-of-current');
  const path = join(base, hexName());
  controllerTemp.useDir(path, state);
  try {
    const mark = JSON.parse(readFileSync(join(path, CONTROLLER_TEMP_MARKER), 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(mark.owner, 'devcontour-harness');
    assert.equal(mark.stateDir, state);
    assert.ok(existsSync(join(path, `.hx-pid-${process.pid}`)));
    // Каталога состояния нет и процесс «мёртв» — но это корень этого процесса.
    const result = await sweepControllerTemp({ base, alive: () => false });
    assert.equal(result.entries[0]?.reason, 'current');
    assert.ok(existsSync(path));
    // Корень убран кем-то ещё: следующий запрос каталога создаёт его снова.
    controllerTemp.useDir(undefined);
    controllerTemp.useDir(path, state);
    (await import('node:fs')).rmSync(path, { recursive: true, force: true });
    assert.equal(controllerTemp.dir(), path);
    assert.ok(existsSync(join(path, CONTROLLER_TEMP_MARKER)));
  } finally {
    controllerTemp.useDir(undefined);
  }
});

test('alpha.83: корень ФС, относительный и несуществующий каталог не обходятся', async () => {
  for (const base of ['/', 'relative/dir', join(tmpdir(), 'missing-base')]) {
    const result = await sweepControllerTemp({ base, alive: () => false, minAgeMs: 0 });
    assert.deepEqual(
      [result.removed, result.removable, result.kept, result.entries.length],
      [0, 0, 0, 0],
      base,
    );
  }
});

test('alpha.83: worktree-cleanup называет брошенные корни controller (dry run — removable) и убирает их; без явного каталога в тестах уборка выключена', async () => {
  const ctx = setup({ scenario: { writer: implement(), reviewer: approve() } });
  const base = scope();
  // Корень без метки (прежние версии): только явная уборка и только старше 7 сут.
  const old = dir(base, hexName(), 8 * DAY, { 'dc-gate-x': '' });
  const dry = await ctx.runner.cleanupWorktrees({ dryRun: true, tempBase: base });
  assert.equal(dry.controllerTemp?.removable, 1);
  assert.ok(existsSync(old));
  const done = await ctx.runner.cleanupWorktrees({ tempBase: base });
  assert.equal(done.controllerTemp?.removed, 1);
  assert.ok(!existsSync(old));
  assert.ok(existsSync(base));
  const off = await ctx.runner.cleanupWorktrees({ dryRun: true });
  assert.equal(off.controllerTemp, undefined, 'HARNESS_TEMP_SWEEP=off в тестах');
  ctx.store.close();
});

test('ревью alpha.83: автоматическая уборка (старт Runner) корни без метки не трогает; явная — только старше 7 сут', async () => {
  const base = scope();
  const week = dir(base, hexName(), 8 * DAY, { 'dc-gate-1': 'x' });
  const days = dir(base, hexName(), 3 * DAY, { 'dc-gate-1': 'x' });
  const auto = await sweepControllerTemp({ base, alive: () => false });
  assert.deepEqual(
    auto.entries.map((e) => [e.path, e.action, e.reason]).sort(),
    [
      [days, 'kept', 'unmarked'],
      [week, 'kept', 'unmarked'],
    ].sort(),
  );
  assert.ok(existsSync(week) && existsSync(days));
  const dry = await sweepControllerTemp({ base, legacy: true, dryRun: true, alive: () => false });
  assert.deepEqual(
    dry.entries.filter((e) => e.action === 'removable').map((e) => e.path),
    [week],
  );
  const explicit = await sweepControllerTemp({ base, legacy: true, alive: () => false });
  assert.equal(explicit.entries.find((e) => e.path === week)?.reason, 'legacy-stale');
  assert.equal(explicit.entries.find((e) => e.path === days)?.reason, 'recent');
  assert.ok(!existsSync(week));
  assert.ok(existsSync(days));
});

test('ревью alpha.83: каталог состояния «исчез» только при ENOENT и существующем родителе; нет прав или нет родителя — корень остаётся', async () => {
  const base = scope();
  const parent = mkdtempSync(join(tmpdir(), 'state-parent-'));
  const locked = mkdtempSync(join(tmpdir(), 'state-locked-'));
  mkdirSync(join(locked, 'state'));
  const gone = dir(base, hexName(), 60_000, {
    [CONTROLLER_TEMP_MARKER]: marker(join(parent, 'state')),
  });
  const unmounted = dir(base, hexName(), 60_000, {
    [CONTROLLER_TEMP_MARKER]: marker(join(tmpdir(), 'no-volume', 'deeper', 'state')),
  });
  const denied = dir(base, hexName(), 60_000, {
    [CONTROLLER_TEMP_MARKER]: marker(join(locked, 'state')),
  });
  chmodSync(locked, 0o000);
  try {
    const result = await sweepControllerTemp({ base, alive: () => false });
    const by = (path: string) => result.entries.find((e) => e.path === path);
    assert.equal(by(gone)?.reason, 'state-gone');
    assert.equal(by(unmounted)?.reason, 'recent');
    assert.equal(by(denied)?.reason, 'recent');
    assert.ok(!existsSync(gone));
    assert.ok(existsSync(unmounted) && existsSync(denied));
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('ревью alpha.83: удаление через надгробие — ожившая метка между проверкой и переименованием возвращает корень; брошенное надгробие убирается', async () => {
  const base = scope();
  const pid = 2_147_483_001;
  const racing = dir(base, hexName(), 2 * DAY, {
    [CONTROLLER_TEMP_MARKER]: marker(join(tmpdir(), 'gone-state-x')),
    [`.hx-pid-${pid}`]: '',
    'dc-gate-1': 'x',
  });
  // Первая проверка: процесс мёртв; после переименования — жив (выбрал корень в этот момент).
  let calls = 0;
  const result = await sweepControllerTemp({ base, alive: () => calls++ > 0 });
  assert.equal(result.entries[0]?.path, racing);
  assert.equal(result.entries[0]?.reason, 'live-owner');
  assert.ok(existsSync(join(racing, 'dc-gate-1')), 'корень вернулся под своё имя');
  assert.deepEqual(
    readdirSync(base).filter((name) => name.startsWith('.hx-sweep-')),
    [],
  );

  const grave = dir(base, '.hx-sweep-0123456789ab', 60_000, { 'dc-gate-2': 'x' });
  const liveGrave = dir(base, '.hx-sweep-ba9876543210', 60_000, { [`.hx-pid-${pid}`]: '' });
  const dry = await sweepControllerTemp({ base, dryRun: true, alive: (p) => p === pid });
  assert.equal(dry.entries.find((e) => e.path === grave)?.action, 'removable');
  const swept = await sweepControllerTemp({ base, alive: (p) => p === pid });
  assert.equal(swept.entries.find((e) => e.path === grave)?.reason, 'tombstone');
  assert.equal(swept.entries.find((e) => e.path === liveGrave)?.reason, 'live-owner');
  assert.ok(!existsSync(grave));
  assert.ok(existsSync(liveGrave));
});

test('ревью alpha.83: метки умерших процессов убираются при выборе корня; своя метка — при выходе процесса', () => {
  const base = scope();
  const path = join(base, hexName());
  mkdirSync(path, { mode: 0o700 });
  const dead = 2_147_483_002;
  writeFileSync(join(path, `.hx-pid-${dead}`), '');
  const moduleUrl = new URL('../src/environment/controller-temp.ts', import.meta.url).href;
  const r = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { existsSync } from 'node:fs';
       import { join } from 'node:path';
       const { controllerTemp } = await import(${JSON.stringify(moduleUrl)});
       controllerTemp.useDir(${JSON.stringify(path)});
       if (existsSync(join(${JSON.stringify(path)}, '.hx-pid-${dead}'))) throw new Error('dead mark kept');
       if (!existsSync(join(${JSON.stringify(path)}, '.hx-pid-' + process.pid))) throw new Error('no own mark');
       console.log(process.pid);`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  const childPid = r.stdout.trim();
  assert.ok(/^\d+$/.test(childPid), r.stdout);
  assert.deepEqual(
    readdirSync(path).filter((name) => name.startsWith('.hx-pid-')),
    [],
    'своя метка убрана при выходе',
  );
  assert.ok(existsSync(join(path, CONTROLLER_TEMP_MARKER)));
});

test('alpha.84: корни controller тестового процесса — в его временном каталоге, а не в системном /tmp; без явного каталога — /tmp', () => {
  const state = join(tmpdir(), 'state-a84');
  const root = controllerTempRoot(state);
  // Путь проверяется до создания: без исправления корень появился бы в /tmp.
  assert.ok(root.startsWith(tmpdir() + '/'), root);
  controllerTemp.use(state);
  try {
    assert.equal(controllerTemp.dir(), root);
    assert.ok(existsSync(join(root, CONTROLLER_TEMP_MARKER)));
    assert.ok(!existsSync(join('/tmp', root.split('/').pop()!)), 'в /tmp ничего нет');
  } finally {
    controllerTemp.useDir(undefined);
  }
  // Боевой процесс (переменной нет) и относительный путь — прежний `/tmp`.
  if (process.platform !== 'win32') {
    assert.equal(controllerTempBase({}), '/tmp');
    assert.equal(controllerTempBase({ HARNESS_CONTROLLER_TEMP_BASE: 'relative' }), '/tmp');
    assert.equal(controllerTempBase({ HARNESS_CONTROLLER_TEMP_BASE: '/x/y' }), '/x/y');
  }
});

test('alpha.85 R7: корень этого же состояния (сессия настройки) убирается при старте драйвера и моложе суток; другого состояния и живого процесса — нет', async () => {
  const base = scope();
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-state-')));
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-other-')));
  const setupRoot = dir(base, hexName(), 60_000, {
    [CONTROLLER_TEMP_MARKER]: marker(state),
    'dc-gate-1': 'x',
    '.hx-pid-2147483000': '',
  });
  const otherRoot = dir(base, hexName(), 60_000, { [CONTROLLER_TEMP_MARKER]: marker(other) });
  const liveRoot = dir(base, hexName(), 60_000, {
    [CONTROLLER_TEMP_MARKER]: marker(state),
    [`.hx-pid-${process.pid}`]: '',
  });
  // Без каталога состояния — прежнее правило: всё свежее остаётся.
  const plain = await sweepControllerTemp({ base, alive: (pid) => pid === process.pid });
  assert.equal(plain.removed, 0);
  const result = await sweepControllerTemp({
    base,
    stateDir: state,
    alive: (pid) => pid === process.pid,
  });
  assert.equal(existsSync(setupRoot), false, 'корень сессии настройки убран');
  assert.equal(existsSync(otherRoot), true, 'другое состояние — моложе суток, остаётся');
  assert.equal(existsSync(liveRoot), true, 'живой процесс этого состояния');
  assert.deepEqual(
    result.entries.filter((e) => e.action === 'removed').map((e) => e.reason),
    ['same-state'],
  );
});
