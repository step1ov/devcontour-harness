/**
 * 0.1.0-alpha.87 B2: `doctor` предупреждает `acceptance-image-local-only`,
 * когда сервис стека приёмки берёт образ, который не закреплён по digest, не
 * собирается этим файлом compose и локально не имеет RepoDigests; называет
 * рецепт пересборки из файла compose проекта. Docker — подменённый
 * (`DockerRun`): только `docker image inspect`; docker недоступен — заметка.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { doctor } from '../src/control/doctor.ts';
import {
  ACCEPTANCE_IMAGE_LOCAL_ONLY,
  dockerBuildTags,
  localOnlyImageCheck,
  normalizeImageRef,
  ownDigests,
  resolveImageRef,
} from '../src/environment/compose-images.ts';
import { dockerRun, type DockerRun } from '../src/environment/compose-env.ts';
import { policyOf } from './engine-fixture.ts';

const DIGEST = 'sha256:' + 'c'.repeat(64);

const ACCEPTANCE = `services:
  postgres:
    image: postgres:16-alpine
  storage:
    image: \${STORAGE_IMAGE:-local-storage:dev}
    pull_policy: never
  pinned:
    image: cache@${DIGEST}
  tool:
    image: local-tool:dev
    build:
      context: ..
  tool-user:
    image: local-tool:dev
  absent:
    image: absent:1
  unresolved:
    image: \${SOME_IMAGE}
`;

const PROJECT_COMPOSE = `services:
  storage:
    image: local-storage:dev
    build:
      context: ../..
      dockerfile: infra/storage/Dockerfile
`;

const file = '.harness/compose.acceptance.yml';

function project(
  files: Record<string, string>,
  options: {
    repoName?: string;
    setup?: string[][];
    values?: Record<string, string>;
    inherit?: string[];
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-image-')));
  const repoName = options.repoName ?? 'app';
  const repo = join(root, repoName);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), body);
  }
  const policy = policyOf((p) => {
    const repos = p.repositories as Record<string, unknown>[];
    repos[0]!.path = repoName;
    if (options.values || options.inherit)
      repos[0]!.environment = {
        ...(options.values ? { values: options.values } : {}),
        ...(options.inherit ? { inherit: options.inherit } : {}),
      };
    repos[0]!.lifecycle = {
      setup: (options.setup ?? [['docker', 'compose', '-f', file, 'up', '-d', '--wait']]).map(
        (command, i) => ({ id: `s${i}`, command }),
      ),
      ready: [],
      teardown: [{ id: 'down', command: ['docker', 'compose', '-f', file, 'down', '-v'] }],
    };
  });
  return { root, repo, policy };
}

/**
 * Подменённый docker: `image inspect` — RepoDigests по образу (нет записи —
 * «No such image»); `image ls` — строки JSON по образу (нет записи — пусто);
 * `info` — `DriverStatus` (по умолчанию overlay2, не containerd).
 */
function fakeDocker(
  digests: Record<string, string[] | null>,
  listed: Record<string, Record<string, string>[]> = {},
  driverStatus: string[][] = [['Backing Filesystem', 'extfs']],
) {
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    if (args[0] === 'info')
      return Promise.resolve({ code: 0, stdout: JSON.stringify(driverStatus) + '\n', stderr: '' });
    const image = args.at(-1)!;
    if (args[1] === 'ls')
      return Promise.resolve({
        code: 0,
        stdout: (listed[image] ?? []).map((row) => JSON.stringify(row) + '\n').join(''),
        stderr: '',
      });
    if (!(image in digests))
      return Promise.resolve({
        code: 1,
        stdout: '',
        stderr: `Error response from daemon: No such image: ${image}`,
      });
    return Promise.resolve({ code: 0, stdout: JSON.stringify(digests[image]) + '\n', stderr: '' });
  };
  return { docker, calls };
}

const inspect = (image: string) => ['image', 'inspect', '--format', '{{json .RepoDigests}}', image];
const list = (image: string) => ['image', 'ls', '--digests', '--format', '{{json .}}', image];
const info = ['info', '--format', '{{json .DriverStatus}}'];

