/**
 * 0.1.0-alpha.85, R6: уборка стеков docker состояния при `release done` и на
 * выходе драйвера. Docker подменён: настоящих вызовов docker нет. Проверяется
 * строгость: снимается только проект, все контейнеры которого запущены из
 * корней этого состояния, или проект с именем попытки этого состояния;
 * чужие проекты, идущие попытки и общие имена с чужими контейнерами — нет.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeProjectName } from '../src/environment/attempt-ports.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
import {
  stackTeardownDisabled,
  stateStackScope,
  teardownStacks,
  teardownStateStacks,
} from '../src/control/stack-teardown.ts';

interface Fake {
  containers: { id: string; project: string; dir: string }[];
  networks: { id: string; project: string }[];
  volumes: { name: string; project: string }[];
  images: { id: string; repo: string; project?: string }[];
}

/** Docker в памяти: списки по меткам и удаление; журнал вызовов. */
function fakeDocker(state: Fake) {
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const ok = (stdout = '') => Promise.resolve({ code: 0, stdout, stderr: '' });
    const [a, b] = args;
    if (a === 'ps')
      return ok(state.containers.map((c) => `${c.id}\t${c.project}\t${c.dir}`).join('\n'));
    if (a === 'network' && b === 'ls')
      return ok(state.networks.map((n) => `${n.id}\t${n.project}`).join('\n'));
    if (a === 'volume' && b === 'ls')
      return ok(state.volumes.map((v) => `${v.name}\t${v.project}`).join('\n'));
    if (a === 'image' && b === 'ls' && args.includes('-q')) {
      const label = args[args.indexOf('--filter') + 1]!.split('=').at(-1);
      return ok(
        state.images
          .filter((i) => i.project === label)
          .map((i) => i.id)
          .join('\n'),
      );
    }
    if (a === 'image' && b === 'ls')
      return ok(state.images.map((i) => `${i.id}\t${i.repo}`).join('\n'));
    const drop = <T>(list: T[], keep: (x: T) => boolean) =>
      list.splice(0, list.length, ...list.filter(keep));
    if (a === 'rm') drop(state.containers, (c) => !args.includes(c.id));
    else if (a === 'network' && b === 'rm') drop(state.networks, (n) => !args.includes(n.id));
    else if (a === 'volume' && b === 'rm') drop(state.volumes, (v) => !args.includes(v.name));
    else if (a === 'image' && b === 'rm') drop(state.images, (i) => !args.includes(i.id));
    else return Promise.resolve({ code: 1, stdout: '', stderr: 'unexpected ' + args.join(' ') });
    return ok();
  };
  return { docker, calls };
}

test('alpha.85 R6: снимаются проекты из корней состояния и проекты попыток; чужое, общее имя и идущая попытка — нет', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a85-teardown-')));
  const state = join(root, 'state');
  const cache = join(root, 'cache', 'abc');
  const worktree = join(cache, 'app', 'worktrees', 'A2');
  const elsewhere = join(root, 'other-state', 'worktree');
  const done = composeProjectName('A1', 'app');
  const live = composeProjectName('A3', 'app');
  const fake: Fake = {
    containers: [
      // Кандидат исполнителя: свой проект из дерева попытки (имя не harness:
      // только контейнеры, тома, сети и образы с этой меткой могут быть чужими).
      { id: 'aaaaaa01', project: 'writer-a2', dir: worktree },
      { id: 'aaaaaa02', project: 'writer-a2', dir: worktree },
      // Проект попытки этого состояния — по имени.
      { id: 'bbbbbb01', project: done, dir: join(state, 'artifacts', 'A1') },
      // Общее имя: один контейнер наш, другой — чужого состояния.
      { id: 'cccccc01', project: 'worktree', dir: join(cache, 'app', 'worktrees', 'A1') },
      { id: 'cccccc02', project: 'worktree', dir: elsewhere },
      // Чужой проект.
      { id: 'dddddd01', project: 'hx-app-0123456789ab', dir: elsewhere },
      // Идущая попытка.
      { id: 'eeeeee01', project: live, dir: join(cache, 'app', 'worktrees', 'A3') },
    ],
    networks: [
      { id: 'nnnnnn01', project: 'writer-a2' },
      { id: 'nnnnnn02', project: 'worktree' },
      { id: 'nnnnnn03', project: 'hx-app-0123456789ab' },
    ],
    volumes: [
      { name: 'writer-a2_db', project: 'writer-a2' },
      { name: `${done}_pg`, project: done },
      { name: 'hx-app-0123456789ab_pg', project: 'hx-app-0123456789ab' },
    ],
    images: [
      { id: 'ffffff01', repo: `${done}-web` },
      { id: 'ffffff02', repo: 'writer-a2-api', project: 'writer-a2' },
      { id: 'ffffff03', repo: 'hx-app-0123456789ab-web' },
      { id: 'ffffff04', repo: 'worktree-web', project: 'worktree' },
      { id: 'ffffff05', repo: 'postgres' },
    ],
  };
  const { docker, calls } = fakeDocker(fake);
  const lines: string[] = [];
  const report = await teardownStacks(
    {
      roots: [state, cache],
      projects: [done, live],
      keepProjects: [live],
      keepDirs: [join(cache, 'app', 'worktrees', 'A3')],
    },
    { docker, log: (l) => lines.push(l) },
  );
  assert.equal(report.ok, true, report.errors.join('; '));
  assert.deepEqual(
    report.removed.map((r) => [r.project, r.reason, r.containers, r.networks, r.volumes, r.images]),
    [
      [done, 'harness-name', 1, 0, 1, 1],
      ['worktree', 'partial', 1, 0, 0, 0],
      ['writer-a2', 'partial', 2, 0, 0, 0],
    ],
  );
  assert.deepEqual(report.kept, [live]);
  assert.deepEqual(
    fake.containers.map((c) => c.id),
    ['cccccc02', 'dddddd01', 'eeeeee01'],
    'чужие и идущие контейнеры на месте',
  );
  assert.deepEqual(
    fake.networks.map((n) => n.id),
    ['nnnnnn01', 'nnnnnn02', 'nnnnnn03'],
  );
  assert.deepEqual(
    fake.volumes.map((v) => v.name),
    ['writer-a2_db', 'hx-app-0123456789ab_pg'],
  );
  assert.deepEqual(
    fake.images.map((i) => i.id),
    ['ffffff02', 'ffffff03', 'ffffff04', 'ffffff05'],
  );
  assert.equal(lines.length, 3);
  assert.match(lines.join('\n'), /убран стек docker writer-a2 .*контейнеров 2, сетей 0, томов 0/);
  assert.ok(!calls.some((c) => c[0] === 'compose'), 'compose не вызывается');
});

