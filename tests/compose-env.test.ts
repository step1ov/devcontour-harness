/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment --
 * Тест правит сырой JSON политики до разбора схемой.
 */
/**
 * 0.1.0-alpha.70 (follow-up a69): сервисы попытки в docker compose.
 * `env-up` снимает остатки проекта попытки, поднимает стек с `--wait`,
 * дописывает динамические порты в файл окружения попытки (gates получают их
 * в окружении), при отказе готовности — `ps -a` и хвосты журналов
 * нездоровых сервисов, замаскированные; `env-down` — `down -v`;
 * `env-sweep` — уборка проектов hx-* попыток, которых нет среди идущих.
 * Docker не запускается: подставной `docker` записывает вызовы.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  composeDown,
  composeProjectDown,
  composeSweep,
  composeUp,
  ownedComposeProjects,
  servicePortEnv,
  servicePortsFromFile,
  type DockerRun,
} from '../src/environment/compose-env.ts';
import { composeProjectName } from '../src/environment/attempt-ports.ts';

const ps = JSON.stringify([
  {
    Service: 'db',
    State: 'running',
    Health: 'healthy',
    Publishers: [{ URL: '127.0.0.1', TargetPort: 5432, PublishedPort: 21543, Protocol: 'tcp' }],
  },
  {
    Service: 'rabbit',
    State: 'exited',
    ExitCode: 1,
    Publishers: [],
  },
]);

function fake(upCode: number) {
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    if (args.includes('up'))
      return Promise.resolve({
        code: upCode,
        stdout: '',
        stderr: upCode ? 'dependency failed to start: container rabbit is unhealthy' : '',
      });
    if (args.includes('ps')) return Promise.resolve({ code: 0, stdout: ps, stderr: '' });
    if (args.includes('logs'))
      return Promise.resolve({
        code: 0,
        stdout: 'eacces .erlang.cookie secret-pass-123',
        stderr: '',
      });
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  return { calls, docker };
}

test('env-up: остатки сняты, стек с --wait, порты в файле окружения; отказ готовности — ps и журналы, замаскированные', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compose-env-')));
  const file = join(dir, 'attempt-env.json');
  writeFileSync(
    file,
    JSON.stringify({ HARNESS_ATTEMPT_ID: 'r1', COMPOSE_PROJECT_NAME: 'hx-app-abc' }),
  );
  const env = { COMPOSE_PROJECT_NAME: 'hx-app-abc', HARNESS_ATTEMPT_ENV_FILE: file };
  const ok = fake(0);
  const up = await composeUp({
    env,
    cwd: dir,
    files: ['compose.yml'],
    waitTimeoutS: 30,
    docker: ok.docker,
  });
  assert.equal(up.ok, true);
  assert.deepEqual(ok.calls[0], [
    'compose',
    '-p',
    'hx-app-abc',
    '-f',
    'compose.yml',
    'down',
    '-v',
    '--remove-orphans',
    '-t',
    '2',
  ]);
  assert.deepEqual(ok.calls[1], [
    'compose',
    '-p',
    'hx-app-abc',
    '-f',
    'compose.yml',
    'up',
    '-d',
    '--wait',
    '--wait-timeout',
    '30',
  ]);
  assert.deepEqual(up.env, { HX_DB_5432: '21543' });
  assert.equal(servicePortEnv('my-api', 3000), 'HX_MY_API_3000');
  const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  assert.equal(written.HX_DB_5432, '21543');
  assert.equal(written.HARNESS_ATTEMPT_ID, 'r1', 'прежние переменные попытки сохранены');
  // Файл с тестовыми секретами попытки — только владельцу (alpha.72, ревью M1).
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(servicePortsFromFile(readFileSync(file, 'utf8')), { HX_DB_5432: '21543' });
  assert.deepEqual(
    (
      JSON.parse(readFileSync(join(dir, 'compose-services.json'), 'utf8')) as {
        services: Record<string, { ports: unknown }>;
      }
    ).services.db?.ports,
    { '5432': { host: '127.0.0.1', port: 21543 } },
  );

  const bad = fake(1);
  const failed = await composeUp({
    env,
    cwd: dir,
    docker: bad.docker,
    redact: (s) => s.replaceAll('secret-pass-123', '***'),
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(
    failed.readiness?.services.map((s) => [s.service, s.state]),
    [
      ['db', 'running'],
      ['rabbit', 'exited'],
    ],
  );
  assert.match(failed.readiness?.error ?? '', /rabbit is unhealthy/);
  assert.equal(failed.readiness?.logs.rabbit, 'eacces .erlang.cookie ***');
  assert.ok(bad.calls.some((c) => c.includes('logs') && c.includes('rabbit')));
  assert.ok(
    !bad.calls.some((c) => c.includes('logs') && c.includes('db')),
    'здоровый сервис без журнала',
  );
  assert.match(readFileSync(join(dir, 'compose-readiness.json'), 'utf8'), /rabbit/);

  const down = fake(0);
  assert.deepEqual(await composeDown({ env, cwd: dir, docker: down.docker }), {
    project: 'hx-app-abc',
    ok: true,
  });
  assert.deepEqual(down.calls[0], [
    'compose',
    '-p',
    'hx-app-abc',
    'down',
    '-v',
    '--remove-orphans',
    '-t',
    '2',
  ]);
  await assert.rejects(composeUp({ env: {}, cwd: dir, docker: ok.docker }), /COMPOSE_PROJECT_NAME/);
});

test('env-sweep: только записи env-up известных попыток в каталоге controller, проект — выведенный; живость — перед снятием', async () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'sweep-state-')));
  const write = (dir: string, file: string, data: Record<string, unknown>) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), JSON.stringify(data));
  };
  const record = (attempt: string, repo = 'app', project = composeProjectName(attempt, repo)) =>
    write(join(state, 'artifacts', attempt), `compose-services.${repo}.json`, {
      owner: 'harness-env-up',
      project,
      attemptId: attempt,
      repositoryId: repo,
      services: {},
    });
  record('r-live');
  record('r-dead');
  record('r-racy');
  // Подлог: имя проекта не выведено из попытки (чужой стек).
  record('r-forged', 'app', 'hx-other-install-123');
  // Подлог в рабочем дереве и запись неизвестной попытки — не читаются.
  write(join(state, 'worktrees', 'r-dead', 'src'), 'compose-services.app.json', {
    owner: 'harness-env-up',
    project: 'hx-victim',
    attemptId: 'r-dead',
    repositoryId: 'app',
  });
  record('r-unknown');
  const known = ['r-live', 'r-dead', 'r-racy', 'r-forged'].map((id) => ({
    id,
    dir: join(state, 'artifacts', id),
  }));
  const owned = await ownedComposeProjects(known, ['app']);
  assert.deepEqual(owned.map((o) => o.attemptId).sort(), ['r-dead', 'r-live', 'r-racy']);
  const name = (a: string) => composeProjectName(a, 'app');
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    if (args[0] === 'ps')
      return Promise.resolve({
        code: 0,
        stdout:
          [
            name('r-live'),
            name('r-dead'),
            name('r-racy'),
            name('r-unknown'),
            'hx-victim',
            'hx-other-install-123',
          ].join('\n') + '\n',
        stderr: '',
      });
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  const alive = (a: string) => a === 'r-live';
  const dry = await composeSweep({ env: {}, cwd: '/', owned, alive, docker });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.stale, [name('r-dead'), name('r-racy')].sort());
  assert.deepEqual(dry.removed, []);
  assert.equal(dry.ignored, 3, 'неизвестная попытка, подлог в дереве и чужой стек не тронуты');
  // Попытка r-racy началась между списком и снятием: второй запрос живости
  // (перепроверка перед снятием) её видит — стек остаётся. Без перепроверки
  // тест падает.
  const asked = new Map<string, number>();
  const real = await composeSweep({
    env: {},
    cwd: '/',
    owned,
    alive: (a) => {
      const n = (asked.get(a) ?? 0) + 1;
      asked.set(a, n);
      return a === 'r-live' || (a === 'r-racy' && n > 1);
    },
    confirm: true,
    docker,
  });
  assert.deepEqual(real.removed, [name('r-dead')]);
  assert.deepEqual(
    calls.filter((c) => c[0] === 'compose').map((c) => c[2]),
    [name('r-dead')],
  );
});

test('CLI env-up: подставной docker в PATH; отказ готовности — код 1 и диагностика в stderr', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compose-cli-')));
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
case "$*" in
  *" up "*) echo "container db is unhealthy" >&2; exit 1 ;;
  *" ps "*) echo '[{"Service":"db","State":"running","Health":"unhealthy","Publishers":[]}]' ;;
  *" logs "*) echo "db: not ready pass=z9q" ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const r = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), cli, 'env-up', '--wait', '5'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        COMPOSE_PROJECT_NAME: 'hx-app-x',
        // Объявленный секрет политики с несекретным именем и коротким значением.
        DB_PASS: 'z9q',
        HARNESS_SECRET_NAMES: 'DB_PASS',
      },
    },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /стек hx-app-x не готов: container db is unhealthy/);
  assert.match(r.stderr, /--- db .*\n.*db: not ready pass=/);
  assert.doesNotMatch(r.stderr + r.stdout, /z9q/, 'объявленный секрет замаскирован');
  const noProject = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), cli, 'env-up'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPOSE_PROJECT_NAME: '' },
    },
  );
  assert.notEqual(noProject.status, 0);
  assert.match(noProject.stdout + noProject.stderr, /NOT_READY/);
});

test('ревью 1: gate фазы получает порты сервисов, поднятых setup этой фазы; порты прошлой фазы не переносятся', async () => {
  const { setup, runAll, implement, approve } = await import('./runner-fixture.ts');
  const up = `const fs=require('fs');const f=process.env.HARNESS_ATTEMPT_ENV_FILE;const d=JSON.parse(fs.readFileSync(f,'utf8'));
if(d.HX_DB_5432) {console.error('stale port '+d.HX_DB_5432);process.exit(3)}
d.HX_DB_5432=process.env.DEVCONTOUR_PHASE==='candidate'?'21001':'21002';d.HARNESS_SERVICE_PORT_KEYS='HX_DB_5432';fs.writeFileSync(f,JSON.stringify(d));`;
  const gate = `const want=process.env.DEVCONTOUR_PHASE==='candidate'?'21001':'21002';const ok=process.env.HX_DB_5432===want&&process.env.HX_DB_USER==='app';
require('fs').writeFileSync(process.env.DEVCONTOUR_REPORT_PATH,'<testsuite><testcase classname="svc" name="port">'+(ok?'':'<failure message="got '+process.env.HX_DB_5432+' want '+want+'"/>')+'</testcase></testsuite>');process.exit(ok?0:1);`;
  const ctx = setup({
    scenario: { writer: implement(), reviewer: approve() },
    policy: (p: Record<string, any>) => {
      delete p.harnessMode;
      p.maxAttempts = 1;
      p.repositories[0].gates[0].command = [process.execPath, '-e', gate];
      // Переменная политики с тем же префиксом — не порт: остаётся (ревью 2).
      p.environment = { ...p.environment, values: { ...p.environment.values, HX_DB_USER: 'app' } };
      p.repositories[0].lifecycle = {
        setup: [{ id: 'services', command: [process.execPath, '-e', up], timeoutMs: 30_000 }],
        ready: [],
        teardown: [{ id: 'down', command: [process.execPath, '-e', '0'], timeoutMs: 30_000 }],
      };
    },
  });
  await runAll(ctx);
  const a = ctx.engine.read((v) => v.attempts('add-greeting')[0]!);
  assert.equal(a.status, 'succeeded', a.error);
  const gates = a.evidence.filter((e) => e.kind === 'test');
  assert.deepEqual(
    gates.map((e) => [e.phase, e.passed]),
    [
      ['candidate', true],
      ['integration', true],
    ],
  );
});

test('ревью 1: env-up там, где файл окружения не записать (gate под границей), — стек поднят, предупреждение вместо исключения; маска до обрезки', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compose-ro-')));
  const ro = join(dir, 'ro');
  mkdirSync(ro);
  writeFileSync(join(ro, 'attempt-env.json'), '{}');
  chmodSync(ro, 0o500);
  try {
    const up = await composeUp({
      env: {
        COMPOSE_PROJECT_NAME: 'hx-app-ro',
        HARNESS_ATTEMPT_ENV_FILE: join(ro, 'attempt-env.json'),
      },
      cwd: dir,
      docker: fake(0).docker,
    });
    assert.equal(up.ok, true);
    assert.match(up.warnings?.join('\n') ?? '', /не записан.*для шагов lifecycle/);
  } finally {
    chmodSync(ro, 0o700);
  }
  // Секрет на границе обрезки маскируется целиком: маска — до обрезки.
  const secret = 'S3CRET-VALUE-XYZ';
  // Секрет пересекает границу обрезки хвоста (8000): обрезка до маски
  // оставила бы «ALUE-XYZ».
  const long = secret + 'x'.repeat(8000 - 8);
  const bad: DockerRun = (args) =>
    Promise.resolve(
      args.includes('up')
        ? { code: 1, stdout: '', stderr: 'boom' }
        : args.includes('ps')
          ? { code: 0, stdout: ps, stderr: '' }
          : args.includes('logs')
            ? { code: 0, stdout: long, stderr: '' }
            : { code: 0, stdout: '', stderr: '' },
    );
  const failed = await composeUp({
    env: { COMPOSE_PROJECT_NAME: 'hx-app-ro' },
    cwd: dir,
    docker: bad,
    redact: (t) => t.replaceAll(secret, '***'),
  });
  assert.doesNotMatch(failed.readiness?.logs.rabbit ?? '', /VALUE-XYZ|ALUE/);
});

test('ревью 3: env-up пишет запись владения своего репозитория (compose-services.<репозиторий>.json)', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compose-rec-')));
  const file = join(dir, 'attempt-env.api.json');
  writeFileSync(file, '{}');
  const project = composeProjectName('r1', 'api');
  await composeUp({
    env: {
      COMPOSE_PROJECT_NAME: project,
      HARNESS_ATTEMPT_ENV_FILE: file,
      HARNESS_ATTEMPT_ID: 'r1',
      DEVCONTOUR_REPOSITORY_ID: 'api',
    },
    cwd: dir,
    docker: fake(0).docker,
  });
  const record = JSON.parse(readFileSync(join(dir, 'compose-services.api.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    [record.owner, record.project, record.attemptId, record.repositoryId],
    ['harness-env-up', project, 'r1', 'api'],
  );
  const owned = await ownedComposeProjects([{ id: 'r1', dir }], ['app', 'api']);
  assert.deepEqual(
    owned.map((o) => [o.repositoryId, o.project]),
    [['api', project]],
  );
});

/**
 * Подставной docker с состоянием (P13-4): контейнеры compose и «мосты»
 * `docker run --label com.docker.compose.project=<проект>`, которые compose
 * не снимает, и сеть проекта, которая остаётся, пока к ней подключён
 * контейнер.
 */