test('alpha.87 B2: образ по умолчанию переменной разрешается; другая переменная — нет', () => {
  assert.equal(resolveImageRef('${STORAGE_IMAGE:-local-storage:dev}'), 'local-storage:dev');
  assert.equal(resolveImageRef('${X-registry.example/app:1}'), 'registry.example/app:1');
  assert.equal(resolveImageRef('${SOME_IMAGE}'), undefined);
  assert.equal(resolveImageRef('postgres:16'), 'postgres:16');
});

test('alpha.87 B2: образ без digest, без сборки этим файлом и без RepoDigests — предупреждение с рецептом из compose проекта; остальные — нет; docker только читает', async () => {
  const p = project({ [file]: ACCEPTANCE, 'infra/dev/docker-compose.yml': PROJECT_COMPOSE });
  const { docker, calls } = fakeDocker({
    'postgres:16-alpine': ['postgres@' + DIGEST],
    'local-storage:dev': [],
  });
  const report = await doctor(
    p.policy,
    {},
    undefined,
    undefined,
    { baseDir: p.root },
    { resourceDatabase: false, docker },
  );
  const warnings = (report.warnings ?? []).filter((w) => w.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY));
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(
    warnings[0]!,
    /^acceptance-image-local-only app\/\.harness\/compose\.acceptance\.yml \(storage\): образ local-storage:dev есть только на этой машине/,
  );
  assert.ok(
    warnings[0]!.includes(
      `(cd '${p.repo}' && docker compose -f 'infra/dev/docker-compose.yml' build 'storage')`,
    ),
    warnings[0],
  );
  assert.ok(!report.problems.some((x) => x.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY)), 'не проблема');
  // Образа нет ни в inspect, ни в image ls — заметка, не молчание.
  assert.ok(
    (report.notes ?? []).includes(
      'acceptance-image-local-only: образ absent:1 не найден локально (docker image inspect и docker image ls) — compose скачает его при подъёме стека или откажет',
    ),
    (report.notes ?? []).join('\n'),
  );
  // Только чтение: закреплённый, собранный этим файлом и неразрешённый образы не спрашиваются.
  // Образ сочтён скачанным (postgres) — один вопрос о хранилище образов.
  assert.deepEqual(calls, [
    inspect('postgres:16-alpine'),
    inspect('local-storage:dev'),
    inspect('absent:1'),
    list('absent:1'),
    info,
  ]);
});

test('alpha.87 B2: рецепта нет — предупреждение советует записать его или закрепить по digest; RepoDigests null — тоже местный образ', async () => {
  const p = project({ [file]: ACCEPTANCE });
  const { docker } = fakeDocker({ 'postgres:16-alpine': null, 'local-storage:dev': [] });
  const { warnings, notes } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.deepEqual(notes, [
    'acceptance-image-local-only: образ absent:1 не найден локально (docker image inspect и docker image ls) — compose скачает его при подъёме стека или откажет',
  ]);
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings[0]!, /postgres:16-alpine/);
  assert.match(warnings[1]!, /local-storage:dev/);
  assert.match(warnings[1]!, /Рецепт сборки в файлах compose проекта не найден/);
  assert.match(warnings[1]!, /docker build -t local-storage:dev/);
  assert.match(warnings[1]!, /x-harness-recipe/);
  assert.match(warnings[1]!, /@sha256:/);
});