test('alpha.85 R6: docker не отвечает — ничего не убрано, причина в отчёте; выключено в тестах; идущая попытка откладывает уборку', async () => {
  const calls: string[][] = [];
  const down: DockerRun = (args) => {
    calls.push(args);
    return Promise.resolve({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' });
  };
  const report = await teardownStacks(
    { roots: ['/nonexistent-state'], projects: [] },
    { docker: down },
  );
  assert.equal(report.ok, false);
  assert.deepEqual(report.removed, []);
  assert.match(report.errors[0]!, /Cannot connect/);
  assert.equal(calls.length, 1);

  assert.equal(stackTeardownDisabled(), true, 'temp-scope выключает уборку в тестах');
  assert.equal(await teardownStateStacks({ roots: ['/x'], projects: [] }), undefined);
  const logs: string[] = [];
  const busy = await teardownStateStacks(
    { roots: ['/x'], projects: ['hx-a'], keepProjects: ['hx-a'] },
    { docker: down, log: (l) => logs.push(l) },
  );
  assert.equal(busy, undefined);
  assert.match(logs[0]!, /отложена/);
  assert.equal(calls.length, 1, 'docker не вызван');
});

test('alpha.85 R6: область состояния — каталог состояния, кэш его деревьев, деревья и проекты попыток; идущие — в keep', () => {
  const view = {
    attempts: () =>
      [
        { id: 'A1', repositoryId: 'app', status: 'succeeded', worktree: '/w/A1' },
        { id: 'A2', repositoryId: 'app', status: 'active', worktree: '/w/A2' },
      ] as never,
  };
  const scope = stateStackScope(view, '/states/s1', { repositories: ['/states/s1/app'] });
  assert.equal(scope.roots[0], '/states/s1');
  assert.match(scope.roots[1]!, /devcontour-harness[/\\][0-9a-f]{16}$/);
  assert.deepEqual(scope.roots.slice(2), ['/w/A1', '/w/A2']);
  assert.deepEqual(scope.projects, [
    composeProjectName('A1', 'app'),
    composeProjectName('A2', 'app'),
  ]);
  assert.deepEqual(scope.keepProjects, [composeProjectName('A2', 'app')]);
  assert.deepEqual(scope.keepDirs, ['/w/A2', '/states/s1/app'], 'каталоги репозиториев — в keep');
});

test('alpha.85 review A-B1, S6: общее имя проекта из корней состояния — только контейнеры, чужой том того же имени цел; проект hx-* из корней — целиком; стек из каталога репозитория внутри состояния не тронут', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a85-teardown-')));
  const state = join(root, 'work');
  const repo = join(state, 'app');
  const tree = join(state, 'agent', 'abcdefabcdef', 'worktree');
  const agentTree = join(state, 'agent', '0123456789ab', 'hx-agent-0123456789ab');
  const fake: Fake = {
    containers: [
      // Прежнее дерево агента с именем `worktree`: все контейнеры — из корня,
      // а том `worktree_pgdata` (после compose down) — другого цикла машины.
      { id: 'aaaaaa01', project: 'worktree', dir: tree },
      { id: 'bbbbbb01', project: 'hx-agent-0123456789ab-1234abcd', dir: agentTree },
      // Собственный стек владельца из репозитория внутри каталога состояния.
      { id: 'cccccc01', project: 'app', dir: repo },
    ],
    networks: [
      { id: 'nnnnnn01', project: 'worktree' },
      { id: 'nnnnnn02', project: 'hx-agent-0123456789ab-1234abcd' },
      { id: 'nnnnnn03', project: 'app' },
    ],
    volumes: [
      { name: 'worktree_pgdata', project: 'worktree' },
      { name: 'hx-agent-0123456789ab-1234abcd_db', project: 'hx-agent-0123456789ab-1234abcd' },
      { name: 'app_pgdata', project: 'app' },
    ],
    images: [{ id: 'ffffff01', repo: 'worktree-web', project: 'worktree' }],
  };
  const { docker } = fakeDocker(fake);
  const report = await teardownStacks(
    { roots: [state], projects: [], keepDirs: [repo] },
    { docker },
  );
  assert.equal(report.ok, true, report.errors.join('; '));
  assert.deepEqual(
    report.removed.map((r) => [r.project, r.reason, r.containers, r.networks, r.volumes, r.images]),
    [
      ['hx-agent-0123456789ab-1234abcd', 'working-dir', 1, 1, 1, 0],
      ['worktree', 'partial', 1, 0, 0, 0],
    ],
  );
  assert.ok(
    !report.removed.some((r) => r.project === 'app'),
    'стек каталога репозитория не тронут',
  );
  assert.deepEqual(
    fake.volumes.map((v) => v.name),
    ['worktree_pgdata', 'app_pgdata'],
    'чужой том общего имени и том владельца целы',
  );
  assert.deepEqual(
    fake.containers.map((c) => c.id),
    ['cccccc01'],
  );
  assert.deepEqual(
    fake.images.map((i) => i.id),
    ['ffffff01'],
  );
});

test('alpha.85 review: каталог состояния внутри репозитория — стеки состояния сняты (решает самый вложенный каталог), стек корня репозитория цел', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a85-teardown-')));
  const repo = join(root, 'app');
  const state = join(repo, '.harness');
  const busyTree = join(state, 'agent', 'feedfeedfeed', 'hx-agent-feedfeedfeed');
  const fake: Fake = {
    containers: [
      { id: 'aaaaaa01', project: 'hx-a1-0011', dir: join(state, 'w', 'A1') },
      { id: 'bbbbbb01', project: 'mine', dir: join(state, 'tree') },
      { id: 'cccccc01', project: 'app', dir: repo },
      { id: 'dddddd01', project: 'hx-agent-feedfeedfeed-1234abcd', dir: busyTree },
    ],
    networks: [],
    volumes: [],
    images: [],
  };
  const { docker } = fakeDocker(fake);
  const report = await teardownStacks(
    { roots: [state], projects: [], keepDirs: [busyTree, repo] },
    { docker },
  );
  assert.equal(report.ok, true, report.errors.join('; '));
  assert.deepEqual(
    report.removed.map((r) => [r.project, r.reason]),
    [
      ['hx-a1-0011', 'working-dir'],
      ['mine', 'partial'],
    ],
  );
  assert.deepEqual(
    fake.containers.map((c) => c.id),
    ['cccccc01', 'dddddd01'],
    'стек репозитория и дерево идущего цикла целы',
  );
});