function dockerWithBridges(projects: string[]) {
  let n = 0;
  const id = () => (0xabc000 + n++).toString(16).padStart(12, '0');
  const containers = projects.flatMap((project) => [
    { id: id(), project, compose: true },
    { id: id(), project, compose: false },
    { id: id(), project, compose: false },
  ]);
  const networks = projects.map((project) => ({ id: id(), project }));
  const volumes = projects.map((project) => ({ name: project + '_data', project }));
  const calls: string[][] = [];
  const labelled = (args: string[]) => {
    const f = args[args.indexOf('--filter') + 1] ?? '';
    return f.replace(/^label=com\.docker\.compose\.project=/, '');
  };
  const ok = (stdout = '') => Promise.resolve({ code: 0, stdout, stderr: '' });
  const docker: DockerRun = (args) => {
    calls.push(args);
    if (args[0] === 'compose' && args.includes('down')) {
      const project = args[2]!;
      for (let i = containers.length - 1; i >= 0; i--)
        if (containers[i]!.project === project && containers[i]!.compose) containers.splice(i, 1);
      if (!containers.some((c) => c.project === project))
        for (let i = networks.length - 1; i >= 0; i--)
          if (networks[i]!.project === project) networks.splice(i, 1);
      if (args.includes('-v'))
        for (let i = volumes.length - 1; i >= 0; i--)
          if (volumes[i]!.project === project) volumes.splice(i, 1);
      return ok();
    }
    if (args[0] === 'volume' && args[1] === 'ls') {
      const project = labelled(args);
      return ok(
        volumes
          .filter((v) => v.project === project)
          .map((v) => v.name + '\n')
          .join(''),
      );
    }
    if (args[0] === 'volume' && args[1] === 'rm') {
      for (const x of args.slice(2)) {
        const i = volumes.findIndex((v) => v.name === x);
        if (i >= 0) volumes.splice(i, 1);
      }
      return ok();
    }
    if (args[0] === 'ps') {
      const project = labelled(args);
      return ok(
        containers
          .filter((c) => c.project === project)
          .map((c) => c.id + '\n')
          .join(''),
      );
    }
    if (args[0] === 'rm') {
      for (const x of args.slice(1)) {
        const i = containers.findIndex((c) => c.id === x);
        if (i >= 0) containers.splice(i, 1);
      }
      return ok();
    }
    if (args[0] === 'network' && args[1] === 'ls' && args.includes('--format'))
      return ok(networks.map((w) => w.project + '\n').join(''));
    if (args[0] === 'network' && args[1] === 'ls') {
      const project = labelled(args);
      return ok(
        networks
          .filter((c) => c.project === project)
          .map((c) => c.id + '\n')
          .join(''),
      );
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      for (const x of args.slice(2)) {
        if (containers.some((c) => networks.find((w) => w.id === x)?.project === c.project))
          return Promise.resolve({ code: 1, stdout: '', stderr: 'network has active endpoints' });
        const i = networks.findIndex((w) => w.id === x);
        if (i >= 0) networks.splice(i, 1);
      }
      return ok();
    }
    return ok();
  };
  /** Мосты вышли и убраны `--rm`: остались только сети. */
  const onlyNetworks = () => containers.splice(0, containers.length);
  const left = (project: string) => ({
    containers: containers.filter((c) => c.project === project).length,
    networks: networks.filter((w) => w.project === project).length,
  });
  const volumesOf = (project: string) => volumes.filter((v) => v.project === project).length;
  return { docker, calls, left, onlyNetworks, volumesOf };
}

