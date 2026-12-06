/**
 * 0.1.0-alpha.86: уборка после выпуска.
 * - Образы прогонов проверок состояния (gates, чистое окружение, smoke):
 *   имена их проектов compose выводятся из `<состояние>/gates-at/<id>`, образы
 *   снимаются по ссылке `<репозиторий>:<тег>`; образ с тем же id у проекта
 *   другого состояния, проекты другого состояния и идущие прогоны не
 *   трогаются. Docker подменён: настоящих вызовов docker нет.
 * - Корень controller этого состояния, который открывал сам процесс
 *   драйвера, убирается на выходе (`release`); корень другого состояния — нет.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { composeProjectName } from '../src/environment/attempt-ports.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
import {
  RUN_LIVE_MS,
  RUN_PID_MAX_MS,
  stateRunProjects,
  stateStackScope,
  teardownStacks,
  teardownStateStacks,
} from '../src/control/stack-teardown.ts';
import {
  CONTROLLER_TEMP_MARKER,
  RUN_PID_MARKER,
  controllerTemp,
  releaseControllerTemp,
  sweepStateControllerTemp,
} from '../src/environment/controller-temp.ts';

const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-2222-3333-444444444444`;

/** Каталог прогона `gates-at/<id>`; `result` — имя файла итога; `ageMs` — давность изменения. */
function run(
  state: string,
  id: string,
  options: { result?: string; repositoryId?: string; ageMs?: number } = {},
) {
  const dir = join(state, 'gates-at', id);
  mkdirSync(join(dir, 'artifacts', 'environment'), { recursive: true });
  if (options.result)
    writeFileSync(
      join(dir, options.result),
      JSON.stringify({
        at: new Date().toISOString(),
        data: { repositoryId: options.repositoryId },
      }),
    );
  if (options.ageMs) {
    const at = (Date.now() - options.ageMs) / 1000;
    for (const p of [join(dir, 'artifacts', 'environment'), join(dir, 'artifacts'), dir])
      utimesSync(p, at, at);
  }
  return id;
}

test('alpha.86 C1: проекты прогонов проверок состояния — из каталогов gates-at; без итога и недавний — идущий; при идущем соседнем драйвере — все без итога', () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'a86-runs-')));
  const gates = run(state, `GA-${uuid(1)}`, { result: 'result.json', repositoryId: 'app' });
  const clean = run(state, `GA-${uuid(2)}`, { result: 'clean-env.json', repositoryId: 'app' });
  const smoke = run(state, `LS-${uuid(3)}`, { result: 'result.json', repositoryId: 'app' });
  // Проход smoke итога не пишет: итог — у его smoke.
  const pass = run(state, `LS-${uuid(3)}-loopback-1`, { ageMs: 60_000 });
  // Отказ окружения без итога, давний — остаток.
  const refused = run(state, `GA-${uuid(4)}`, { ageMs: RUN_LIVE_MS + 60_000 });
  // Без итога и недавний — идёт.
  const live = run(state, `GA-${uuid(5)}`);
  mkdirSync(join(state, 'gates-at', 'clean-env-cache'));
  mkdirSync(join(state, 'gates-at', 'not-a-run'));
  const p = (id: string, repo = 'app') => composeProjectName(id, repo);

  const found = stateRunProjects(state, { repositoryIds: ['app'] });
  assert.deepEqual(
    found.projects.sort(),
    [p(gates), p(clean), p(smoke), p(pass), p(refused)].sort(),
  );
  assert.deepEqual(found.live, [p(live)]);
  // Репозиторий политики без итога прогона — тоже (второй репозиторий).
  const two = stateRunProjects(state, { repositoryIds: ['app', 'api'] });
  assert.ok(two.projects.includes(p(refused, 'api')));
  // Репозитории не названы: id — из итога прогона.
  const bare = stateRunProjects(state);
  assert.deepEqual(bare.projects.sort(), [p(gates), p(clean), p(smoke), p(pass)].sort());
  // Идёт драйвер другого цикла: все прогоны без итога — идущие.
  const busy = stateRunProjects(state, { repositoryIds: ['app'], busy: true });
  // Проход smoke с итогом своего smoke — закончен и тогда.
  assert.deepEqual(busy.live.sort(), [p(refused), p(live)].sort());
  // Нет каталога gates-at — пусто.
  assert.deepEqual(stateRunProjects(join(state, 'missing')), { projects: [], live: [] });
  // Область состояния: прогоны — в projects, идущие — в liveProjects, уборку не откладывают.
  const scope = stateStackScope({ attempts: () => [] }, state, { repositoryIds: ['app'] });
  assert.ok(scope.projects.includes(p(gates)));
  assert.deepEqual(scope.liveProjects, [p(live)]);
  assert.deepEqual(scope.keepProjects, []);
});

