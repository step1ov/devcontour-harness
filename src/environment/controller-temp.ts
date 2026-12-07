import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, lstat, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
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
 * Свою метку процесса процесс убирает при выходе, метки умерших процессов —
 * при выборе корня (ревью alpha.83).
 */
let root: string | undefined;
/** Каталог состояния корня (для метки при его повторном создании). */
let rootState: string | undefined;

/** Метка владения корня controller. */
export const CONTROLLER_TEMP_MARKER = '.hx-controller-temp.json';
/** Метка процесса, выбравшего корень: `.hx-pid-<pid>`. */
const PID_MARK = /^\.hx-pid-(\d{1,10})$/;

/**
 * Явный каталог корней controller (alpha.84): тестовый процесс задаёт свой
 * временный каталог (`scripts/test-temp.mjs`), чтобы корни `hx-*` тестов и их
 * дочерних процессов не копились в системном `/tmp`. Не TMPDIR: на macOS он
 * открыт исполнителю на запись, а корень controller должен быть вне его.
 */
export const CONTROLLER_TEMP_BASE_ENV = 'HARNESS_CONTROLLER_TEMP_BASE';

/**
 * Каталог, в котором лежат корни controller: `/tmp`, на Windows — системный
 * временный; абсолютный `HARNESS_CONTROLLER_TEMP_BASE` — он (тесты).
 */
export function controllerTempBase(env: NodeJS.ProcessEnv = process.env) {
  if (process.platform === 'win32') return tmpdir();
  const given = env[CONTROLLER_TEMP_BASE_ENV];
  return given && isAbsolute(given) ? given : '/tmp';
}

/** Короткий корень controller для каталога состояния. */
export function controllerTempRoot(stateDir: string, env: NodeJS.ProcessEnv = process.env) {
  const hash = createHash('sha256').update(stateDir).digest('hex').slice(0, 12);
  return join(controllerTempBase(env), `hx-${hash}-${userInfo().uid}`);
}

/** Метки процесса, записанные этим процессом: убираются при выходе. */
const ownMarks = new Set<string>();
let exitHooked = false;

/** Убрать свои метки процесса (синхронно, на `exit`; отказ не мешает выходу). */
function dropOwnMarks() {
  for (const file of ownMarks) {
    try {
      unlinkSync(file);
    } catch {
      /* Корень уже убран или недоступен. */
    }
  }
  ownMarks.clear();
}