// P13-4: контейнеры-мосты тестового помощника продукта (`docker run --rm
// --label com.docker.compose.project=…`) переживали env-down, сеть проекта
// оставалась, и cleanup-proof отклонял сдачу; ведущий убирал их `docker rm -f`.
test('P13-4: env-down, снятие проекта прогона и env-sweep убирают контейнеры и сети с меткой проекта hx-*; чужой проект не трогают', async () => {
  const attempt = 'hx-app-62e3d52674cb';
  const d = dockerWithBridges([attempt, 'myapp']);
  const down = await composeDown({
    env: { COMPOSE_PROJECT_NAME: attempt },
    cwd: '/',
    docker: d.docker,
  });
  assert.equal(down.ok, true, down.error);
  assert.deepEqual(down.leftovers, { containers: 2, networks: 1 });
  assert.deepEqual(d.left(attempt), { containers: 0, networks: 0 });
  // Проект не hx-*: только compose down, остатки по метке не трогаются.
  const other = await composeDown({
    env: { COMPOSE_PROJECT_NAME: 'myapp' },
    cwd: '/',
    docker: d.docker,
  });
  assert.equal(other.leftovers, undefined);
  assert.deepEqual(d.left('myapp'), { containers: 2, networks: 1 });
  assert.ok(
    !d.calls.some((c) => c.includes('label=com.docker.compose.project=myapp')),
    'проект не hx-* по метке не перечисляется',
  );

  // Проект прогона вне попытки (gates --sha).
  const run = 'hx-gates-1a2b3c';
  const g = dockerWithBridges([run]);
  const projectDown = await composeProjectDown(run, { env: {}, cwd: '/', docker: g.docker });
  assert.equal(projectDown.ok, true, projectDown.error);
  assert.deepEqual(projectDown.leftovers, { containers: 2, networks: 1 });
  assert.deepEqual(g.left(run), { containers: 0, networks: 0 });

  // env-sweep --yes: стек мёртвой попытки целиком.
  const dead = composeProjectName('r-dead', 'app');
  const w = dockerWithBridges([dead]);
  const list: DockerRun = (args, options) =>
    args[0] === 'ps' && args.includes('--format')
      ? Promise.resolve({ code: 0, stdout: dead + '\n', stderr: '' })
      : w.docker(args, options);
  const swept = await composeSweep({
    env: {},
    cwd: '/',
    owned: [{ project: dead, attemptId: 'r-dead', repositoryId: 'app', file: '/x' }],
    alive: () => false,
    confirm: true,
    docker: list,
  });
  assert.deepEqual(swept.removed, [dead]);
  assert.deepEqual('leftovers' in swept && swept.leftovers, { containers: 2, networks: 1 });
  assert.deepEqual(w.left(dead), { containers: 0, networks: 0 });
});

