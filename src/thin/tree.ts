// Деревья тонкого режима (alpha.73). Одно дерево работы на все её сдачи
// (`worktrees/work-<id>`, ветка `harness/work-<id>`): создаётся первой сдачей
// и живёт до приёмки. Проверка — на отдельном дереве интеграции: чистый
// checkout текущей цели и слияние закоммиченного кандидата, поэтому
// неотслеживаемые и игнорируемые файлы исполнителя в проверку не попадают.

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { TaskFailure } from '../contracts/index.ts';
import { git } from '../environment/process.ts';
import {
  dropGateOutputs,
  NO_GATE_OUTPUTS,
  type GateOutputs,
} from '../verification/gate-outputs.ts';

/** Строки маркеров конфликта git: `<<<<<<< …`, `=======`, `>>>>>>> …`. */
const OPEN = /^<{7}(?: |$)/;
const CLOSE = /^>{7}(?: |$)/;

/** Есть ли в тексте пара маркеров конфликта: строка `<<<<<<<`, затем `>>>>>>>`. */
export function hasConflictMarkers(text: string): boolean {
  let open = false;
  for (const line of text.split(/\r?\n/)) {
    if (OPEN.test(line)) open = true;
    else if (open && CLOSE.test(line)) return true;
  }
  return false;
}

/**
 * Файлы, в которые правка `from..to` добавила маркеры конфликта (строки
 * `<<<<<<<` и затем `>>>>>>>` среди добавленных): неразрешённое слияние в
 * кандидате (ревью alpha.80 M1). Маркеры, бывшие в файле на базе, не в счёт.
 */
export async function conflictMarkerFiles(
  dir: string,
  from: string,
  to: string,
): Promise<string[]> {
  const diff = await git(dir, 'diff', '--no-renames', '--no-color', '-U0', from, to).catch(
    () => '',
  );
  const added = new Map<string, string[]>();
  let file: string | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : undefined;
    else if (file && line.startsWith('+')) {
      const lines = added.get(file) ?? [];
      lines.push(line.slice(1));
      added.set(file, lines);
    }
  }
  return [...added].filter(([, lines]) => hasConflictMarkers(lines.join('\n'))).map(([f]) => f);
}

/** Идёт ли в дереве слияние (MERGE_HEAD). */
const inMerge = (dir: string) =>
  git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').then(
    () => true,
    () => false,
  );

/** Ветка дерева работы. */
export const workBranch = (workId: string) => `harness/work-${workId}`;

/** Зарегистрировано ли дерево у репозитория (а не просто каталог). */
async function registered(repoPath: string, dir: string) {
  const list = await git(repoPath, 'worktree', 'list', '--porcelain').catch(() => '');
  const real = existsSync(dir) ? realpathSync(dir) : dir;
  return list.split('\n').some((l) => l.startsWith('worktree ') && l.slice(9) === real);
}

/**
 * Дерево работы: зарегистрированное — как есть (с правками прошлых сдач);
 * ветка работы есть, а дерева нет (убрано) — дерево на её коммитах; нет и
 * ветки — от цели.
 */
export async function ensureWorkTree(repoPath: string, dir: string, workId: string, base: string) {
  if (existsSync(dir) && (await registered(repoPath, dir))) return { created: false };
  await removeTree(repoPath, dir);
  await mkdir(dirname(dir), { recursive: true });
  const branch = workBranch(workId);
  const exists = await git(repoPath, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)
    .then(() => true)
    .catch(() => false);
  if (exists) {
    await git(repoPath, 'worktree', 'add', dir, branch);
    return { created: false };
  }
  await git(repoPath, 'worktree', 'add', '-b', branch, dir, base);
  return { created: true };
}

/**
 * Дерево нити solo (alpha.79): то же дерево для следующей работы репозитория.
 * Нет дерева — как `ensureWorkTree`. Дерево на ветке другой работы
 * (принятой: её код уже в цели) — переключается на ветку этой работы:
 * существующую или новую от цели (`created`); неотслеживаемые файлы
 * (зависимости, сборка) остаются. Ветка прежней работы, уже вошедшая в
 * цель, удаляется.
 */
