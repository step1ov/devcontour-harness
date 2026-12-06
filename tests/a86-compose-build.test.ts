/**
 * 0.1.0-alpha.86: `doctor` предупреждает о lifecycle, который собирает образы
 * при каждом прогоне gates или попытки (`compose-build-per-run`): шаг
 * setup/ready `compose build` / `up --build` или файл compose шага (в том
 * числе `harness env-up --file`) с сервисами `build:` без `image:`. Стек из
 * готовых образов и шаг teardown — без предупреждения.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../src/control/doctor.ts';
import {
  buildOnlyServices,
  composeBuildWarnings,
  composeFilesOf,
} from '../src/environment/compose-check.ts';
import { policyOf } from './engine-fixture.ts';

const BUILT = `services:
  postgres:
    image: postgres:16-alpine
  api:
    build:
      context: ..
      dockerfile: apps/api/Dockerfile
  web:
    build: ../apps/web
  worker:
    image: app-worker:dev
    build:
      context: ..
`;

const PREBUILT = `services:
  postgres:
    image: postgres:16-alpine
  minio:
    image: \${MINIO_IMAGE:-local-minio:dev}
  gateway:
    image: caddy:2-alpine
`;

function project(
  compose: Record<string, string>,
  lifecycle: { setup?: string[][]; ready?: string[][]; teardown?: string[][] },
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-compose-build-')));
  const repo = join(root, 'app');
  mkdirSync(join(repo, '.harness'), { recursive: true });
  for (const [file, body] of Object.entries(compose)) writeFileSync(join(repo, file), body);
  const steps = (list: string[][] = [], kind: string) =>
    list.map((command, i) => ({ id: `${kind}-${i}`, command }));
  const policy = policyOf((p) => {
    const repos = p.repositories as Record<string, unknown>[];
    repos[0]!.path = 'app';
    repos[0]!.lifecycle = {
      setup: steps(lifecycle.setup, 'setup'),
      ready: steps(lifecycle.ready, 'ready'),
      teardown: steps(lifecycle.teardown ?? [['harness', 'env-down']], 'teardown'),
    };
  });
  return { root, repo, policy };
}

const file = '.harness/compose.acceptance.yml';

test('alpha.86 C3: сервисы build: без image: — собираются на каждый прогон; с image: или из готового образа — нет', () => {
  const p = project({ [file]: BUILT, 'ready.yml': PREBUILT }, {});
  assert.deepEqual(buildOnlyServices(join(p.repo, file)), ['api', 'web']);
  assert.deepEqual(buildOnlyServices(join(p.repo, 'ready.yml')), []);
  assert.deepEqual(buildOnlyServices(join(p.repo, 'missing.yml')), []);
});

test('alpha.86 C3: doctor предупреждает о шаге compose build и о файле env-up со сборкой; готовые образы и teardown — без предупреждения', async () => {
  // Шаг сборки в setup и подъём через harness env-up --file: оба названы.
  const built = project(
    { [file]: BUILT },
    {
      setup: [['docker', 'compose', '-f', file, 'build', '--quiet']],
      ready: [['/opt/tools/.bin/harness', 'env-up', '--file', file, '--wait', '180']],
    },
  );
  assert.deepEqual(composeFilesOf(built.policy, built.root), [join(built.repo, file)]);
  const warnings = composeBuildWarnings(built.policy, built.root);
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings[0]!, /^compose-build-per-run шаг setup-0: docker compose .* build --quiet/);
  assert.match(
    warnings[1]!,
    /^compose-build-per-run app\/\.harness\/compose\.acceptance\.yml: сервисы api, web /,
  );
  for (const w of warnings) assert.match(w, /готовых образов/);
  const report = await doctor(
    built.policy,
    {},
    undefined,
    undefined,
    { baseDir: built.root },
    { resourceDatabase: false },
  );
  assert.deepEqual(
    (report.warnings ?? []).filter((w) => w.startsWith('compose-build-per-run')),
    warnings,
  );
  assert.ok(
    !report.problems.some((x) => x.startsWith('compose-build-per-run')),
    'предупреждение, не проблема',
  );

  // up --build — тоже сборка на каждый прогон.
  const upBuild = project(
    { [file]: PREBUILT },
    { setup: [['docker', 'compose', '-f', file, 'up', '-d', '--build']] },
  );
  assert.equal(composeBuildWarnings(upBuild.policy, upBuild.root).length, 1);

  // Только готовые образы (env-up) — без предупреждения; сборка в teardown не считается.
  const prebuilt = project(
    { [file]: PREBUILT },
    {
      setup: [['harness', 'env-up', '--file', file, '--wait', '120']],
      teardown: [['docker', 'compose', '-f', 'other.yml', 'build']],
    },
  );
  assert.deepEqual(composeBuildWarnings(prebuilt.policy, prebuilt.root), []);
  const quiet = await doctor(
    prebuilt.policy,
    {},
    undefined,
    undefined,
    { baseDir: prebuilt.root },
    { resourceDatabase: false },
  );
  assert.ok(!(quiet.warnings ?? []).some((w) => w.startsWith('compose-build-per-run')));
});

test('ревью a86 N6: сборка — по подкоманде compose, не по подстроке; env-up — любым путём к harness; общий lifecycle политики — в checkout репозитория', () => {
  // `--profile build up` — подъём, не сборка; `up --build` и `build` после глобальных флагов — сборка.
  const profile = project(
    { [file]: PREBUILT },
    { setup: [['docker', 'compose', '--profile', 'build', '-f', file, 'up', '-d']] },
  );
  assert.deepEqual(composeBuildWarnings(profile.policy, profile.root), []);
  const flagged = project(
    { [file]: PREBUILT },
    { setup: [['docker', 'compose', '-p', 'x', '--env-file', '.env', 'build']] },
  );
  assert.equal(composeBuildWarnings(flagged.policy, flagged.root).length, 1);
  // env-up через npx, через node и путь к пакету — файл compose шага найден.
  for (const command of [
    ['npx', 'harness', 'env-up', '--file', file],
    ['npx', 'devcontour-harness@0.1.0-alpha.86', 'env-up', '--file', file],
    ['node', '/opt/node_modules/devcontour-harness/dist/cli.js', 'env-up', '--file', file],
  ]) {
    const p = project({ [file]: BUILT }, { ready: [command] });
    assert.deepEqual(composeFilesOf(p.policy, p.root), [join(p.repo, file)], command.join(' '));
    assert.equal(composeBuildWarnings(p.policy, p.root).length, 1, command.join(' '));
  }
  // Общий lifecycle политики: шаги идут в checkout репозитория, файл — там же.
  const shared = project({ [file]: BUILT }, {});
  const policy = {
    ...shared.policy,
    lifecycle: {
      setup: [{ id: 'up', command: ['harness', 'env-up', '--file', file], timeoutMs: 60_000 }],
      ready: [],
      teardown: [],
    },
    repositories: shared.policy.repositories.map((r) => ({ ...r, lifecycle: undefined })),
  } as typeof shared.policy;
  const warnings = composeBuildWarnings(policy, shared.root);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0]!, /^compose-build-per-run app\/\.harness\/compose\.acceptance\.yml/);
});