// Ревью alpha.78 M1: мост вышел и убран `--rm` после `compose down` самого
// помощника — у проекта не осталось контейнеров, только сеть. Снятие проекта
// прогона выходило раньше времени, env-sweep искал проекты только по
// контейнерам.
test('ревью alpha.78 M1: от проекта hx-* осталась только сеть — её убирают снятие проекта прогона и env-sweep', async () => {
  const run = 'hx-gates-9f8e7d';
  const g = dockerWithBridges([run]);
  g.onlyNetworks();
  const down = await composeProjectDown(run, { env: {}, cwd: '/', docker: g.docker });
  assert.equal(down.ok, true, down.error);
  assert.equal(down.present, true);
  assert.deepEqual(down.leftovers, { containers: 0, networks: 1, volumes: 1 });
  assert.deepEqual(g.left(run), { containers: 0, networks: 0 });
  assert.equal(
    g.volumesOf(run),
    0,
    'тома проекта без контейнеров убраны (compose down не запускался)',
  );
  // Чистый проект — как раньше: present false.
  const clean = await composeProjectDown(run, { env: {}, cwd: '/', docker: g.docker });
  assert.deepEqual([clean.present, clean.ok], [false, true]);

  const dead = composeProjectName('r-dead', 'app');
  const other = composeProjectName('r-other', 'app');
  const w = dockerWithBridges([dead, other]);
  w.onlyNetworks();
  const list: DockerRun = (args, options) =>
    args[0] === 'ps' && args.includes('--format')
      ? Promise.resolve({ code: 0, stdout: '', stderr: '' })
      : w.docker(args, options);
  const swept = await composeSweep({
    env: {},
    cwd: '/',
    owned: [{ project: dead, attemptId: 'r-dead', repositoryId: 'app', file: '/x' }],
    alive: () => false,
    confirm: true,
    docker: list,
  });
  assert.deepEqual(swept.stale, [dead]);
  assert.deepEqual(swept.removed, [dead]);
  assert.deepEqual(w.left(dead), { containers: 0, networks: 0 });
  assert.deepEqual(w.left(other), { containers: 0, networks: 1 }, 'не своя запись — не тронута');
});