interface Image {
  id: string;
  repo: string;
  tag: string;
}

/** Docker в памяти: образы с тегами; `image rm` снимает ссылку `repo:tag` или id (id с чужой ссылкой — отказ, как у docker). */
function fakeDocker(images: Image[]) {
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const ok = (stdout = '') => Promise.resolve({ code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'ps' || (a === 'network' && b === 'ls') || (a === 'volume' && b === 'ls'))
      return ok();
    if (a === 'image' && b === 'ls' && args.includes('-q')) return ok();
    if (a === 'image' && b === 'ls')
      return ok(images.map((i) => `${i.id}\t${i.repo}\t${i.tag}`).join('\n'));
    if (a === 'image' && b === 'rm') {
      for (const ref of args.slice(2)) {
        const byRef = images.findIndex((i) => `${i.repo}:${i.tag}` === ref);
        if (byRef >= 0) {
          images.splice(byRef, 1);
          continue;
        }
        if (images.filter((i) => i.id === ref).length > 1)
          return Promise.resolve({
            code: 1,
            stdout: '',
            stderr: `conflict: unable to delete ${ref} (must be forced) - image is referenced in multiple repositories`,
          });
        images.splice(
          images.findIndex((i) => i.id === ref),
          1,
        );
      }
      return ok();
    }
    return Promise.resolve({ code: 1, stdout: '', stderr: 'unexpected ' + args.join(' ') });
  };
  return { docker, calls };
}

test('alpha.86 C1: при уборке состояния сняты образы его прогонов gates, чистого окружения и smoke — по ссылке; образ с тем же id у другого состояния, чужие проекты и идущий прогон целы; кэш сборки не трогается', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a86-images-')));
  const state = join(root, 'state');
  const other = join(root, 'other');
  const gates = run(state, `GA-${uuid(11)}`, { result: 'result.json', repositoryId: 'app' });
  const clean = run(state, `GA-${uuid(12)}`, { result: 'clean-env.json', repositoryId: 'app' });
  const smoke = run(state, `LS-${uuid(13)}`, { result: 'result.json', repositoryId: 'app' });
  const live = run(state, `GA-${uuid(14)}`);
  const foreign = run(other, `GA-${uuid(15)}`, { result: 'result.json', repositoryId: 'app' });
  const p = (id: string) => composeProjectName(id, 'app');
  const images: Image[] = [
    // Одинаковое содержимое — один id у трёх проектов (кэш сборки), один из них — другого состояния.
    { id: 'aaaaaaaaaaaa', repo: `${p(gates)}-web`, tag: 'latest' },
    { id: 'aaaaaaaaaaaa', repo: `${p(clean)}-web`, tag: 'latest' },
    { id: 'aaaaaaaaaaaa', repo: `${p(foreign)}-web`, tag: 'latest' },
    { id: 'bbbbbbbbbbbb', repo: `${p(gates)}-api`, tag: 'latest' },
    { id: 'cccccccccccc', repo: `${p(smoke)}-migrations`, tag: 'latest' },
    { id: 'dddddddddddd', repo: `${p(live)}-web`, tag: 'latest' },
    { id: 'eeeeeeeeeeee', repo: 'postgres', tag: '16' },
  ];
  const { docker, calls } = fakeDocker(images);
  const lines: string[] = [];
  const report = await teardownStateStacks(
    stateStackScope({ attempts: () => [] }, state, { repositoryIds: ['app'] }),
    { docker, log: (l) => lines.push(l) },
  );
  assert.ok(report, 'идущий прогон уборку не откладывает');
  assert.equal(report.ok, true, report.errors.join('; '));
  assert.deepEqual(
    images.map((i) => i.repo).sort(),
    [`${p(foreign)}-web`, `${p(live)}-web`, 'postgres'].sort(),
    'остались образ другого состояния (тот же id), идущего прогона и чужой',
  );
  assert.deepEqual(
    report.removed.map((r) => [r.project, r.reason, r.images]).sort(),
    [
      [p(gates), 'harness-name', 2],
      [p(clean), 'harness-name', 1],
      [p(smoke), 'harness-name', 1],
    ].sort(),
  );
  const rm = calls.filter((c) => c[0] === 'image' && c[1] === 'rm');
  assert.ok(
    rm.every((c) => !c.includes('-f') && !c.includes('--force')),
    'без принуждения',
  );
  assert.ok(
    rm.flatMap((c) => c.slice(2)).every((ref) => /:latest$/.test(ref)),
    'по ссылке, не по id',
  );
  assert.ok(!calls.some((c) => c.includes('prune')), 'кэш сборки и чужие образы не чистятся');
  assert.equal(lines.length, 3);

  // Без области прогонов (прежняя область) образы прогонов не находятся вовсе.
  const before: Image[] = [{ id: 'ffffffffffff', repo: `${p(gates)}-web`, tag: 'latest' }];
  const legacy = await teardownStacks(
    { roots: [state], projects: [] },
    { docker: fakeDocker(before).docker },
  );
  assert.deepEqual(legacy.removed, []);
  assert.equal(before.length, 1);
});