export async function ensureThreadTree(
  repoPath: string,
  dir: string,
  workId: string,
  base: string,
): Promise<{ created: boolean; switched?: string }> {
  if (!(existsSync(dir) && (await registered(repoPath, dir))))
    return ensureWorkTree(repoPath, dir, workId, base);
  const branch = workBranch(workId);
  const current = await git(dir, 'symbolic-ref', '-q', '--short', 'HEAD').catch(() => '');
  if (current === branch) return { created: false };
  const exists = await git(repoPath, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)
    .then(() => true)
    .catch(() => false);
  // Слияние прерванной сдачи (MERGE_HEAD) не переносится на другую ветку.
  // Его правки (исполнитель разрешал конфликт, а завершает слияние harness)
  // — коммитом слияния в прежнюю ветку, как `commitWork`, а не
  // `merge --abort`, который выбросил бы их (ревью alpha.79 L4). Такая ветка
  // в цель не вошла и ниже не удаляется. Коммит не вышел — прерывание.
  if (current && (await inMerge(dir))) {
    // Неразрешённый конфликт (маркеры в неслитых файлах) не коммитится:
    // прерывание, как прежде (ревью alpha.80 M1).
    const unmerged = (await git(dir, 'diff', '--name-only', '--diff-filter=U').catch(() => ''))
      .split('\n')
      .filter(Boolean);
    const marked = (
      await Promise.all(
        unmerged.map((f) => readFile(join(dir, f), 'utf8').then(hasConflictMarkers, () => false)),
      )
    ).some(Boolean);
    const done =
      !marked &&
      (await git(dir, 'add', '-u')
        .then(() =>
          git(dir, ...HARNESS_GIT, 'commit', '-q', '--no-gpg-sign', '--no-verify', '--no-edit'),
        )
        .then(
          () => true,
          () => false,
        ));
    if (!done) await git(dir, 'merge', '--abort').catch(() => undefined);
  } else await git(dir, 'merge', '--abort').catch(() => undefined);
  // `checkout -f` выбросил бы отслеживаемые правки: после приёмки их нет, но
  // если есть (сбой между сдачами) — коммитом в прежнюю ветку; такая ветка
  // в цель не вошла и ниже не удаляется.
  if (current && (await git(dir, 'status', '--porcelain', '--untracked-files=no')))
    await git(
      dir,
      ...HARNESS_GIT,
      'commit',
      '-q',
      '-a',
      '--no-gpg-sign',
      '--no-verify',
      '-m',
      'work in progress before the thread switched work',
    );
  if (exists) await git(dir, 'checkout', '-q', '-f', branch);
  else await git(dir, 'checkout', '-q', '-f', '-B', branch, base);
  if (current.startsWith('harness/work-')) {
    const merged = await git(repoPath, 'merge-base', '--is-ancestor', current, base)
      .then(() => true)
      .catch(() => false);
    if (merged) await git(repoPath, 'branch', '-D', current).catch(() => undefined);
  }
  return { created: !exists, switched: current || 'detached' };
}

/**
 * Отпустить ветку, которую держит оставшееся дерево (`dir`, своё дерево
 * работы после попытки, упавшей до записи фазы): незакоммиченные правки —
 * коммитом в его ветку, затем дерево убрано. Нет дерева — ничего.
 */
export async function releaseTree(repoPath: string, dir: string, outputs: GateOutputs) {
  if (!(existsSync(dir) && (await registered(repoPath, dir)))) return;
  await commitWork(dir, 'work in progress', outputs).catch(() => undefined);
  await removeTree(repoPath, dir);
}

/** Дерево, ветка текущей работы и сессии нити solo — итог выпуска, отмена, `--start-over`. */
export async function discardThread(
  repoPath: string,
  dir: string,
  sessions: string,
  /** Ещё и ветка этой работы (`--start-over`: работа заново от цели). */
  workId?: string,
  /** Ветка дерева, прочитанная до того, как дерево убрали (уборка деревьев). */
  known?: string,
) {
  const branch = existsSync(dir)
    ? await git(dir, 'symbolic-ref', '-q', '--short', 'HEAD').catch(() => '')
    : (known ?? '');
  await removeTree(repoPath, dir).catch(() => undefined);
  for (const b of new Set([branch, workId ? workBranch(workId) : '']))
    if (b.startsWith('harness/work-'))
      await git(repoPath, 'branch', '-D', b).catch(() => undefined);
  await rm(sessions, { recursive: true, force: true }).catch(() => undefined);
}

