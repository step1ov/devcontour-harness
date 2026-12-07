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
  localOnlyImageCheck,
  resolveImageRef,
} from '../src/environment/compose-images.ts';
import type { DockerRun } from '../src/environment/compose-env.ts';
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

function project(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-image-')));
  const repo = join(root, 'app');
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), body);
  }
  const policy = policyOf((p) => {
    const repos = p.repositories as Record<string, unknown>[];
    repos[0]!.path = 'app';
    repos[0]!.lifecycle = {
      setup: [{ id: 'up', command: ['docker', 'compose', '-f', file, 'up', '-d', '--wait'] }],
      ready: [],
      teardown: [{ id: 'down', command: ['docker', 'compose', '-f', file, 'down', '-v'] }],
    };
  });
  return { root, repo, policy };
}

/** Подменённый docker: RepoDigests по образу; нет записи — «No such image». */
function fakeDocker(digests: Record<string, string[] | null>) {
  const calls: string[][] = [];
  const docker: DockerRun = (args) => {
    calls.push(args);
    const image = args.at(-1)!;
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

test('alpha.87 B2: образ по умолчанию переменной разрешается; другая переменная — нет', () => {
  assert.equal(resolveImageRef('${STORAGE_IMAGE:-local-storage:dev}'), 'local-storage:dev');
  assert.equal(resolveImageRef('${X-registry.example/app:1}'), 'registry.example/app:1');
  assert.equal(resolveImageRef('${SOME_IMAGE}'), undefined);
  assert.equal(resolveImageRef('postgres:16'), 'postgres:16');
});

test('alpha.87 B2: образ без digest, без сборки этим файлом и без RepoDigests — предупреждение с рецептом из compose проекта; остальные — нет; docker только image inspect', async () => {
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
      `(cd ${p.repo} && docker compose -f infra/dev/docker-compose.yml build storage)`,
    ),
    warnings[0],
  );
  assert.ok(!report.problems.some((x) => x.startsWith(ACCEPTANCE_IMAGE_LOCAL_ONLY)), 'не проблема');
  // Только чтение: закреплённый, собранный этим файлом и неразрешённый образы не спрашиваются.
  assert.deepEqual(
    calls,
    ['postgres:16-alpine', 'local-storage:dev', 'absent:1'].map((image) => [
      'image',
      'inspect',
      '--format',
      '{{json .RepoDigests}}',
      image,
    ]),
  );
});

test('alpha.87 B2: рецепта нет — предупреждение советует записать его или закрепить по digest; RepoDigests null — тоже местный образ', async () => {
  const p = project({ [file]: ACCEPTANCE });
  const { docker } = fakeDocker({ 'postgres:16-alpine': null, 'local-storage:dev': [] });
  const { warnings, notes } = await localOnlyImageCheck(p.policy, p.root, docker);
  assert.deepEqual(notes, []);
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings[0]!, /postgres:16-alpine/);
  assert.match(warnings[1]!, /local-storage:dev/);
  assert.match(warnings[1]!, /Рецепт сборки в файлах compose проекта не найден/);
  assert.match(warnings[1]!, /docker build -t local-storage:dev/);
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
    /docker недоступен \(Cannot connect to the Docker daemon.*\) — проверка образов стека приёмки пропущена/,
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