// P14a-7 (alpha.79): мосты помощника продукта без метки проекта держали сеть
// `<проект>_default` («has active endpoints»), а `env-down` с `data.ok: false`
// выходил с кодом 0, и очистка попытки считалась прошедшей.
test('P14a-7: env-down убирает с сетей проекта контейнеры без метки с именем <проект>-…, чужие не трогает; затем сеть', async () => {
  const project = 'hx-app-c757ad0c0da0';
  const net = { id: 'aaa000000001', name: `${project}_default` };
  const containers = [
    { id: 'bbb000000001', name: `${project}-acceptance-admin-api-1`, network: net.id },
    { id: 'bbb000000002', name: `${project}-acceptance-client-api-2`, network: net.id },
    // Чужой контейнер на той же сети (не с именем проекта) — не трогается.
    { id: 'bbb000000003', name: 'someone-else', network: net.id },
  ];
  let networks = [net];
  const calls: string[][] = [];
  const ok = (stdout = '') => Promise.resolve({ code: 0, stdout, stderr: '' });
  const docker: DockerRun = (args) => {
    calls.push(args);
    const filter = args[args.indexOf('--filter') + 1] ?? '';
    if (args[0] === 'ps' && filter.startsWith('network=')) {
      const id = filter.slice('network='.length);
      return ok(
        containers
          .filter((c) => c.network === id)
          .map((c) => `${c.id}\t${c.name}\n`)
          .join(''),
      );
    }
    // Контейнеров с меткой проекта нет: compose их уже снял.
    if (args[0] === 'ps') return ok();
    if (args[0] === 'rm') {
      for (const x of args.slice(1)) {
        const i = containers.findIndex((c) => c.id === x);
        if (i >= 0) containers.splice(i, 1);
      }
      return ok();
    }
    if (args[0] === 'network' && args[1] === 'ls')
      return ok(networks.map((n) => n.id + '\n').join(''));
    if (args[0] === 'network' && args[1] === 'rm') {
      if (containers.some((c) => c.network === net.id))
        return Promise.resolve({
          code: 1,
          stdout: '',
          stderr: `Error response from daemon: error while removing network: network ${net.name} has active endpoints`,
        });
      networks = [];
      return ok();
    }
    return ok();
  };
  const down = await composeDown({ env: { COMPOSE_PROJECT_NAME: project }, cwd: '/', docker });
  // Сеть держит чужой контейнер: он не убран, отказ назван.
  assert.equal(down.ok, false);
  assert.match(down.error ?? '', /active endpoints/);
  assert.deepEqual(
    containers.map((c) => c.name),
    ['someone-else'],
    'убраны только контейнеры проекта по имени',
  );
  assert.ok(
    calls.some((c) => c[0] === 'rm' && c.includes('bbb000000001') && c.includes('bbb000000002')),
  );
  assert.ok(!calls.some((c) => c[0] === 'rm' && c.includes('bbb000000003')));
  // Без чужого — сеть убрана, уборка удалась.
  containers.splice(0, containers.length, {
    id: 'bbb000000004',
    name: `${project}-acceptance-site-1`,
    network: net.id,
  });
  const again = await composeDown({ env: { COMPOSE_PROJECT_NAME: project }, cwd: '/', docker });
  assert.equal(again.ok, true, again.error);
  assert.deepEqual(again.leftovers, { containers: 1, networks: 1 });
  assert.deepEqual(networks, []);
});

