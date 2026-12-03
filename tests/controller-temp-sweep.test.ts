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
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import {
  CONTROLLER_TEMP_MARKER,
  controllerTemp,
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
    legacyOld: dir(base, hexName(), 2 * DAY, { 'dc-gate-1': 'x' }),
    legacyRecent: dir(base, hexName(), 60_000, { 'dc-gate-1': 'x' }),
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
  const withLinks = dir(base, hexName(), 2 * DAY);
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
  const dry = await sweepControllerTemp({ base, dryRun: true, alive });
  assert.equal(dry.removed, 0);
  assert.deepEqual(
    dry.entries
      .filter((e) => e.action === 'removable')
      .map((e) => e.path)
      .sort(),
    [paths.legacyOld, paths.stateGone, paths.markedOld, withLinks].sort(),
  );
  for (const p of Object.values(paths)) assert.ok(existsSync(p), 'dry run ничего не убирает: ' + p);

  const result = await sweepControllerTemp({ base, alive });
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
  const old = dir(base, hexName(), 2 * DAY, { 'dc-gate-x': '' });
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