test('alpha.87 B2: docker недоступен — проверка пропущена с заметкой; без docker в doctor и без кандидатов docker не вызывается', async () => {
  const p = project({ [file]: ACCEPTANCE });
  const calls: string[][] = [];
  const down: DockerRun = (args) => {
    calls.push(args);
    return Promise.resolve({
      code: 1,
      stdout: '',
      stderr:
        'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
    });
  };
  const report = await doctor(
    p.policy,
    {},
    undefined,
    undefined,
    { baseDir: p.root },
    { resourceDatabase: false, docker: down },
  );
  assert.ok(!(report.warnings ?? []).some((w) => w.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY)));
  const note = (report.notes ?? []).find((n) => n.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY));
  assert.match(
    note ?? '',
    /docker недоступен \(Cannot connect to the Docker daemon.*\) — проверка образов стека lifecycle пропущена/,
  );
  assert.equal(calls.length, 1, 'после первого отказа docker больше не спрашивается');

  // Не запущенный docker (нет команды) — тот же пропуск.
  const missing: DockerRun = () =>
    Promise.resolve({ code: 1, stdout: '', stderr: 'spawn docker ENOENT' });
  const skipped = await localOnlyImageCheck(p.policy, p.root, missing);
  assert.deepEqual(skipped.warnings, []);
  assert.match(skipped.notes[0]!, /docker недоступен \(spawn docker ENOENT\)/);

  // Без docker в параметрах doctor проверка не идёт.
  calls.length = 0;
  const quiet = await doctor(
    p.policy,
    {},
    undefined,
    undefined,
    { baseDir: p.root },
    { resourceDatabase: false },
  );
  assert.ok(!(quiet.notes ?? []).some((n) => n.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY)));
  assert.equal(calls.length, 0);

  // Только закреплённые и собранные этим файлом образы — docker не вызывается.
  const clean = project({
    [file]: `services:\n  cache:\n    image: cache@${DIGEST}\n  tool:\n    image: local-tool:dev\n    build: .\n`,
  });
  const none = await localOnlyImageCheck(clean.policy, clean.root, down);
  assert.deepEqual(none, { warnings: [], notes: [] });
  assert.equal(calls.length, 0);
});

test('alpha.87 B2: переменная образа — из первого источника, где она задана, затем значение по умолчанию; вложенная подстановка не разбирается', () => {
  const ref = '${STORAGE_IMAGE:-local-storage:dev}';
  assert.equal(
    resolveImageRef(ref, [{ STORAGE_IMAGE: 'registry.example/storage:1' }]),
    'registry.example/storage:1',
  );
  assert.equal(
    resolveImageRef(ref, [{}, { STORAGE_IMAGE: 'second:1' }, { STORAGE_IMAGE: 'third:1' }]),
    'second:1',
  );
  assert.equal(resolveImageRef(ref, [{}, {}, { STORAGE_IMAGE: 'third:1' }]), 'third:1');
  // `:-` — значение по умолчанию и для пустой переменной; `-` — только для незаданной.
  assert.equal(resolveImageRef(ref, [{ STORAGE_IMAGE: '' }]), 'local-storage:dev');
  assert.equal(resolveImageRef('${X-def:1}', [{ X: '' }]), undefined);
  assert.equal(resolveImageRef('${TOOL_IMAGE}', [{}, { TOOL_IMAGE: 'tool:dev' }]), 'tool:dev');
  assert.equal(resolveImageRef('$TOOL_IMAGE', [{ TOOL_IMAGE: 'tool:dev' }]), 'tool:dev');
  assert.equal(resolveImageRef('${TOOL_IMAGE:?нужен}', []), undefined);
  assert.equal(resolveImageRef('registry/${NAME}:1', [{ NAME: 'app' }]), 'registry/app:1');
  // `${A:-${B:-x}}` и `${A:-$B}`: не проверяется (а не `value}` или `$B`).
  assert.equal(resolveImageRef('${A:-${B:-x}}', [{ A: 'set:1' }]), undefined);
  assert.equal(resolveImageRef('${A:-${B:-x}}', []), undefined);
  assert.equal(resolveImageRef('${A:-$B}', [{ B: 'b:1' }]), undefined);
});

test('alpha.87 B2: doctor разрешает образ, как шаг lifecycle: окружение шага политики (values, inherit), затем .env каталога первого файла -f, затем значение по умолчанию', async () => {
  const compose = `services:
  storage:
    image: \${STORAGE_IMAGE:-local-storage:dev}
  tool:
    image: \${TOOL_IMAGE}
  queue:
    image: \${QUEUE_IMAGE}
  inherited:
    image: \${INHERITED_IMAGE}
  shell:
    image: \${SHELL_IMAGE}
  root:
    image: \${ROOT_IMAGE}
`;
  const p = project(
    {
      [file]: compose,
      // `.env` каталога проекта compose: каталог первого файла -f.
      '.harness/.env':
        'TOOL_IMAGE="tool:dev" # local\nQUEUE_IMAGE=from-dotenv:1\nSTORAGE_IMAGE=local-storage:dev\nINHERITED_IMAGE=dotenv-inherited:1\n',
      // `.env` корня репозитория compose этого стека не читает.
      '.env': 'ROOT_IMAGE=root:1\n',
    },
    {
      values: { QUEUE_IMAGE: 'from-policy:1', STORAGE_IMAGE: 'registry.example/storage:1' },
      inherit: ['INHERITED_IMAGE'],
    },
  );
  const { docker, calls } = fakeDocker({
    'registry.example/storage:1': ['registry.example/storage@' + DIGEST],
    'tool:dev': [],
    'from-policy:1': ['from-policy@' + DIGEST],
    'inherited:1': ['inherited@' + DIGEST],
  });
  const { warnings } = await localOnlyImageCheck(p.policy, p.root, docker, {
    INHERITED_IMAGE: 'inherited:1',
    // Не в inherit: шаг lifecycle её не получает.
    SHELL_IMAGE: 'shell:1',
    ROOT_IMAGE: 'shell-root:1',
  });
  assert.deepEqual(calls, [
    inspect('registry.example/storage:1'),
    inspect('tool:dev'),
    inspect('from-policy:1'),
    inspect('inherited:1'),
    info,
  ]);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0]!, /\(tool\): образ tool:dev есть только на этой машине/);
});