test('ревью R2-N1: репозиторий — сам каталог состояния — снимаются только стеки из подкаталогов harness (деревья попыток, <состояние>/agent); стеки владельца из каталога и его подкаталогов целы', async () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a85-teardown-')));
  const view = {
    attempts: () =>
      [
        {
          id: 'A1',
          repositoryId: 'app',
          status: 'succeeded',
          worktree: join(state, 'trees', 'A1'),
        },
      ] as never,
  };
  const scope = stateStackScope(view, state, { repositories: [state] });
  assert.equal(scope.roots[0], join(state, 'agent'), 'корень — не весь каталог состояния');
  assert.ok(!scope.roots.includes(state));
  const fake: Fake = {
    containers: [
      { id: 'aaaaaa01', project: 'attempt', dir: join(state, 'trees', 'A1') },
      { id: 'aaaaaa02', project: 'loop', dir: join(state, 'agent', 'L1', 'worktree') },
      { id: 'cccccc01', project: 'app', dir: state },
      { id: 'cccccc02', project: 'owner', dir: join(state, 'docker') },
      { id: 'cccccc03', project: 'tools', dir: join(state, 'tree') },
    ],
    networks: [],
    volumes: [],
    images: [],
  };
  const { docker } = fakeDocker(fake);
  const report = await teardownStacks(scope, { docker });
  assert.deepEqual(report.removed.map((r) => r.project).sort(), ['attempt', 'loop']);
  assert.deepEqual(
    fake.containers.map((c) => c.id),
    ['cccccc01', 'cccccc02', 'cccccc03'],
    'стеки владельца из каталога репозитория и его подкаталогов целы',
  );
});
