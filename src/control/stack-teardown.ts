// Уборка стеков docker выпуска (0.1.0-alpha.85): при `release done` и на
// выходе драйвера harness снимает проекты compose, контейнеры, тома, сети и
// образы, которые подняли он сам или попытки этого каталога состояния:
// кандидаты исполнителя поднимали свои стеки в рабочих деревьях попыток, и
// после выпуска десятки контейнеров и образов `hx-*` оставались на машине.
//
// Чьё — строго (ничего чужого не трогать):
// - проект compose, ВСЕ контейнеры которого запущены из каталога
//   (`com.docker.compose.project.working_dir`) внутри корней этого состояния:
//   каталог состояния, кэш рабочих деревьев этого состояния
//   (`<кэш>/devcontour-harness/<хэш состояния>`) и рабочие деревья его
//   попыток;
// - проект с именем, которое harness выводит из попытки этого состояния
//   (`composeProjectName(попытка, репозиторий)`, `hx-<…>-<хэш>`): и когда от
//   него остались только сети, тома или образы;
// - проект, у которого из корней этого состояния — только часть
//   контейнеров (общее имя вроде `worktree`), — снимаются только эти
//   контейнеры, без его сетей, томов и образов;
// - проект из корней этого состояния, чьё имя не уникально для harness (не
//   `hx-*` и не имя попытки или цикла agent этого состояния: например
//   `worktree` или имя, заданное файлом compose), — тоже только его
//   контейнеры: тома, сети и образы с той же меткой могут быть чужими.
// Идущие попытки (`keep`: их проекты и деревья), деревья циклов agent с
// идущим драйвером и каталоги репозиториев политики не трогаются. Образы — только
// с меткой проекта или, для имени harness (`hx-*`, уникально по хэшу),
// с репозиторием `<проект>-…`. Отказ docker — в `errors`, без исключения.

import { isAbsolute, join, resolve, sep } from 'node:path';
import { type ExecutionView } from '../contracts/index.ts';
import { composeProjectName } from '../environment/attempt-ports.ts';
import { checkoutCacheBase, realish, stateHash } from '../environment/checkout-root.ts';
import { dockerRun, type DockerRun } from '../environment/compose-env.ts';
import { agentProjectName, agentRoot, driveRunning, listLoops } from './agent.ts';

const PROJECT_LABEL = 'com.docker.compose.project';
const DIR_LABEL = 'com.docker.compose.project.working_dir';

/** Что убирать: корни каталогов состояния и имена проектов его попыток. */
export interface StackTeardownScope {
  /** Каталоги, запуск из которых — признак стека этого состояния. */
  roots: string[];
  /** Имена проектов compose, которые harness вывел из попыток состояния. */
  projects: string[];
  /** Проекты идущих попыток: не трогаются. */
  keepProjects?: string[];
  /** Рабочие деревья идущих попыток: стеки из них не трогаются. */
  keepDirs?: string[];
}

export interface StackTeardownProject {
  project: string;
  /** Почему проект — этого состояния: каталог запуска или имя harness; `partial` — только свои контейнеры. */
  reason: 'working-dir' | 'harness-name' | 'partial';
  containers: number;
  networks: number;
  volumes: number;
  images: number;
}

export interface StackTeardownReport {
  ok: boolean;
  removed: StackTeardownProject[];
  /** Проекты, которые не тронуты из-за идущей попытки. */
  kept: string[];
  errors: string[];
}

/** Уборка выключена (тесты: процессы тестов не трогают docker). */
export const stackTeardownDisabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.HARNESS_STACK_TEARDOWN === 'off';

const within = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

const norm = (path: string) => realish(resolve(path));

/** Пути репозиториев политики (относительные — от каталога политики). */
export const policyRepositoryPaths = (
  policy: { repositories: readonly { path: string }[] },
  baseDir: string,
): string[] =>
  policy.repositories.map((r) => (isAbsolute(r.path) ? r.path : resolve(baseDir, r.path)));

/**
 * Корни и имена проектов этого состояния по виду состояния. Не трогаются:
 * идущие попытки, деревья циклов agent с идущим драйвером (кроме `loop` —
 * цикла, который убирает сам) и каталоги репозиториев (`repositories`:
 * собственный стек владельца, если каталог состояния их содержит).
 * Репозиторий — сам каталог состояния (ревью R2-N1): корень — не весь
 * каталог, а только подкаталоги harness — деревья попыток и
 * `<состояние>/agent` (и кэш деревьев вне него); стек владельца из любого
 * другого подкаталога репозитория не трогается.
 */
