// Механическая сверка настроек перед раундом 2+ ревью выпуска (0.1.0-alpha.84):
// исправление по находке добавляло переменную окружения в пример окружения и
// документ, но не в генератор окружения рабочих деревьев — reviewer ловил это
// только следующим раундом. Сверка — без вызова модели: каждая переменная,
// добавленная изменениями с прошлого раунда в файл семейства настроек (пример
// окружения или compose), должна быть во всех местах этого семейства.
//
// Места семейства выводятся из уже существующих переменных, консервативно
// (ложная находка хуже пропуска; не уверены — пропуск):
// - семейство — переменные одного файла-источника на прошлом head раунда
//   (`.env.example`, `env.example`, `*.env.example`, `.env.<имя>.example`;
//   compose: имена подстановок `${NAME}` и `${NAME?ошибка}` / `${NAME:?ошибка}`
//   и сквозных записей `environment` без значения — жёстко заданные значения
//   сервисов и подстановки со значением по умолчанию или заменой (`${NAME:-x}`,
//   `${NAME-x}`, `${NAME:+x}`, `${NAME+x}`: без переменной compose работает) в
//   семейство не входят; переменные оболочки и хоста (`HOME`, `PATH`, `USER`,
//   `COMPOSE_*`, `DOCKER_*` и подобные) — тоже);
//   источника не было или в нём меньше `SETTING_FAMILY_MIN` переменных — пропуск;
//   источник переписан (осталось меньше половины прежних) — пропуск;
// - место — любой другой отслеживаемый текстовый файл (пример окружения,
//   схема конфигурации, генератор окружения, документ), где на прошлом head
//   есть не меньше `SETTING_PLACE_SHARE` переменных семейства (и не меньше
//   `SETTING_FAMILY_MIN`) целым словом. Другой compose-файл — место только для
//   примера окружения, не для compose-источника: compose разных окружений
//   (dev и prod) не обязаны совпадать. Тесты, зависимости, сборка,
//   lock-файлы и журналы изменений местами не считаются: перечень в них не
//   обязан быть полным;
// - находка — добавленная переменная, которой нет целым словом в месте на
//   нынешнем head (файл места удалён — пропуск);
// - только переменная, которую читает код продукта (alpha.85): она есть
//   целым словом на head в файле вне примеров окружения, `.env`, compose,
//   Dockerfile, документации, тестов и сборки. Переменная только для compose
//   (её читает entrypoint образа, например пользователь брокера) — не находка.
//
// - конфигурация harness (`.harness/**`) и защищённые пути политики — не
//   места (alpha.86): исправление их не правит. Место семейства в них
//   (стек приёмки, окружение политики, защищённый файл выкладки), где
//   добавленной переменной нет, — одна находка на переменную «защищённая
//   конфигурация её не даёт: выпуск работает без неё или она необязательна
//   с безопасным умолчанием», привязанная к файлу выпуска, который её
//   читает. Прошёл полный прогон gates на head — заметка, не блокирующая
//   (gates проверяют не все пути: подтвердить необязательность).
//
// Выход из ложной находки — тот же, что закрывает настоящую: упомянуть
// переменную целым словом в месте (хотя бы комментарием, что здесь она не
// нужна) или убрать её из источника. Отозвать находку controller reviewer
// не может.

import { HARNESS_PROJECT_DIR } from '../contracts/project.ts';
import { rawGit } from './review-code.ts';
import { SAFE_DEFAULT_TEXT } from './safe-default.ts';

/** Доля существующих переменных семейства, с которой файл — место семейства. */
export const SETTING_PLACE_SHARE = 0.8;
/** Меньше переменных в семействе (и совпадений в месте) — семейство не выводится. */
export const SETTING_FAMILY_MIN = 4;
/** Правило находки сверки: `controller-setting:<ПЕРЕМЕННАЯ>`. */
export const SETTING_RULE_PREFIX = 'controller-setting:';

const KEY = '[A-Z][A-Z0-9_]{2,}';