/** Дерево, ветка и сессии работы — после приёмки, отмены или сброса ведущего. */
export async function discardWork(repoPath: string, dir: string, workId: string, sessions: string) {
  await removeTree(repoPath, dir).catch(() => undefined);
  await git(repoPath, 'branch', '-D', workBranch(workId)).catch(() => undefined);
  await rm(sessions, { recursive: true, force: true }).catch(() => undefined);
}

const HARNESS_GIT = [
  '-c',
  'user.name=harness',
  '-c',
  'user.email=harness@localhost',
  '-c',
  'core.hooksPath=/dev/null',
];

/**
 * Закоммитить дерево работы (если есть что); кандидат — HEAD дерева. Новые
 * файлы под объявленными выходами gates (`outputs`, P11-5) в коммит не идут;
 * `dropped` получает их пути.
 */
export async function commitWork(
  dir: string,
  message: string,
  outputs: GateOutputs = NO_GATE_OUTPUTS,
  dropped?: (paths: string[]) => void,
): Promise<string> {
  await git(dir, 'add', '-A');
  const left = await dropGateOutputs(dir, outputs);
  if (left.length) dropped?.(left);
  if (await git(dir, 'status', '--porcelain', '--untracked-files=no'))
    await git(dir, ...HARNESS_GIT, 'commit', '-q', '--no-gpg-sign', '--no-verify', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/**
 * Слить текущую цель в ветку работы, если она сдвинулась с общей базы. Чистое
 * слияние — коммит; конфликт остаётся в дереве (маркеры, MERGE_HEAD) для
 * исполнителя. Цель уже в ветке — `undefined`.
 */
export async function mergeTarget(
  dir: string,
  target: string,
): Promise<{ conflicts: string[] } | undefined> {
  if ((await git(dir, 'merge-base', target, 'HEAD')) === target) return undefined;
  try {
    await git(dir, ...HARNESS_GIT, 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', target);
    return { conflicts: [] };
  } catch {
    const files = (await git(dir, 'diff', '--name-only', '--diff-filter=U').catch(() => ''))
      .split('\n')
      .filter(Boolean);
    // Слияние не началось (незакоммиченные правки прошлой сдачи мешают):
    // дерево как есть, цель сольётся на проверке.
    return files.length ? { conflicts: files } : undefined;
  }
}

/** Общая с целью база кандидата: от неё считаются область и сводка сдачи. */
export const mergeBase = (dir: string, target: string, candidate: string) =>
  git(dir, 'merge-base', target, candidate);

/**
 * Дерево интеграции: чистый checkout цели и слияние кандидата (`--no-ff`).
 * Конфликт — ход ведущего (`merge-conflict`, не засчитан) со списком файлов.
 */
export async function integrationTree(
  repoPath: string,
  dir: string,
  target: string,
  candidate: string,
): Promise<string> {
  await removeTree(repoPath, dir);
  await mkdir(dirname(dir), { recursive: true });
  await git(repoPath, 'worktree', 'add', '--detach', dir, target);
  try {
    await git(dir, ...HARNESS_GIT, 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', candidate);
  } catch (error) {
    const files = await git(dir, 'diff', '--name-only', '--diff-filter=U').catch(() => '');
    await git(dir, 'merge', '--abort').catch(() => undefined);
    throw new TaskFailure(
      'needs-lead',
      `Сдача не сливается с целью ${target.slice(0, 12)}: конфликт в ${files.split('\n').filter(Boolean).join(', ') || (error instanceof Error ? error.message.slice(0, 300) : 'файлах')}; ведущий решает — повтор (исполнитель сольёт цель в дерево работы) или другой порядок работ`,
      undefined,
      'merge-conflict',
    );
  }
  const sha = await git(dir, 'rev-parse', 'HEAD');
  if (sha === target)
    throw new TaskFailure('empty-result', 'Сдача уже входит в цель: слиянию нечего добавить');
  return sha;
}

/** Убрать дерево (зарегистрированное или нет); каталог создан controller. */
export async function removeTree(repoPath: string, dir: string) {
  if (!existsSync(dir)) return;
  await git(repoPath, 'worktree', 'remove', '--force', dir).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
  await git(repoPath, 'worktree', 'prune').catch(() => undefined);
}