export function stateStackScope(
  view: Pick<ExecutionView, 'attempts'>,
  stateDir: string,
  options: { repositories?: readonly string[]; loop?: string } = {},
) {
  const attempts = view.attempts();
  const active = attempts.filter((a) => a.status === 'active');
  const loops = listLoops(stateDir).filter((l) =>
    within(norm(l.worktree), norm(agentRoot(stateDir))),
  );
  const busy = loops.filter((l) => l.id !== options.loop && driveRunning(stateDir, l.id));
  const repoIsState = (options.repositories ?? []).some((r) => norm(r) === norm(stateDir));
  return {
    roots: [
      repoIsState ? agentRoot(stateDir) : stateDir,
      join(checkoutCacheBase(), stateHash(stateDir)),
      ...attempts.flatMap((a) => (a.worktree ? [a.worktree] : [])),
    ],
    projects: [
      ...attempts.map((a) => composeProjectName(a.id, a.repositoryId)),
      ...loops.filter((l) => !busy.includes(l)).map((l) => agentProjectName(stateDir, l.id)),
    ],
    keepProjects: active.map((a) => composeProjectName(a.id, a.repositoryId)),
    keepDirs: [
      ...active.flatMap((a) => (a.worktree ? [a.worktree] : [])),
      ...busy.map((l) => l.worktree),
      ...(options.repositories ?? []),
    ],
  } satisfies StackTeardownScope;
}

/** Имя проекта уникально для harness: `hx-*` (попытки, циклы agent) или имя из области. */
const harnessUnique = (project: string, known: ReadonlySet<string>) =>
  known.has(project) || /^hx-[a-z0-9_-]+$/.test(project);

/**
 * Снять стеки docker этого состояния (см. начало файла). `docker` — запуск
 * docker (тест подменяет); `log` — строка о каждом снятом проекте.
 */