/** Переменные оболочки, хоста и самих compose и docker: не настройки продукта. */
const HOST_KEYS = new Set([
  'HOME',
  'PWD',
  'OLDPWD',
  'USER',
  'LOGNAME',
  'UID',
  'GID',
  'EUID',
  'PATH',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SHELL',
  'HOSTNAME',
  'HOST',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TZ',
]);
/** Переменная оболочки или хоста (`HOME`, `LC_*`, `COMPOSE_*`, `DOCKER_*`…). */
export const hostKey = (key: string) =>
  HOST_KEYS.has(key) || /^(?:LC|COMPOSE|DOCKER|XDG)_/.test(key);

/** Файл примера окружения по имени. */
export const isEnvExample = (path: string) =>
  /^(?:\.?env|.+\.env|\.env\.[\w.-]+)\.example$/i.test(path.split('/').at(-1) ?? '');

/** Файл compose по имени. */
export const isComposeFile = (path: string) =>
  /^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i.test(path.split('/').at(-1) ?? '');

/** Не место семейства: тесты, зависимости, сборка, lock-файлы, журналы изменений. */
const notPlace = (path: string) =>
  /(?:^|\/)(?:node_modules|dist|build|vendor|\.git|test|tests|__tests__|fixtures?)\//.test(path) ||
  /\.(?:test|spec)\.[^/]+$/.test(path) ||
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|[^/]*\.lock|CHANGELOG[^/]*)$/i.test(
    path,
  );

/** Файл окружения (`.env`, `.env.local`, `prod.env`): не код продукта. */
const isEnvFile = (path: string) =>
  /^(?:\.env(?:\..+)?|.+\.env)$/i.test(path.split('/').at(-1) ?? '');
/**
 * Документация: не код продукта — каталог `docs/` или `doc/` корня и файлы
 * `*.md`/`*.mdx`/`*.rst`/`*.txt`/`*.adoc`/`*.markdown` (каталог `docs`
 * внутри кода — код: ревью B-S8, R2-S4).
 */
const isDoc = (path: string) =>
  /\.(?:md|mdx|rst|txt|adoc|markdown)$/i.test(path) || /^docs?\//i.test(path);
/** Dockerfile: настройка образа, не код продукта. */
const isDockerfile = (path: string) =>
  /(?:^|\/)(?:[^/]*\.)?Dockerfile(?:\.[^/]*)?$|\.dockerfile$/i.test(path);

/**
 * Файл, чтение настройки в котором — чтение кодом продукта (alpha.85): не
 * пример окружения, не `.env`, не compose, не Dockerfile, не документация,
 * не тест, зависимость, сборка или lock-файл.
 */
export const productCodeFile = (path: string) =>
  !isEnvExample(path) &&
  !isEnvFile(path) &&
  !isComposeFile(path) &&
  !isDockerfile(path) &&
  !isDoc(path) &&
  !notPlace(path);

/** Переменные файла-источника; не источник — undefined. */
export function settingKeys(path: string, text: string): Set<string> | undefined {
  const keys = sourceKeys(path, text);
  return keys && new Set([...keys].filter((k) => !hostKey(k)));
}

function sourceKeys(path: string, text: string): Set<string> | undefined {
  if (isEnvExample(path))
    // `KEY=…`, `export KEY=…` и закомментированный `# KEY=…` (необязательная настройка).
    return new Set(
      [
        ...text.matchAll(
          new RegExp(`^[ \\t]*(?:#[ \\t]*)?(?:export[ \\t]+)?(${KEY})[ \\t]*=`, 'gm'),
        ),
      ].map((m) => m[1]!),
    );
  if (isComposeFile(path))
    return new Set([
      // Подстановка из окружения: `${KEY}`, обязательная `${KEY?err}` и
      // `${KEY:?err}`; со значением по умолчанию или заменой (`${KEY:-x}`,
      // `${KEY-x}`, `${KEY:+x}`, `${KEY+x}`) compose работает и без
      // переменной — не настройка семейства; `$${…}` — литерал.
      ...[...text.matchAll(new RegExp(`(?<!\\$)\\$\\{(${KEY})(?::?\\?[^}]*)?\\}`, 'g'))].map(
        (m) => m[1]!,
      ),
      // Сквозная запись `environment` без значения: `- KEY` или `KEY:`.
      ...[...text.matchAll(new RegExp(`^[ \\t]+-[ \\t]+(${KEY})[ \\t]*$`, 'gm'))].map((m) => m[1]!),
      ...[...text.matchAll(new RegExp(`^[ \\t]+(${KEY}):[ \\t]*$`, 'gm'))].map((m) => m[1]!),
    ]);
  return undefined;
}