test('P14a-7: env-down с остатками — data.ok false и код 0; шаг teardown проходит, остатки — заметка очистки в замерах, не отказ', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'compose-down-')));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
case "$*" in
  *" down "*) echo "network hx-app-x_default has active endpoints" >&2; exit 1 ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, 'env-down'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, COMPOSE_PROJECT_NAME: 'hx-app-x' },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const envelope = JSON.parse(r.stdout) as { ok: boolean; data: { ok: boolean } };
  assert.deepEqual([envelope.ok, envelope.data.ok], [true, false]);
  assert.match(r.stderr, /env-down: стек hx-app-x не убран/);

  const { envDownRefusal, executionEnvironment, withEnvironment } =
    await import('../src/environment/lifecycle.ts');
  assert.match(envDownRefusal(r.stdout) ?? '', /стек hx-app-x не убран \(data\.ok: false\)/);
  // Решает последний конверт env-down шага.
  const ok = JSON.stringify({ command: 'env-down', ok: true, data: { ok: true } });
  assert.equal(envDownRefusal(r.stdout.trim() + '\n' + ok), undefined);
  assert.match(envDownRefusal(ok + '\n' + r.stdout) ?? '', /не убран/);
  assert.equal(envDownRefusal('{"command":"env-up","ok":true,"data":{"ok":false}}'), undefined);
  writeFileSync(join(dir, 'out.json'), r.stdout);
  // Фаза с проверенным действием: teardown оставил остатки — фаза не падает,
  // в замерах — стадия cleanup-leftovers с исходом failed, в receipt — заметка.
  const execution = executionEnvironment([], {}, { PATH: process.env.PATH ?? '' });
  const stages: [string, 'passed' | 'failed'][] = [];
  const env = join(dir, 'env');
  const value = await withEnvironment(
    {
      setup: [],
      ready: [],
      teardown: [
        {
          id: 'services-down',
          command: ['sh', '-c', `cat ${join(dir, 'out.json')}`],
          timeoutMs: 30_000,
        },
      ],
    } as never,
    dir,
    env,
    execution,
    new AbortController().signal,
    () => Promise.resolve('gates passed'),
    async (stage, run) => {
      try {
        const v = await run();
        stages.push([stage, 'passed']);
        return v;
      } catch (error) {
        stages.push([stage, 'failed']);
        throw error;
      }
    },
  );
  assert.equal(value, 'gates passed');
  assert.deepEqual(stages, [
    ['setup', 'passed'],
    ['ready', 'passed'],
    ['cleanup', 'passed'],
    ['cleanup-leftovers', 'failed'],
  ]);
  const receipt = JSON.parse(readFileSync(join(env, 'environment.json'), 'utf8')) as {
    cleanupWarnings?: string[];
    status?: string;
  };
  assert.equal(receipt.status, 'cleaned');
  assert.match(
    receipt.cleanupWarnings?.[0] ?? '',
    /teardown\/services-down: env-down: стек hx-app-x не убран/,
  );
});