export async function teardownStacks(
  scope: StackTeardownScope,
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    docker?: DockerRun;
    log?: (line: string) => void;
  } = {},
): Promise<StackTeardownReport> {
  const docker = options.docker ?? dockerRun;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const run = (args: string[], timeoutMs = 60_000) => docker(args, { env, cwd, timeoutMs });
  const report: StackTeardownReport = { ok: true, removed: [], kept: [], errors: [] };
  const fail = (what: string, stderr: string) => {
    report.ok = false;
    report.errors.push(`${what}: ${stderr.trim().slice(-500)}`);
  };
  const roots = [...new Set(scope.roots.filter(Boolean).map(norm))];
  const keepDirs = (scope.keepDirs ?? []).map(norm);
  const known = new Set(scope.projects);
  const keep = new Set(scope.keepProjects ?? []);
  // Самый вложенный каталог решает: каталог состояния внутри репозитория —
  // свой, дерево идущего цикла внутри каталога состояния — нетронутое.
  // Каталог keep, совпавший с корнем, держит только стек, запущенный ровно
  // из него: так бывает только у дерева идущей попытки (корень и keep
  // сразу), а тогда уборка отложена целиком (`teardownStateStacks`).
  // Репозиторий, совпавший с каталогом состояния, корнем не бывает:
  // `stateStackScope` берёт тогда корнем только подкаталоги harness.
  const depth = (dir: string, list: readonly string[], exact: ReadonlySet<string> = new Set()) =>
    Math.max(
      -1,
      ...list.filter((d) => (exact.has(d) ? dir === d : within(dir, d))).map((d) => d.length),
    );
  const rootSet = new Set(roots);
  const keepDepth = (dir: string) => depth(dir, keepDirs, rootSet);
  const ours = (dir: string) => !!dir && depth(norm(dir), roots) > keepDepth(norm(dir));
  const kept = (dir: string) => {
    if (!dir) return false;
    const k = keepDepth(norm(dir));
    return k >= 0 && k >= depth(norm(dir), roots);
  };
  const lines = (out: string) =>
    out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => l.split('\t'));

  const ps = await run([
    'ps',
    '-a',
    '--filter',
    'label=' + PROJECT_LABEL,
    '--format',
    `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${DIR_LABEL}"}}`,
  ]);
  if (ps.code !== 0) {
    // Docker нет или не отвечает — убирать нечего.
    fail('docker ps', ps.stderr);
    return report;
  }
  const containers = new Map<string, { id: string; dir: string }[]>();
  for (const [id = '', project = '', dir = ''] of lines(ps.stdout)) {
    if (!/^[0-9a-f]{6,64}$/.test(id) || !project) continue;
    const list = containers.get(project) ?? [];
    list.push({ id, dir });
    containers.set(project, list);
  }
  const labelled = async (kind: 'network' | 'volume') => {
    const r = await run([
      kind,
      'ls',
      '--filter',
      'label=' + PROJECT_LABEL,
      '--format',
      `${kind === 'network' ? '{{.ID}}' : '{{.Name}}'}\t{{.Label "${PROJECT_LABEL}"}}`,
    ]);
    if (r.code !== 0) {
      fail(`docker ${kind} ls`, r.stderr);
      return new Map<string, string[]>();
    }
    const out = new Map<string, string[]>();
    for (const [id = '', project = ''] of lines(r.stdout))
      if (id && project && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(id))
        out.set(project, [...(out.get(project) ?? []), id]);
    return out;
  };
  const networks = await labelled('network');
  const volumes = await labelled('volume');
  const imageList = await run(['image', 'ls', '--format', '{{.ID}}\t{{.Repository}}']);
  const images = imageList.code === 0 ? lines(imageList.stdout) : [];
  if (imageList.code !== 0) fail('docker image ls', imageList.stderr);

  const candidates = new Set([
    ...containers.keys(),
    ...[...networks.keys(), ...volumes.keys()].filter((p) => known.has(p)),
    ...[...known].filter((p) =>
      images.some(([, repo = '']) => repo === p || repo.startsWith(p + '-')),
    ),
  ]);
  for (const project of [...candidates].sort()) {
    const list = containers.get(project) ?? [];
    const mine = list.filter((c) => ours(c.dir));
    const byName = known.has(project);
    // Все контейнеры — из корней состояния, но имя общее (не harness): тома,
    // сети и образы с этой меткой могут принадлежать чужому стеку того же имени.
    const byDir = list.length > 0 && mine.length === list.length && harnessUnique(project, known);
    if (keep.has(project) || list.some((c) => kept(c.dir))) {
      if (byName || mine.length) report.kept.push(project);
      continue;
    }
    if (!byName && !byDir && !mine.length) continue;
    const entry: StackTeardownProject = {
      project,
      reason: byName ? 'harness-name' : byDir ? 'working-dir' : 'partial',
      containers: 0,
      networks: 0,
      volumes: 0,
      images: 0,
    };
    const rmContainers = entry.reason === 'partial' ? mine : list;
    if (rmContainers.length) {
      const r = await run(['rm', '-f', '-v', ...rmContainers.map((c) => c.id)], 120_000);
      if (r.code === 0) entry.containers = rmContainers.length;
      else fail(`docker rm (${project})`, r.stderr);
    }
    if (entry.reason !== 'partial') {
      const nets = networks.get(project) ?? [];
      if (nets.length) {
        const r = await run(['network', 'rm', ...nets]);
        if (r.code === 0) entry.networks = nets.length;
        else fail(`docker network rm (${project})`, r.stderr);
      }
      const vols = volumes.get(project) ?? [];
      if (vols.length) {
        const r = await run(['volume', 'rm', ...vols]);
        if (r.code === 0) entry.volumes = vols.length;
        else fail(`docker volume rm (${project})`, r.stderr);
      }
      const ids = new Set<string>();
      const tagged = await run([
        'image',
        'ls',
        '-q',
        '--filter',
        `label=${PROJECT_LABEL}=${project}`,
      ]);
      if (tagged.code === 0)
        for (const id of tagged.stdout.split('\n').map((l) => l.trim()))
          if (/^[0-9a-f]{6,64}$/.test(id)) ids.add(id);
      // Имя harness уникально (хэш попытки): образы `<проект>-<сервис>` — его.
      if (/^hx-[a-z0-9_-]+$/.test(project))
        for (const [id = '', repo = ''] of images)
          if (/^[0-9a-f]{6,64}$/.test(id) && (repo === project || repo.startsWith(project + '-')))
            ids.add(id);
      if (ids.size) {
        const r = await run(['image', 'rm', ...ids], 120_000);
        if (r.code === 0) entry.images = ids.size;
        else fail(`docker image rm (${project})`, r.stderr);
      }
    }
    if (entry.containers || entry.networks || entry.volumes || entry.images) {
      report.removed.push(entry);
      options.log?.(
        `убран стек docker ${project} (${entry.reason === 'harness-name' ? 'проект попытки этого состояния' : entry.reason === 'working-dir' ? 'запущен из рабочих деревьев этого состояния' : 'только контейнеры из рабочих деревьев этого состояния'}): контейнеров ${entry.containers}, сетей ${entry.networks}, томов ${entry.volumes}, образов ${entry.images}`,
      );
    }
  }
  return report;
}

/**
 * Уборка стеков состояния (release done, выход драйвера): `scope` — из
 * `stateStackScope` внутри чтения состояния. Пока идёт попытка или ревью
 * выпуска (`busy`), не делается ничего: их деревья проверок и стеки живы.
 * Выключена `HARNESS_STACK_TEARDOWN=off`, если docker не передан явно.
 */
export async function teardownStateStacks(
  scope: StackTeardownScope,
  options: Parameters<typeof teardownStacks>[1] & { busy?: boolean } = {},
): Promise<StackTeardownReport | undefined> {
  if (!options.docker && stackTeardownDisabled(options.env)) return undefined;
  if (options.busy || scope.keepProjects?.length) {
    options.log?.('уборка стеков docker отложена: идёт попытка или ревью выпуска этого состояния');
    return undefined;
  }
  return teardownStacks(scope, options);
}