export interface SettingMiss {
  key: string;
  /** Файл-источник, куда переменную добавили. */
  source: string;
  /**
   * Место семейства, где её нет; у находки окружения gates
   * (`environment`) — файл выпуска, который её читает.
   */
  place: string;
  /** Переменных семейства в месте на прошлом head и всего в семействе. */
  matched: number;
  family: number;
  /**
   * Находка защищённой конфигурации (alpha.86): места семейства в
   * конфигурации harness (`.harness/**`) и защищённых путях, где переменной нет.
   */
  environment?: string[];
}

const fold = (path: string) => path.normalize('NFC').toLowerCase().replace(/^\.\//, '');
/**
 * Путь внутри одного из путей `paths` (каталог — с `/` на конце или без), как
 * прочие сверки защищённых путей: `.` — всё, без учёта регистра, NFC.
 */
const within = (path: string, paths: readonly string[]) => {
  const at = fold(path);
  return paths.some((p) => {
    const dir = fold(p).replace(/\/+$/, '');
    return dir === '.' || (!!dir && (at === dir || at.startsWith(dir + '/')));
  });
};

/** Конфигурация harness (`.harness/**`): окружение gates, не место выпуска. */
export const harnessConfigPath = (path: string) => within(path, [HARNESS_PROJECT_DIR]);

/**
 * Не место для исправления выпуска (alpha.86): конфигурация harness
 * или защищённый путь политики.
 */
export const guardedSettingPlace = (path: string, protectedPaths: readonly string[] = []) =>
  harnessConfigPath(path) || within(path, protectedPaths);

const show = (repo: string, rev: string, path: string) =>
  rawGit(repo, ['show', `${rev}:${path}`]).then(
    (b) => b.toString('utf8'),
    () => undefined,
  );

/** Найденные целым словом переменные по файлам: `git grep -o -w -F` на ревизии. */
async function grepKeys(
  repo: string,
  rev: string,
  keys: readonly string[],
  paths: readonly string[] = [],
  ignoreCase = false,
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!keys.length) return out;
  let text: string;
  try {
    text = // Разбор вывода — `<rev>:<путь>:<ПЕРЕМЕННАЯ>`: номера строк, колонки и
      // цвет из настроек git пользователя его ломали бы.
      (
        await rawGit(repo, [
          '-c',
          'grep.lineNumber=false',
          '-c',
          'grep.column=false',
          '-c',
          'color.grep=never',
          '-c',
          'core.quotePath=false',
          'grep',
          '--no-line-number',
          '--no-column',
          '--no-color',
          '-I',
          '-o',
          '-w',
          '-F',
          ...(ignoreCase ? ['-i'] : []),
          ...keys.flatMap((k) => ['-e', k]),
          rev,
          '--',
          ...(paths.length ? paths.map((p) => `:(literal)${p}`) : ['.']),
        ])
      ).toString('utf8');
  } catch {
    // Код 1 — совпадений нет; иной отказ — сверка пропускается тем же путём.
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith(rev + ':')) continue;
    const rest = line.slice(rev.length + 1);
    const at = rest.lastIndexOf(':');
    if (at <= 0) continue;
    const path = rest.slice(0, at);
    const key = rest.slice(at + 1);
    let set = out.get(path);
    if (!set) out.set(path, (set = new Set()));
    set.add(key);
  }
  return out;
}

/**
 * Варианты имени переменной в коде продукта (ревью B-S8): само имя и имя без
 * одного первого сегмента (`APP_DATABASE_URL` → `DATABASE_URL`: префикс
 * настроек). Без учёта регистра (поле `database_url` настроек читает
 * `DATABASE_URL`) ищутся только варианты с `_` (ревью R2-S4): имя из одного
 * слова (`DEBUG`, `PORT`, `TOKEN`) — только точно, иначе `logger.debug` или
 * `port` в любом файле считались бы чтением.
 */
export const settingKeyVariants = (key: string): string[] => {
  // Остаток — сам из двух сегментов и не короче 4: `RABBITMQ_USER` не
  // сводится к общему слову `user`.
  const rest = key.includes('_') ? key.slice(key.indexOf('_') + 1) : '';
  return [key, ...(rest.length >= 4 && rest.includes('_') ? [rest] : [])];
};