test('alpha.86 C2: корень controller этого состояния, открытый самим процессом драйвера, убирается на выходе (release); без release — current; корень другого состояния не отпускается', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'a86-temp-base-')));
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'a86-temp-state-')));
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'a86-temp-other-')));
  const path = join(base, `hx-${'a'.repeat(12)}-${userInfo().uid}`);
  // Процесс драйвера открыл корень своего состояния (порт ревью строит Runner в процессе).
  controllerTemp.useDir(path, state);
  try {
    assert.ok(existsSync(join(path, `.hx-pid-${process.pid}`)));
    const start = await sweepStateControllerTemp(state, { base });
    assert.equal(
      start?.entries[0]?.reason,
      'current',
      'при старте и без release корень процесса цел',
    );
    assert.ok(existsSync(path));
    // Корень другого состояния не отпускается.
    assert.equal(releaseControllerTemp(other), false);
    assert.equal(controllerTemp.active(), true);
    const exit = await sweepStateControllerTemp(state, { base, release: true });
    assert.deepEqual(
      exit?.entries.map((e) => [e.action, e.reason]),
      [['removed', 'same-state']],
    );
    assert.equal(existsSync(path), false, 'корень убран');
    assert.equal(controllerTemp.active(), false, 'процесс корень забыл');
  } finally {
    controllerTemp.useDir(undefined);
  }
  // Корень этого состояния с меткой живого чужого процесса — цел и с release.
  const kept = join(base, `hx-${'b'.repeat(12)}-${userInfo().uid}`);
  mkdirSync(kept, { mode: 0o700 });
  writeFileSync(
    join(kept, CONTROLLER_TEMP_MARKER),
    JSON.stringify({ owner: 'devcontour-harness', kind: 'controller-temp', stateDir: state }),
  );
  writeFileSync(join(kept, `.hx-pid-${process.ppid}`), '');
  await sweepStateControllerTemp(state, { base, release: true });
  assert.ok(existsSync(kept), 'живой процесс того же состояния');
});

test('alpha.86: прогон с меткой процесса — идущий, пока процесс жив (и в долгом gate без изменений каталогов); метка умершего процесса — остаток; без метки — по давности', () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'a86-run-pid-')));
  const p = (id: string) => composeProjectName(id, 'app');
  // Долгий gate: каталоги не менялись дольше RUN_LIVE_MS, процесс жив.
  const long = run(state, `GA-${uuid(21)}`, { ageMs: RUN_LIVE_MS + 60_000 });
  writeFileSync(join(state, 'gates-at', long, RUN_PID_MARKER), '4242\n');
  // Процесс прогона умер (метка осталась), каталоги менялись недавно.
  const dead = run(state, `GA-${uuid(22)}`);
  writeFileSync(join(state, 'gates-at', dead, RUN_PID_MARKER), '4343\n');
  // Прогон прежней версии без метки: давний — остаток, недавний — идущий.
  const legacyOld = run(state, `GA-${uuid(23)}`, { ageMs: RUN_LIVE_MS + 60_000 });
  const legacyNew = run(state, `GA-${uuid(24)}`);
  // Метка старше RUN_PID_MAX_MS с живым pid (pid достался другому процессу
  // после перезапуска хоста) — остаток: по времени в метке и, у метки без
  // времени, по времени её файла.
  const stale = run(state, `GA-${uuid(25)}`);
  writeFileSync(
    join(state, 'gates-at', stale, RUN_PID_MARKER),
    `4242 ${Date.now() - RUN_PID_MAX_MS - 60_000}\n`,
  );
  const staleBare = run(state, `GA-${uuid(26)}`);
  const bareMarker = join(state, 'gates-at', staleBare, RUN_PID_MARKER);
  writeFileSync(bareMarker, '4242\n');
  const old = new Date(Date.now() - RUN_PID_MAX_MS - 60_000);
  utimesSync(bareMarker, old, old);
  // Свежая метка со временем начала и живым pid — идущий.
  const fresh = run(state, `GA-${uuid(27)}`, { ageMs: RUN_LIVE_MS + 60_000 });
  writeFileSync(join(state, 'gates-at', fresh, RUN_PID_MARKER), `4242 ${Date.now() - 60_000}\n`);
  const alive = (pid: number) => pid === 4242;
  const found = stateRunProjects(state, { repositoryIds: ['app'], alive });
  assert.deepEqual(found.live.sort(), [p(long), p(legacyNew), p(fresh)].sort());
  assert.deepEqual(found.projects.sort(), [p(dead), p(legacyOld), p(stale), p(staleBare)].sort());
  // Метка живого процесса держит прогон и при идущем соседнем драйвере; метка
  // умершего — нет (без метки при соседнем драйвере — все без итога идущие).
  const busy = stateRunProjects(state, { repositoryIds: ['app'], alive, busy: true });
  assert.deepEqual(busy.live.sort(), [p(long), p(legacyOld), p(legacyNew), p(fresh)].sort());
  // Своя метка процесса теста — живой процесс по умолчанию.
  writeFileSync(join(state, 'gates-at', dead, RUN_PID_MARKER), `${process.pid}\n`);
  assert.ok(stateRunProjects(state, { repositoryIds: ['app'] }).live.includes(p(dead)));
});

