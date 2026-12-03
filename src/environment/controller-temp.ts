import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { chmod, lstat, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';

/**
 * Каталог временных файлов controller (alpha.69, ревью): каталоги проверок
 * (`dc-gate-*`), метки старта (`dc-start-*`), отчёты проб reviewer, ввод
 * эталонных случаев, домашние каталоги CLI исполнителя, каталоги ответов.
 * В облегчённом режиме временный каталог пользователя macOS открыт
 * исполнителю на запись, поэтому файлы controller лежат в своём каталоге
 * `/tmp/hx-<хеш каталога состояния>-<uid>` (0700, владелец — этот
 * пользователь), куда исполнитель не пишет. Путь короткий: сокеты unix в нём
 * укладываются в предел 104 байт. Без настройки — системный временный
 * каталог (строгий режим, прежнее поведение). Один на процесс; дочерний
 * процесс (сервер проб reviewer) получает его явно (`useDir`).
 *
 * Метка владения (alpha.83): при выборе корня в нём пишется
 * `.hx-controller-temp.json` (каталог состояния, время создания) и метка
 * процесса `.hx-pid-<pid>`. По ним уборка (`sweepControllerTemp`) отличает
 * корни harness от чужих каталогов и не трогает корень живого процесса.
 */
let root: string | undefined;
/** Каталог состояния корня (для метки при его повторном создании). */
let rootState: string | undefined;

/** Метка владения корня controller. */
export const CONTROLLER_TEMP_MARKER = '.hx-controller-temp.json';
/** Метка процесса, выбравшего корень: `.hx-pid-<pid>`. */
const PID_MARK = /^\.hx-pid-(\d{1,10})$/;

/** Каталог, в котором лежат корни controller (`/tmp`; на Windows — системный временный). */
export function controllerTempBase() {
  return process.platform === 'win32' ? tmpdir() : '/tmp';
}

/** Короткий корень controller для каталога состояния. */
export function controllerTempRoot(stateDir: string) {
  const hash = createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
  return join(controllerTempBase(), `hx-${hash}-${userInfo().uid}`);
}

/** Метки владения и процесса; отказ записи метки корень не отменяет. */
function mark(dir: string, stateDir: string | undefined) {
  try {
    writeFileSync(
      join(dir, CONTROLLER_TEMP_MARKER),
      JSON.stringify({
        owner: 'devcontour-harness',
        kind: 'controller-temp',
        createdAt: new Date().toISOString(),
        ...(stateDir ? { stateDir } : {}),
      }) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
  } catch {
    /* Метка уже есть (или не записалась): корень остаётся рабочим. */
  }
  try {
    writeFileSync(join(dir, `.hx-pid-${process.pid}`), '', { flag: 'a', mode: 0o600 });
  } catch {
    /* Без метки процесса корень всё равно защищён сроком. */
  }
}

export const controllerTemp = {
  /** Задать корень по каталогу состояния (`undefined` — системный временный каталог). */
  use(stateDir: string | undefined) {
    this.useDir(stateDir ? controllerTempRoot(stateDir) : undefined, stateDir && resolve(stateDir));
  },
  /** Задать корень явно (сервер проб получает его из спецификации). */
  useDir(dir: string | undefined, stateDir?: string) {
    if (!dir) {
      root = undefined;
      rootState = undefined;
      return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    // Чужой или подменённый каталог (ссылка, другой владелец, открытые права) не берётся.
    if (!st.isDirectory() || st.uid !== userInfo().uid || (st.mode & 0o077) !== 0)
      throw new Error(
        `Каталог временных файлов controller ${dir} небезопасен (владелец или права)`,
      );
    mark(dir, stateDir);
    root = dir;
    rootState = stateDir;
  },
  dir(): string {
    // Корень убран (уборка другим процессом после долгого простоя): создаётся заново.
    if (root && !existsSync(root)) this.useDir(root, rootState);
    return root ?? tmpdir();
  },
  /** Задан ли отдельный корень (облегчённый режим с границей записи). */
  active(): boolean {
    return root !== undefined;
  },
};

/** Жив ли процесс: сигнал 0 (EPERM — процесс есть, но чужой). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface ControllerTempSweepEntry {
  path: string;
  action: 'removed' | 'removable' | 'kept' | 'failed';
  reason:
    | 'state-gone'
    | 'stale'
    | 'legacy-stale'
    | 'live-owner'
    | 'recent'
    | 'current'
    | 'not-owned'
    | 'not-directory'
    | 'outside-base'
    | 'remove-failed';
  /** Возраст по самому свежему элементу верхнего уровня, мс. */
  ageMs?: number;
}

export interface ControllerTempSweep {
  base: string;
  dryRun: boolean;
  removed: number;
  removable: number;
  kept: number;
  failed: number;
  /** Не больше 50 записей; счётчики — по всем. */
  entries: ControllerTempSweepEntry[];
}

/** Безопасный возраст корня без метки (и корня с меткой, чей каталог состояния ещё есть). */
export const CONTROLLER_TEMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Уборка выключена (тесты: процессы тестов не трогают системный `/tmp`). */
export const controllerTempSweepDisabled = (env: NodeJS.ProcessEnv = process.env) =>
  env.HARNESS_TEMP_SWEEP === 'off';

/**
 * Уборка брошенных корней controller (`hx-<12 hex>-<uid>`, alpha.83): за
 * прогоны (тесты, smoke, пилоты) в `/tmp` копились сотни таких каталогов.
 * Убирается только каталог, который одновременно:
 *
 * - прямой элемент `base` с именем ровно `hx-<12 hex>-<uid этого пользователя>`;
 * - настоящий каталог (не ссылка) этого пользователя, а его реальный путь —
 *   внутри реального `base` (ссылки не разыменовываются, `base` — не корень ФС
 *   и сам не убирается);
 * - не корень этого процесса и без метки живого процесса (`.hx-pid-<pid>`);
 * - с меткой владения: каталог состояния из метки исчез или самый свежий
 *   элемент верхнего уровня старше `minAgeMs`; без метки (прежние версии) —
 *   только старше `minAgeMs`.
 *
 * `rm` не идёт по ссылкам внутри: удаляются сами ссылки. `dryRun` — только
 * список (`removable`).
 */
export async function sweepControllerTemp(
  options: {
    base?: string;
    now?: number;
    minAgeMs?: number;
    dryRun?: boolean;
    uid?: number;
    alive?: (pid: number) => boolean;
  } = {},
): Promise<ControllerTempSweep> {
  const base = options.base ?? controllerTempBase();
  const now = options.now ?? Date.now();
  const minAgeMs = Math.max(60 * 60 * 1000, options.minAgeMs ?? CONTROLLER_TEMP_MIN_AGE_MS);
  const dryRun = options.dryRun ?? false;
  const uid = options.uid ?? userInfo().uid;
  const alive = options.alive ?? pidAlive;
  const out: ControllerTempSweep = {
    base,
    dryRun,
    removed: 0,
    removable: 0,
    kept: 0,
    failed: 0,
    entries: [],
  };
  const note = (entry: ControllerTempSweepEntry) => {
    if (entry.action === 'removed') out.removed++;
    else if (entry.action === 'removable') out.removable++;
    else if (entry.action === 'failed') out.failed++;
    else out.kept++;
    if (out.entries.length < 50) out.entries.push(entry);
  };
  if (!isAbsolute(base)) return out;
  const realBase = await realpath(base).catch(() => undefined);
  // Корень ФС и несуществующий каталог не обходятся.
  if (!realBase || parse(realBase).root === realBase) return out;
  const pattern = new RegExp(`^hx-[0-9a-f]{12}-${uid}$`);
  const current = root ? await realpath(root).catch(() => root) : undefined;
  const names = await readdir(base).catch(() => [] as string[]);
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const path = join(base, name);
    const st = await lstat(path).catch(() => undefined);
    if (!st) continue;
    if (!st.isDirectory() || st.isSymbolicLink()) {
      note({ path, action: 'kept', reason: 'not-directory' });
      continue;
    }
    if (st.uid !== uid) {
      note({ path, action: 'kept', reason: 'not-owned' });
      continue;
    }
    const real = await realpath(path).catch(() => undefined);
    if (!real || dirname(real) !== realBase) {
      note({ path, action: 'kept', reason: 'outside-base' });
      continue;
    }
    if (current && real === current) {
      note({ path, action: 'kept', reason: 'current' });
      continue;
    }
    const entries = await readdir(path).catch(() => [] as string[]);
    if (entries.some((e) => PID_MARK.test(e) && alive(Number(PID_MARK.exec(e)![1])))) {
      note({ path, action: 'kept', reason: 'live-owner' });
      continue;
    }
    let newest = st.mtimeMs;
    for (const e of entries) {
      const s = await lstat(join(path, e)).catch(() => undefined);
      if (s && s.mtimeMs > newest) newest = s.mtimeMs;
    }
    const ageMs = Math.max(0, Math.round(now - newest));
    const marker = await ownerMarker(join(path, CONTROLLER_TEMP_MARKER));
    const reason: ControllerTempSweepEntry['reason'] | undefined = marker
      ? marker.stateDir && isAbsolute(marker.stateDir) && !existsSync(marker.stateDir)
        ? 'state-gone'
        : ageMs >= minAgeMs
          ? 'stale'
          : undefined
      : ageMs >= minAgeMs
        ? 'legacy-stale'
        : undefined;
    if (!reason) {
      note({ path, action: 'kept', reason: 'recent', ageMs });
      continue;
    }
    if (dryRun) {
      note({ path, action: 'removable', reason, ageMs });
      continue;
    }
    note(
      (await removeTree(path))
        ? { path, action: 'removed', reason, ageMs }
        : { path, action: 'failed', reason: 'remove-failed', ageMs },
    );
  }
  return out;
}

/** Метка владения harness: обычный файл с `owner: devcontour-harness`. */
async function ownerMarker(file: string): Promise<{ stateDir?: string } | undefined> {
  const st = await lstat(file).catch(() => undefined);
  if (!st?.isFile() || st.size > 64 * 1024) return undefined;
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    if (data.owner !== 'devcontour-harness' || data.kind !== 'controller-temp') return undefined;
    return typeof data.stateDir === 'string' ? { stateDir: data.stateDir } : {};
  } catch {
    return undefined;
  }
}

/**
 * Удаление дерева без перехода по ссылкам. Каталоги только для чтения внутри
 * (кэш модулей Go) открываются владельцу и удаление повторяется один раз.
 */
async function removeTree(path: string): Promise<boolean> {
  const attempt = () =>
    rm(path, { recursive: true, force: true }).then(
      () => !existsSync(path),
      () => false,
    );
  if (await attempt()) return true;
  const open = async (dir: string): Promise<void> => {
    await chmod(dir, 0o700).catch(() => undefined);
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => []))
      if (entry.isDirectory() && !entry.isSymbolicLink()) await open(join(dir, entry.name));
  };
  await open(path);
  return attempt();
}