/**
 * Переменные `keys`, которые читает код продукта на `rev`: имя целым словом,
 * без учёта регистра или без одного префикса (`settingKeyVariants`).
 */
async function productReadKeys(
  repo: string,
  rev: string,
  keys: readonly string[],
): Promise<Set<string>> {
  return new Set((await productReaders(repo, rev, keys)).keys());
}

/** Файлы кода продукта на `rev`, которые читают переменные `keys` (по переменной, по порядку). */
async function productReaders(
  repo: string,
  rev: string,
  keys: readonly string[],
): Promise<Map<string, string[]>> {
  // Вариант с `_` — без учёта регистра (ключ — нижний регистр), из одного
  // слова — точно.
  const mapped = new Map<string, string[]>();
  const exact = new Map<string, string[]>();
  for (const k of keys)
    for (const v of settingKeyVariants(k)) {
      const [map, key] = v.includes('_') ? [mapped, v.toLowerCase()] : [exact, v];
      map.set(key, [...(map.get(key) ?? []), k]);
    }
  const read = new Map<string, Set<string>>();
  const collect = (
    found: Map<string, Set<string>>,
    lookup: (m: string) => string[] | undefined,
  ) => {
    for (const [path, set] of found)
      if (productCodeFile(path))
        for (const m of set)
          for (const k of lookup(m) ?? []) read.set(k, (read.get(k) ?? new Set()).add(path));
  };
  if (mapped.size)
    collect(await grepKeys(repo, rev, [...mapped.keys()], [], true), (m) =>
      mapped.get(m.toLowerCase()),
    );
  if (exact.size) collect(await grepKeys(repo, rev, [...exact.keys()]), (m) => exact.get(m));
  return new Map([...read].map(([k, paths]) => [k, [...paths].sort()]));
}

/**
 * Пропуски настроек изменений `from..head`: каждая переменная, добавленная
 * в файл-источник, которой нет в месте её семейства (см. начало файла).
 * Любой отказ git — пустой список: сверка ничего не утверждает.
 */