test('alpha.86: образы с меткой проекта прогона снимаются только по ссылке `<проект>[-…]:<тег>`; общий тег (image: app:ready) не снимается ни по ссылке, ни по id', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'a86-label-images-')));
  const state = join(root, 'state');
  const gates = run(state, `GA-${uuid(31)}`, { result: 'result.json', repositoryId: 'app' });
  const project = composeProjectName(gates, 'app');
  const images: (Image & { label?: string })[] = [
    // Собран внутри прогона с явным image: app:ready — метка прогона, тег общий.
    { id: '111111111111', repo: 'app', tag: 'ready', label: project },
    // Тот же образ ещё и под тегом проекта: снимается только этот тег.
    { id: '222222222222', repo: 'app', tag: 'base', label: project },
    { id: '222222222222', repo: `${project}-web`, tag: 'latest', label: project },
    // Висячий образ с меткой прогона (без тега) — по id.
    { id: '333333333333', repo: '<none>', tag: '<none>', label: project },
    // Чужой образ без метки.
    { id: '444444444444', repo: 'postgres', tag: '16' },
  ];
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const ok = (stdout = '') => Promise.resolve({ code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'ps' || (a === 'network' && b === 'ls') || (a === 'volume' && b === 'ls'))
      return ok();
    if (a === 'image' && b === 'ls' && args.includes('-q')) {
      const label = args[args.indexOf('--filter') + 1]!.split('=').at(-1);
      return ok([...new Set(images.filter((i) => i.label === label).map((i) => i.id))].join('\n'));
    }
    if (a === 'image' && b === 'ls')
      return ok(images.map((i) => `${i.id}\t${i.repo}\t${i.tag}`).join('\n'));
    if (a === 'image' && b === 'rm') {
      for (const ref of args.slice(2)) {
        const byRef = images.findIndex((i) => `${i.repo}:${i.tag}` === ref);
        if (byRef >= 0) images.splice(byRef, 1);
        else if (images.filter((i) => i.id === ref).length === 1)
          images.splice(
            images.findIndex((i) => i.id === ref),
            1,
          );
        else return Promise.resolve({ code: 1, stdout: '', stderr: 'conflict: ' + ref });
      }
      return ok();
    }
    return Promise.resolve({ code: 1, stdout: '', stderr: 'unexpected ' + args.join(' ') });
  };
  const report = await teardownStateStacks(
    stateStackScope({ attempts: () => [] }, state, { repositoryIds: ['app'] }),
    { docker },
  );
  assert.ok(report);
  assert.equal(report.ok, true, report.errors.join('; '));
  assert.deepEqual(
    images.map((i) => `${i.repo}:${i.tag}`).sort(),
    ['app:base', 'app:ready', 'postgres:16'].sort(),
  );
  const removed = calls.filter((c) => c[0] === 'image' && c[1] === 'rm').flatMap((c) => c.slice(2));
  assert.deepEqual(removed.sort(), [`${project}-web:latest`, '333333333333'].sort());
});