test('alpha.87 B2: тег собирает стек шага (-f a -f b: build: только в override), другой шаг lifecycle или docker build -t — предупреждения нет', async () => {
  const base = `services:
  app:
    image: app:dev
  tool:
    image: tool:dev
  plain:
    image: plain
  script:
    image: script:dev
  inline:
    image: docker.io/library/inline:1
`;
  const override = `services:
  app:
    build: .
`;
  const builder = `services:
  tool:
    image: tool:dev
    build:
      context: .
`;
  const p = project(
    {
      'compose.yml': base,
      // Override только с build: — image: app:dev задан в compose.yml.
      'compose.override.yml': override,
      'build.yml': builder,
    },
    {
      setup: [
        ['docker', 'compose', '-f', 'build.yml', 'build'],
        ['docker', 'build', '-t', 'plain:latest', '.'],
        ['sh', '-c', 'make deps && docker buildx build --tag=script:dev -f Dockerfile .'],
        // Тег после перевода строки — уже другая команда (`docker run -t`), не сборка.
        ['sh', '-c', 'docker build .\ndocker run -t ubuntu bash'],
        ['docker', 'image', 'build', '-tinline:1', '.'],
        ['docker', 'compose', '-f', 'compose.yml', '-f', 'compose.override.yml', 'up', '-d'],
      ],
    },
  );
  const { docker, calls } = fakeDocker({});
  const result = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.deepEqual(result, { warnings: [], notes: [] });
  assert.deepEqual(calls, [], 'docker не нужен: все теги собирает политика');
  assert.deepEqual(dockerBuildTags(['sh', '-c', 'docker build .\ndocker run -t ubuntu bash']), []);

  // Тот же файл без override в шаге — app:dev ничто не собирает: предупреждение.
  const alone = project(
    { 'compose.yml': 'services:\n  app:\n    image: app:dev\n', 'compose.override.yml': override },
    { setup: [['docker', 'compose', '-f', 'compose.yml', 'up', '-d']] },
  );
  const local = fakeDocker({ 'app:dev': [] });
  const warned = await localOnlyImageCheck(alone.policy, alone.root, local.docker, {});
  assert.equal(warned.warnings.length, 1, warned.warnings.join('\n'));
  assert.match(
    warned.warnings[0]!,
    /compose\.yml \(app\): образ app:dev есть только на этой машине/,
  );
});

test('alpha.87 B2: сервис с x-harness-recipe — рецепт записан, предупреждения нет', async () => {
  const p = project({
    [file]: `services:
  storage:
    image: local-storage:dev
    pull_policy: never
    x-harness-recipe: "docker build -t local-storage:dev infra/storage"
  other:
    image: other:dev
`,
  });
  const { docker, calls } = fakeDocker({ 'other:dev': [] });
  const { warnings } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.deepEqual(calls, [inspect('other:dev')]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /\(other\): образ other:dev/);
  assert.match(warnings[0]!, /x-harness-recipe: "docker build -t other:dev …"/);
});