/** Метки процесса умерших процессов в корне не защищают его: убираются. */
function pruneDeadMarks(dir: string) {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(PID_MARK.exec(name)?.[1]);
    if (!pid || pid === process.pid || pidAlive(pid)) continue;
    try {
      unlinkSync(join(dir, name));
    } catch {
      /* Чужая гонка или нет прав: метка останется до следующего раза. */
    }
  }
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
  pruneDeadMarks(dir);
  const pidFile = join(dir, `.hx-pid-${process.pid}`);
  try {
    writeFileSync(pidFile, '', { flag: 'a', mode: 0o600 });
    ownMarks.add(pidFile);
    if (!exitHooked) {
      exitHooked = true;
      process.once('exit', dropOwnMarks);
    }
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

/**
 * Метка процесса прогона проверок (`<состояние>/gates-at/<id>`):
 * `<pid> <время начала, мс>` процесса, который исполняет прогон; пишется
 * при начале, снимается в конце. Уборка стеков считает прогон идущим, пока
 * этот процесс жив и метка не старше `RUN_PID_MAX_MS` (`stack-teardown.ts`).
 */
export const RUN_PID_MARKER = '.hx-run.pid';

/**
 * Метка конца прогона проверок (alpha.87): пишется, когда прогон кончился,
 * даже без файла итога (отказ setup, прерывание). Уборка стеков считает
 * такой прогон законченным, а не идущим: его стек и образы снимаются сразу.
 */
export const RUN_END_MARKER = '.hx-run.end';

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
    | 'same-state'
    | 'stale'
    | 'legacy-stale'
    | 'live-owner'
    | 'recent'
    | 'current'
    | 'not-owned'
    | 'not-directory'
    | 'outside-base'
    | 'unmarked'
    | 'tombstone'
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

/** Безопасный возраст корня с меткой, чей каталог состояния ещё есть. */
export const CONTROLLER_TEMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Возраст корня без метки (прежние версии) для явной уборки (`worktree-cleanup`). */
export const CONTROLLER_TEMP_LEGACY_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Надгробие: корень, переименованный перед удалением (`.hx-sweep-<12 hex>`). */
const TOMBSTONE = /^\.hx-sweep-[0-9a-f]{12}$/;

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
 * - с меткой владения: каталог состояния из метки исчез (`ENOENT` при
 *   существующем родителе; нет прав или нет родителя — недоступный или
 *   отмонтированный диск, корень остаётся) или самый свежий элемент верхнего
 *   уровня старше `minAgeMs`;
 * - без метки (прежние версии) — только при явной уборке (`legacy`,
 *   `worktree-cleanup`) и старше `legacyMinAgeMs` (7 сут); автоматическая
 *   уборка при старте их не трогает (`unmarked`).
 *
 * Удаление — через надгробие: корень атомарно переименовывается в
 * `.hx-sweep-<rand>` в том же `base`, метки живых процессов проверяются ещё
 * раз (есть — имя возвращается), потом надгробие удаляется. Надгробие,
 * оставшееся от сорванного удаления, убирается следующей уборкой. `rm` не
 * идёт по ссылкам внутри: удаляются сами ссылки. `dryRun` — только список
 * (`removable`). На Windows уборка не выполняется (нет uid и `/tmp`).
 */
export async function sweepControllerTemp(
  options: {
    base?: string;
    now?: number;
    minAgeMs?: number;
    dryRun?: boolean;
    /** Явная уборка: убирать и корни без метки (старше `legacyMinAgeMs`). */
    legacy?: boolean;
    legacyMinAgeMs?: number;
    uid?: number;
    alive?: (pid: number) => boolean;
    /**
     * Каталог состояния, чей процесс начинает работу (alpha.85, `lead
     * drive`): корень с меткой ЭТОГО состояния (реальные пути совпадают)
     * убирается и моложе `minAgeMs` — в нём остатки прежних процессов того же
     * состояния (сессия настройки); корень с меткой живого процесса — нет.
     */
    stateDir?: string;
  } = {},
): Promise<ControllerTempSweep> {
  const base = options.base ?? controllerTempBase();
  const now = options.now ?? Date.now();
  const minAgeMs = Math.max(60 * 60 * 1000, options.minAgeMs ?? CONTROLLER_TEMP_MIN_AGE_MS);
  const legacyMinAgeMs = Math.max(
    CONTROLLER_TEMP_MIN_AGE_MS,
    options.legacyMinAgeMs ?? CONTROLLER_TEMP_LEGACY_MIN_AGE_MS,
  );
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
  // Windows: корни лежат в личном временном каталоге, uid нет — уборка не нужна.
  if (process.platform === 'win32' || !isAbsolute(base)) return out;
  const realBase = await realpath(base).catch(() => undefined);
  // Корень ФС и несуществующий каталог не обходятся.
  if (!realBase || parse(realBase).root === realBase) return out;
  const pattern = new RegExp(`^hx-[0-9a-f]{12}-${uid}$`);
  const current = root ? await realpath(root).catch(() => root) : undefined;
  const sameState =
    options.stateDir && isAbsolute(options.stateDir)
      ? await realpath(options.stateDir).catch(() => resolve(options.stateDir!))
      : undefined;
  const liveMark = (entries: string[]) =>
    entries.some((e) => PID_MARK.test(e) && alive(Number(PID_MARK.exec(e)![1])));
  /** Настоящий каталог этого пользователя прямо в `base`; иначе — причина оставить. */
  const own = async (path: string) => {
    const st = await lstat(path).catch(() => undefined);
    if (!st) return undefined;
    if (!st.isDirectory() || st.isSymbolicLink()) return 'not-directory' as const;
    if (st.uid !== uid) return 'not-owned' as const;
    const real = await realpath(path).catch(() => undefined);
    if (!real || dirname(real) !== realBase) return 'outside-base' as const;
    return { st, real };
  };
  const names = await readdir(base).catch(() => [] as string[]);
  for (const name of names) {
    const tombstone = TOMBSTONE.test(name);
    if (!tombstone && !pattern.test(name)) continue;
    const path = join(base, name);
    const checked = await own(path);
    if (!checked) continue;
    if (typeof checked === 'string') {
      // Чужое надгробие (или ссылка с его именем) — не наше дело, без записи.
      if (!tombstone) note({ path, action: 'kept', reason: checked });
      continue;
    }
    const { st, real } = checked;
    if (current && real === current) {
      note({ path, action: 'kept', reason: 'current' });
      continue;
    }
    const entries = await readdir(path).catch(() => [] as string[]);
    if (liveMark(entries)) {
      note({ path, action: 'kept', reason: 'live-owner' });
      continue;
    }
    if (tombstone) {
      // Остаток сорванного удаления: корень уже отделён от своего имени.
      if (dryRun) note({ path, action: 'removable', reason: 'tombstone' });
      else
        note(
          (await removeTree(path))
            ? { path, action: 'removed', reason: 'tombstone' }
            : { path, action: 'failed', reason: 'remove-failed' },
        );
      continue;
    }
    let newest = st.mtimeMs;
    for (const e of entries) {
      const s = await lstat(join(path, e)).catch(() => undefined);
      if (s && s.mtimeMs > newest) newest = s.mtimeMs;
    }
    const ageMs = Math.max(0, Math.round(now - newest));
    const marker = await ownerMarker(join(path, CONTROLLER_TEMP_MARKER));
    if (!marker && !options.legacy) {
      note({ path, action: 'kept', reason: 'unmarked', ageMs });
      continue;
    }
    const reason: ControllerTempSweepEntry['reason'] | undefined = marker
      ? marker.stateDir && (await stateGone(marker.stateDir))
        ? 'state-gone'
        : ageMs >= minAgeMs
          ? 'stale'
          : sameState &&
              marker.stateDir &&
              isAbsolute(marker.stateDir) &&
              (await realpath(marker.stateDir).catch(() => resolve(marker.stateDir!))) === sameState
            ? 'same-state'
            : undefined
      : ageMs >= legacyMinAgeMs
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
    // Надгробие: имя корня освобождается атомарно; процесс, выбравший корень
    // между проверкой и переименованием, оставил метку — корень возвращается.
    const grave = join(base, `.hx-sweep-${randomBytes(6).toString('hex')}`);
    if (
      !(await rename(path, grave).then(
        () => true,
        () => false,
      ))
    ) {
      note({ path, action: 'failed', reason: 'remove-failed', ageMs });
      continue;
    }
    const moved = await own(grave);
    const movedEntries =
      typeof moved === 'object' ? await readdir(grave).catch(() => [] as string[]) : [];
    if (typeof moved !== 'object' || moved.st.ino !== st.ino || liveMark(movedEntries)) {
      // Подменён между проверкой и переименованием или ожил: имя возвращается.
      await rename(grave, path).catch(() => undefined);
      note({ path, action: 'kept', reason: 'live-owner', ageMs });
      continue;
    }
    note(
      (await removeTree(grave))
        ? { path, action: 'removed', reason, ageMs }
        : { path, action: 'failed', reason: 'remove-failed', ageMs },
    );
  }
  return out;
}

/**
 * Отпустить корень этого процесса для `stateDir` (alpha.86): своя метка
 * процесса убирается, корень забывается. Драйвер на выходе открывал корень
 * своего состояния сам (порт ревью выпуска строит Runner в процессе
 * драйвера), и уборка того же состояния видела его как `current` с живой
 * меткой — корень оставался. Корень другого состояния не отпускается.
 */
// Состояние модуля сбрасывается для всего процесса: после
// release любой дальнейший код того же процесса (библиотека, тесты, CLI,
// работающий дальше) получает умолчания `/tmp`, а прежний корень уборка уже
// могла убрать. Сейчас это безопасно: release зовёт только драйвер на выходе.
// Если корень станут держать другие пользователи процесса, release должен
// сначала проверять, что их нет.
export function releaseControllerTemp(stateDir: string): boolean {
  if (!root || !rootState || resolve(rootState) !== resolve(stateDir)) return false;
  for (const file of [...ownMarks])
    if (dirname(file) === root) {
      try {
        unlinkSync(file);
      } catch {
        /* Корень уже убран: метки нет. */
      }
      ownMarks.delete(file);
    }
  root = undefined;
  rootState = undefined;
  return true;
}

/**
 * Уборка корней controller этого состояния драйвером (alpha.86, `agent
 * drive`): при старте — остатки сессии настройки и прежних процессов того
 * же состояния; на выходе (`release`) — и корень, который открывал сам
 * драйвер. Корни с меткой живого процесса не трогаются. `base` — каталог
 * корней (тесты); без него уборка выключена `HARNESS_TEMP_SWEEP=off`.
 */
export async function sweepStateControllerTemp(
  stateDir: string,
  options: { base?: string; release?: boolean } = {},
): Promise<ControllerTempSweep | undefined> {
  if (options.base === undefined && controllerTempSweepDisabled()) return undefined;
  if (options.release) releaseControllerTemp(stateDir);
  return sweepControllerTemp({
    ...(options.base !== undefined ? { base: options.base } : {}),
    stateDir: resolve(stateDir),
  }).catch(() => undefined);
}

/**
 * Каталог состояния исчез: `ENOENT` при существующем родителе. Нет прав,
 * нет родителя (отмонтированный диск) или другой отказ — не исчез.
 */
async function stateGone(stateDir: string): Promise<boolean> {
  if (!isAbsolute(stateDir)) return false;
  const code = await lstat(stateDir).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => error.code,
  );
  if (code !== 'ENOENT') return false;
  return lstat(dirname(stateDir)).then(
    (st) => st.isDirectory(),
    () => false,
  );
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
  const uid = userInfo().uid;
  const open = async (dir: string): Promise<void> => {
    // `chmod` идёт по ссылке: открывается только настоящий каталог этого пользователя.
    const st = await lstat(dir).catch(() => undefined);
    if (!st?.isDirectory() || st.isSymbolicLink() || st.uid !== uid) return;
    await chmod(dir, 0o700).catch(() => undefined);
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => []))
      if (entry.isDirectory() && !entry.isSymbolicLink()) await open(join(dir, entry.name));
  };
  await open(path);
  return attempt();
}