export async function settingMisses(
  repo: string,
  from: string,
  head: string,
  options: {
    /** Защищённые пути политики: не места (alpha.86). */
    protectedPaths?: readonly string[];
    /** Файлы выпуска: файл-читатель находки окружения gates — сперва из них. */
    releaseFiles?: readonly string[];
  } = {},
): Promise<SettingMiss[]> {
  let delta: string[];
  try {
    delta = (await rawGit(repo, ['diff', '--name-only', '-z', '--no-renames', from, head]))
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
  const changed = delta.filter((n) => isEnvExample(n) || isComposeFile(n));
  const misses: SettingMiss[] = [];
  /** Окружение gates без переменной (alpha.86): переменная → источник и места harness. */
  const environment = new Map<string, { source: string; places: Set<string> }>();
  /** Файлы кода продукта, которые читают переменную на head (alpha.85), по запросу. */
  const readCache = new Map<string, string[]>();
  const productReads = async (keys: string[]) => {
    const unknown = keys.filter((k) => !readCache.has(k));
    if (unknown.length) {
      const read = await productReaders(repo, head, unknown);
      for (const k of unknown) readCache.set(k, read.get(k) ?? []);
    }
    return keys.filter((k) => readCache.get(k)?.length);
  };
  for (const source of changed) {
    const [before, after] = await Promise.all([show(repo, from, source), show(repo, head, source)]);
    if (before === undefined || after === undefined) continue;
    const old = settingKeys(source, before)!;
    const now = settingKeys(source, after)!;
    if (old.size < SETTING_FAMILY_MIN) continue;
    if ([...old].filter((k) => now.has(k)).length * 2 < old.size) continue;
    // Только переменные, которые читает код продукта (alpha.85).
    const added = await productReads([...now].filter((k) => !old.has(k)).sort());
    if (!added.length) continue;
    const need = Math.max(SETTING_FAMILY_MIN, Math.ceil(old.size * SETTING_PLACE_SHARE));
    const seen = await grepKeys(repo, from, [...old]);
    const places = [...seen]
      .filter(
        ([path, keys]) =>
          path !== source &&
          !notPlace(path) &&
          // Compose другого окружения — не место compose-источника.
          !(isComposeFile(source) && isComposeFile(path)) &&
          keys.size >= need,
      )
      .map(([path, keys]) => ({ path, matched: keys.size }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (!places.length) continue;
    const present = await grepKeys(
      repo,
      head,
      added,
      places.map((p) => p.path),
    );
    for (const place of places) {
      // Место удалено на head — пропуск.
      if ((await show(repo, head, place.path)) === undefined) continue;
      for (const key of added)
        if (!present.get(place.path)?.has(key)) {
          // Конфигурация harness и защищённый путь (alpha.86): одна находка
          // на переменную, у файла выпуска, который её читает.
          if (guardedSettingPlace(place.path, options.protectedPaths)) {
            const env = environment.get(key) ?? { source, places: new Set<string>() };
            env.places.add(place.path);
            environment.set(key, env);
            continue;
          }
          misses.push({
            key,
            source,
            place: place.path,
            matched: place.matched,
            family: old.size,
          });
        }
    }
  }
  const release = new Set([...(options.releaseFiles ?? []), ...delta]);
  for (const [key, env] of [...environment].sort(([a], [b]) => a.localeCompare(b))) {
    const readers = (readCache.get(key) ?? []).filter(
      (p) => !guardedSettingPlace(p, options.protectedPaths),
    );
    // Файл выпуска, который читает переменную; иначе — первый читатель.
    const reader = readers.find((p) => release.has(p)) ?? readers[0];
    if (!reader) continue;
    const places = [...env.places].sort();
    misses.push({
      key,
      source: env.source,
      place: reader,
      matched: 0,
      family: 0,
      environment: places,
    });
  }
  return misses;
}

/**
 * Настройки, введённые выпуском (alpha.86, решение DR5): имена, которые
 * сверка настроек считает настройками (`settingKeys` примеров окружения и
 * compose из `files`, без переменных оболочки и хоста), есть на `head` и
 * нет в том же файле на `mergeBase`. Файла нет на `head` — без его имён.
 */
export async function releaseSettingKeys(
  repo: string,
  mergeBase: string,
  head: string,
  files: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const file of files.filter((n) => isEnvExample(n) || isComposeFile(n))) {
    const [before, after] = await Promise.all([
      show(repo, mergeBase, file),
      show(repo, head, file),
    ]);
    if (after === undefined) continue;
    const old = before === undefined ? new Set<string>() : (settingKeys(file, before) ?? new Set());
    for (const k of settingKeys(file, after) ?? []) if (!old.has(k)) out.add(k);
  }
  return out;
}

/** Начало текста находки защищённой конфигурации (alpha.86). */
export const PROTECTED_SETTING_TEXT = 'Protected configuration does not provide';

/** Что за места находки защищённой конфигурации. */
const protectedKind = (places: readonly string[]) => {
  const harness = places.filter((p) => harnessConfigPath(p)).length;
  return harness === places.length
    ? 'the gates environment (harness configuration)'
    : harness
      ? 'the harness configuration and protected paths'
      : 'the protected paths';
};

/**
 * Хвост находки защищённой конфигурации при прошедшем полном прогоне gates
 * на head (alpha.86): заметка, не блокирующая, — gates проверяют не все пути.
 */
export const GATES_PASSED_NOTE_TEXT =
  'The full gates passed at head without it, so this is a note, not a blocking finding: confirm that the code that reads it works without it in every environment, not only on the paths the gates cover.';

/** Текст находки защищённой конфигурации с хвостом прошедших gates или без него. */
export const withGatesPassed = (message: string, passed: boolean) => {
  const plain = message.replace(' ' + GATES_PASSED_NOTE_TEXT, '');
  return passed ? plain + ' ' + GATES_PASSED_NOTE_TEXT : plain;
};

/** Текст находки пропуска; источник читает `settingMissSource` при пересверке. */
export const settingMissMessage = (m: SettingMiss) =>
  m.environment
    ? `${PROTECTED_SETTING_TEXT} ${m.key}: ${protectedKind(m.environment)} ${m.environment.join(', ')} ${m.environment.length === 1 ? 'does' : 'do'} not set it. ${m.place} reads ${m.key}, which was added since the previous release round to ${m.source}. The release must work without it, or make it optional with a safe default; the harness configuration and protected paths are not places this release updates. ${SAFE_DEFAULT_TEXT} (Mechanical check by the controller, no model call.)`
    : `Setting ${m.key} was added since the previous release round to ${m.source}, but ${m.place} does not mention it, although that file lists ${m.matched} of the ${m.family} settings ${m.source} had before (a place of the same settings family: environment example, config schema, environment generator or setup doc). Add ${m.key} to ${m.place} too, or drop it from ${m.source}. If the brief forbids changing ${m.place}, do not edit it: avoid the new setting (use the existing configuration), or drop it from ${m.source} and make the code that reads it optional with a safe default. ${SAFE_DEFAULT_TEXT} (Mechanical check by the controller, no model call.)`;

/** Источник из текста находки пропуска (`settingMissMessage`). */
export const settingMissSource = (message: string) =>
  (message.startsWith(PROTECTED_SETTING_TEXT)
    ? /was added since the previous release round to (.+?)\. The release must /
    : /was added since the previous release round to (.+?), but /
  ).exec(message)?.[1];

/** Места защищённой конфигурации из текста её находки; иная находка — undefined. */
export const settingMissEnvironment = (message: string) =>
  message.startsWith(PROTECTED_SETTING_TEXT)
    ? /: (?:the gates environment \(harness configuration\)|the harness configuration and protected paths|the protected paths) (.+?) (?:does|do) not set it\. /
        .exec(message)?.[1]
        ?.split(', ')
        .filter(Boolean)
    : undefined;

/**
 * Прежняя находка пропуска ещё держится: переменная есть в источнике на head
 * и её нет в месте. Место или источник удалены, переменную добавили в место
 * или убрали из источника — закрыта (строка основания); ошибка git —
 * держится (без основания закрывать нельзя).
 */
export async function settingMissOpen(
  repo: string,
  head: string,
  key: string,
  place: string,
  source: string | undefined,
  options: {
    /** Защищённые пути политики (alpha.86): находка о таком месте закрыта. */
    protectedPaths?: readonly string[];
    /** Места находки защищённой конфигурации (`settingMissEnvironment`). */
    environment?: readonly string[];
  } = {},
): Promise<{ open: true } | { open: false; basis: string }> {
  const word = new RegExp(`(?<![A-Za-z0-9_])${key}(?![A-Za-z0-9_])`);
  if (options.environment) {
    // Находка защищённой конфигурации (alpha.86): закрыта, когда выпуск
    // больше не добавляет или не читает переменную, или все её места её дают.
    if (source) {
      const src = await show(repo, head, source);
      const keys = src === undefined ? undefined : settingKeys(source, src);
      if (!keys?.has(key)) return { open: false, basis: `${key} is no longer set in ${source}` };
    }
    if (!(await productReadKeys(repo, head, [key])).has(key))
      return { open: false, basis: `${key} is not read by product code at head` };
    const texts = await Promise.all(options.environment.map((p) => show(repo, head, p)));
    if (texts.every((t) => t === undefined || word.test(t)))
      return { open: false, basis: `the protected configuration provides ${key} at head` };
    return { open: true };
  }
  // Конфигурация harness и защищённый путь — не место (alpha.86):
  // прежняя такая находка закрыта.
  if (guardedSettingPlace(place, options.protectedPaths))
    return {
      open: false,
      basis: `${place} is the harness configuration or a protected path, not a place this release updates`,
    };
  const text = await show(repo, head, place);
  if (text === undefined) return { open: false, basis: `${place} no longer exists at head` };
  if (word.test(text)) return { open: false, basis: `${key} is present in ${place} at head` };
  if (source) {
    const src = await show(repo, head, source);
    const keys = src === undefined ? undefined : settingKeys(source, src);
    if (!keys?.has(key)) return { open: false, basis: `${key} is no longer set in ${source}` };
  }
  // Код продукта её не читает (alpha.85) — закрыта: такая переменная не
  // находка. Закрывает только отсутствие и самого имени, и его вариантов
  // (`settingKeyVariants`): совпал вариант с `_` без учёта регистра или без
  // префикса — чтение, находка остаётся открытой (ревью B-S8, R2-S4).
  if (!(await productReadKeys(repo, head, [key])).has(key))
    return { open: false, basis: `${key} is not read by product code at head` };
  return { open: true };
}