test('alpha.87 B2: app и app:latest, docker.io/library/app — один образ', () => {
  assert.equal(normalizeImageRef('app'), 'app:latest');
  assert.equal(normalizeImageRef('docker.io/library/app:latest'), 'app:latest');
  assert.equal(normalizeImageRef('index.docker.io/user/app'), 'user/app:latest');
  assert.equal(normalizeImageRef('localhost:5000/app'), 'localhost:5000/app:latest');
  assert.equal(normalizeImageRef('localhost:5000/app:2'), 'localhost:5000/app:2');
  assert.deepEqual(dockerBuildTags(['docker', 'build', '-t', '$TAG', '.']), []);
});

test('alpha.87 B2: сборщик с image: app и потребитель с image: app:latest — предупреждения нет', async () => {
  const p = project({
    [file]: `services:
  builder:
    image: app
    build: .
  user:
    image: docker.io/library/app:latest
`,
  });
  const { docker, calls } = fakeDocker({});
  assert.deepEqual(await localOnlyImageCheck(p.policy, p.root, docker, {}), {
    warnings: [],
    notes: [],
  });
  assert.deepEqual(calls, []);
});

test('alpha.87 B2: RepoDigest засчитывается только своего репозитория (перетегированный образ — местный)', async () => {
  assert.deepEqual(ownDigests('mydb:local', ['postgres@' + DIGEST]), []);
  assert.deepEqual(ownDigests('postgres:16', ['docker.io/library/postgres@' + DIGEST]), [
    'docker.io/library/postgres@' + DIGEST,
  ]);
  assert.deepEqual(ownDigests('local-storage:dev', ['local-storage@' + DIGEST]), [
    'local-storage@' + DIGEST,
  ]);
  const p = project({
    [file]: `services:
  db:
    image: mydb:local
  pg:
    image: postgres:16
`,
  });
  const { docker } = fakeDocker({
    'mydb:local': ['postgres@' + DIGEST],
    'postgres:16': ['docker.io/library/postgres@' + DIGEST],
  });
  const { warnings } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0]!, /\(db\): образ mydb:local есть только на этой машине/);
});

test('alpha.87 B2: inspect «No such image», а image ls показывает тег — решает его Digest; без Digest — предупреждение с ID', async () => {
  const p = project({
    [file]: `services:
  local:
    image: local-storage:dev
  pulled:
    image: cache:7
  gone:
    image: gone:1
`,
  });
  const { docker, calls } = fakeDocker(
    {},
    {
      'local-storage:dev': [
        { Repository: 'local-storage', Tag: 'other', Digest: 'sha256:' + 'a'.repeat(64), ID: 'x' },
        { Repository: 'local-storage', Tag: 'dev', Digest: '<none>', ID: '0123456789ab' },
      ],
      'cache:7': [{ Repository: 'cache', Tag: '7', Digest: DIGEST, ID: 'fedcba987654' }],
    },
  );
  const { warnings, notes } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.deepEqual(calls, [
    inspect('local-storage:dev'),
    list('local-storage:dev'),
    inspect('cache:7'),
    list('cache:7'),
    inspect('gone:1'),
    list('gone:1'),
    info,
  ]);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(
    warnings[0]!,
    /\(local\): образ local-storage:dev \(0123456789ab\) есть только на этой машине/,
  );
  assert.deepEqual(notes, [
    'acceptance-image-local-only: образ gone:1 не найден локально (docker image inspect и docker image ls) — compose скачает его при подъёме стека или откажет',
  ]);
});

test('alpha.87 B2: отказ inspect одного образа — заметка о нём, остальные проверяются; таймаут назван таймаутом и останавливает проверку', async () => {
  const p = project({
    [file]: `services:
  odd:
    image: odd:1
  local:
    image: local:1
  later:
    image: later:1
`,
  });
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const image = args.at(-1)!;
    if (image === 'odd:1')
      return Promise.resolve({ code: 1, stdout: '', stderr: 'invalid reference format' });
    if (image === 'local:1') return Promise.resolve({ code: 0, stdout: '[]', stderr: '' });
    return Promise.resolve({ code: 1, stdout: '', stderr: '', timedOut: true });
  };
  const { warnings, notes } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  assert.equal(calls.length, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /\(local\): образ local:1/);
  assert.deepEqual(notes, [
    'acceptance-image-local-only: образ odd:1 не проверен (invalid reference format)',
    'acceptance-image-local-only: docker недоступен (таймаут 15 с) — проверка образов стека lifecycle пропущена',
  ]);
});

test('alpha.87 B2: путь рецепта в кавычках (пробел и апостроф)', async () => {
  const p = project(
    {
      [file]: 'services:\n  storage:\n    image: local-storage:dev\n',
      'infra/compose.yml': PROJECT_COMPOSE,
    },
    { repoName: "my app's" },
  );
  const { docker } = fakeDocker({ 'local-storage:dev': [] });
  const { warnings } = await localOnlyImageCheck(p.policy, p.root, docker, {});
  const quoted = p.repo.replace(/'/g, `'\\''`);
  assert.ok(
    warnings[0]!.includes(
      `(cd '${quoted}' && docker compose -f 'infra/compose.yml' build 'storage')`,
    ),
    warnings[0],
  );
});

test('alpha.87 B2: dockerRun снятый по сроку отмечает timedOut', async () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-docker-')));
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
  const r = await dockerRun(['image', 'inspect', 'x'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    cwd: bin,
    timeoutMs: 200,
  });
  assert.equal(r.timedOut, true);
  assert.notEqual(r.code, 0);
});

test('alpha.87 B2: docker без команды (ENOENT, stderr пуст) — одна заметка «docker недоступен»', async () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-nodocker-')));
  const r = await dockerRun(['info'], { env: { PATH: bin }, cwd: bin, timeoutMs: 5_000 });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /ENOENT/);
  const p = project({ [file]: 'services:\n  a:\n    image: a:1\n  b:\n    image: b:1\n' });
  const { warnings, notes } = await localOnlyImageCheck(p.policy, p.root, dockerRun, { PATH: bin });
  assert.deepEqual(warnings, []);
  assert.equal(notes.length, 1, notes.join('\n'));
  assert.match(
    notes[0]!,
    /docker недоступен \(.*ENOENT.*\) — проверка образов стека lifecycle пропущена/,
  );
});

test('alpha.87 B2: хранилище образов containerd — заметка, что проверка могла пропустить локальную сборку; без образов, сочтённых скачанными, docker info не спрашивается', async () => {
  const p = project({
    [file]: 'services:\n  storage:\n    image: local-storage:dev\n  other:\n    image: other:dev\n',
  });
  // С containerd локальная сборка получает RepoDigest своего репозитория.
  const containerd = fakeDocker(
    { 'local-storage:dev': ['local-storage@' + DIGEST], 'other:dev': [] },
    {},
    [['driver-type', 'io.containerd.snapshotter.v1']],
  );
  const found = await localOnlyImageCheck(p.policy, p.root, containerd.docker, {});
  assert.deepEqual(containerd.calls, [inspect('local-storage:dev'), inspect('other:dev'), info]);
  assert.equal(found.warnings.length, 1);
  assert.match(found.warnings[0]!, /\(other\): образ other:dev/);
  assert.equal(found.notes.length, 1, found.notes.join('\n'));
  assert.match(
    found.notes[0]!,
    /^acceptance-image-local-only: docker хранит образы в containerd .* проверка могла её пропустить \(сочтено скачанными из реестра: 1\)/,
  );
  // overlay2 — заметки нет.
  const overlay = fakeDocker({ 'local-storage:dev': ['local-storage@' + DIGEST], 'other:dev': [] });
  const plain = await localOnlyImageCheck(p.policy, p.root, overlay.docker, {});
  assert.deepEqual(plain.notes, []);
  // Ответ docker info с ошибкой — заметки нет, проверка не ломается.
  const failing: DockerRun = (args) =>
    args[0] === 'info'
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'permission denied' })
      : containerd.docker(args, { env: {}, cwd: p.root, timeoutMs: 1 });
  assert.deepEqual((await localOnlyImageCheck(p.policy, p.root, failing, {})).notes, []);
  // Все образы местные — docker info не нужен.
  const local = fakeDocker({ 'local-storage:dev': [], 'other:dev': [] }, {}, [
    ['driver-type', 'io.containerd.snapshotter.v1'],
  ]);
  const none = await localOnlyImageCheck(p.policy, p.root, local.docker, {});
  assert.equal(none.warnings.length, 2);
  assert.deepEqual(none.notes, []);
  assert.ok(!local.calls.some((c) => c[0] === 'info'));
});
