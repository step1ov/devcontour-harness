import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  DEFAULT_PORT_RANGE,
  type AttemptEnvPolicy,
  type GatewayPolicy,
} from '../contracts/index.ts';
import { processAlive } from './lifecycle.ts';
import { portBusy } from './port-probe.ts';
import { ResourcePool, resourceKey } from './resources.ts';

/**
 * Порты попытки облегчённого режима (alpha.69). Каждое имя из
 * `attemptEnv.ports` получает свободный порт: проба занятости — та же, что
 * у ресурсов-портов (`portBusy`: 127.0.0.1, ::1, 0.0.0.0, ::), аренда — в
 * базе ресурсов машины (общей с DevContour), чтобы параллельные попытки и
 * контуры не взяли один порт. Аренда умершего процесса снимается при
 * следующем выделении; живая — никогда.
 */
export interface AttemptPorts {
  ports: Record<string, number>;
  release(): void;
}

const leaseOf = (port: number) => ({
  id: 'attempt-port',
  kind: 'port' as const,
  value: String(port),
});

export async function allocateAttemptPorts(
  policy: AttemptEnvPolicy | undefined,
  database: string,
  owner: string,
  options: {
    ttlMs?: number;
    busy?: (port: number) => Promise<boolean>;
    /** Порты, которые не выделяются: постоянные ресурсы-порты политики. */
    exclude?: readonly number[];
  } = {},
): Promise<AttemptPorts> {
  const names = policy?.ports ?? [];
  if (!names.length) return { ports: {}, release: () => undefined };
  const range = policy?.portRange ?? DEFAULT_PORT_RANGE;
  const span = range.to - range.from + 1;
  const busy = options.busy ?? portBusy;
  const pool = new ResourcePool(database);
  const token = randomUUID();
  const ports: Record<string, number> = {};
  const taken = new Set<number>(options.exclude ?? []);
  try {
    // Аренды умерших процессов на портах диапазона снимаются: их держатель
    // уже ничего не слушает.
    for (const row of pool.list())
      if (!processAlive(row.pid))
        try {
          const resource = JSON.parse(row.resource) as { kind?: string; value?: string };
          const port = Number(resource.value);
          if (resource.kind === 'port' && port >= range.from && port <= range.to)
            pool.clearAbandoned(row.key, row.token);
        } catch {
          /* чужая или уже снятая аренда */
        }
    const start = randomInt(span);
    let offset = 0;
    for (const name of names) {
      let found: number | undefined;
      for (; offset < span && found === undefined; offset++) {
        const port = range.from + ((start + offset) % span);
        if (taken.has(port) || (await busy(port))) continue;
        if (!pool.tryAcquire([leaseOf(port)], owner, token, options.ttlMs ?? 86_400_000)) continue;
        found = port;
      }
      if (found === undefined)
        throw new Error(
          `Нет свободного порта попытки для ${name} в диапазоне ${range.from}–${range.to}: освободите порты или расширьте attemptEnv.portRange`,
        );
      ports[name] = found;
      taken.add(found);
    }
  } catch (error) {
    pool.release(token);
    pool.close();
    throw error;
  }
  pool.close();
  return {
    ports,
    release() {
      const p = new ResourcePool(database);
      try {
        p.release(token);
      } finally {
        p.close();
      }
    },
  };
}

/** Файл окружения попытки в её каталоге артефактов (`HARNESS_ATTEMPT_ENV_FILE`). */
export const ATTEMPT_ENV_FILE = 'attempt-env.json';
/**
 * Файл окружения репозитория попытки: у репозитория попытки —
 * `attempt-env.json`, у проверяемого потребителя — свой
 * `attempt-env.<репозиторий>.json` (его стек не совпадает со стеком поставщика).
 */
export const attemptEnvFile = (repositoryId: string, own: boolean) =>
  own ? ATTEMPT_ENV_FILE : `attempt-env.${repositoryId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;

/** Ключ аренды порта попытки (для тестов и уборки). */
export const attemptPortKey = (port: number) => resourceKey(leaseOf(port));

/**
 * Имя проекта compose попытки и репозитория: `hx-<репозиторий>-<хеш>` —
 * хеш попытки и репозитория (без обрезки, которая сводила бы разные
 * попытки к одному имени); у проверки потребителя своё имя, отличное от
 * имени поставщика той же попытки. Только [a-z0-9_-].
 */
export function composeProjectName(attemptId: string, repositoryId = '') {
  const slug = repositoryId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
  const hash = createHash('sha256').update(`${attemptId}\0${repositoryId}`).digest('hex');
  return `hx-${slug ? slug + '-' : ''}${hash.slice(0, 12)}`;
}

/** Подставить порты попытки в шаблон `${NAME}`; неизвестное имя — ошибка. */
export function expandPorts(template: string, ports: Record<string, number>) {
  return template.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name: string) => {
    if (!(name in ports))
      throw new Error(
        `Шлюз ссылается на \${${name}}, а такого порта попытки нет (attemptEnv.ports)`,
      );
    return String(ports[name]);
  });
}

/**
 * Тестовые секреты попытки (alpha.72, P9-1): каждое имя из
 * `attemptEnv.secrets`, которому окружение политики (`values`, `secrets`,
 * `inherit` общего окружения и окружения репозитория) значения не даёт,
 * получает случайное значение на эту попытку и этот репозиторий — 32
 * случайных байта в hex, 64 знака (0.1.0-alpha.79, P14a-1: прежние 48 знаков
 * отвергал валидатор ключа imgproxy, которому нужны 64; 64 hex годятся и для
 * паролей, и для ключей всех встреченных форматов). Значения
 * живут только в окружении попытки и её файле: в политику и состояние не
 * пишутся, в журналах маскируются (`ATTEMPT_SECRETS_KEY`).
 */
export function attemptSecrets(
  policy: AttemptEnvPolicy | undefined,
  environments: readonly (
    | {
        inherit: readonly string[];
        values: Record<string, string>;
        secrets: Record<string, string>;
      }
    | undefined
  )[] = [],
): Record<string, string> {
  const provided = new Set(
    environments.flatMap((e) =>
      e ? [...e.inherit, ...Object.keys(e.values), ...Object.keys(e.secrets)] : [],
    ),
  );
  return Object.fromEntries(
    (policy?.secrets ?? [])
      .filter((name) => !provided.has(name))
      .map((name) => [name, randomBytes(ATTEMPT_SECRET_BYTES).toString('hex')]),
  );
}

/** Байт случайного значения тестового секрета попытки (64 hex-знака). */
export const ATTEMPT_SECRET_BYTES = 32;

/** Переменная со списком имён тестовых секретов попытки (маска журналов, receipt). */
export const ATTEMPT_SECRETS_KEY = 'HARNESS_ATTEMPT_SECRETS';

/** Имена тестовых секретов попытки из её окружения (`HARNESS_ATTEMPT_SECRETS`). */
export const attemptSecretNames = (env: NodeJS.ProcessEnv) =>
  (env[ATTEMPT_SECRETS_KEY] ?? '').split(',').filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n));

/**
 * Тестовый секрет попытки, который отверг потребитель (P14a-1, alpha.79):
 * вывод проверки называет переменную, значение которой сгенерировал harness,
 * — `Invalid IMGPROXY_KEY …`, `IMGPROXY_KEY must be 64 hexadecimal
 * characters`. Считается только строка ошибки: строка stderr или строка
 * stdout с признаком ошибки (`Error`, `exception`, `fatal`, `throw`); строка
 * — название теста (TAP `ok`/`not ok`, `✓`/`✗`, `PASS`/`FAIL`, `it(`/`test(`)
 * не считается. Возвращает имена (по порядку `names`), иначе пусто.
 */
export function rejectedAttemptSecrets(
  stderr: string,
  stdout: string,
  names: readonly string[],
): string[] {
  const title = (line: string) =>
    /^\s*(?:not ok|ok)\b|^\s*[✓✔✗✘×√▶►›]|\b(?:PASS|FAIL)\s|^\s*(?:it|test|describe)\(|^\s*#\s/u.test(
      line,
    );
  const errorLine = (line: string) =>
    /\b(?:error|exception|fatal|throw[ns]?)\b|^\s*[A-Z]\w*Error\b/i.test(line);
  const lines = [
    ...stderr.split('\n').filter((l) => !title(l)),
    ...stdout.split('\n').filter((l) => !title(l) && errorLine(l)),
  ];
  // Имя — [A-Z_][A-Z0-9_]* (`attemptSecretNames`): в регулярном выражении оно буквально.
  return names.filter((n) => {
    const re = new RegExp(
      `\\binvalid\\s+[\`'"]?${n}\\b|\\b${n}[\`'"]?\\s*:?\\s+(?:must|should)\\b`,
      'i',
    );
    return lines.some((l) => re.test(l));
  });
}

/** Заметка исполнителю при засчитанном провале, вывод которого называет тестовый секрет. */
export const attemptSecretNote = (names: readonly string[]) =>
  `${names.join(', ')} in the attempt env ${names.length > 1 ? 'are harness-generated values' : 'is a harness-generated value'} (${ATTEMPT_SECRET_BYTES * 2} hex characters)`;

/** Текст остановки ведущему: какой тестовый секрет отвергнут и что делать. */
export const attemptSecretRejectedText = (names: readonly string[]) =>
  `проверка отвергла тестовый секрет попытки ${names.join(', ')}: значение генерирует harness ` +
  `(${ATTEMPT_SECRET_BYTES} случайных байта в hex), а потребителю нужен другой формат — это ` +
  'не дефект кода исполнителя, попытка не засчитана. Ход ведущего: задайте значение в ' +
  'environment политики (values, secrets или inherit) и повторите работу (retry --by lead)';

/**
 * Переменные окружения попытки облегчённого режима: `HARNESS_ATTEMPT_ID`,
 * `COMPOSE_PROJECT_NAME`, порты, шлюз (`HARNESS_GATEWAY_URL` и переменные
 * приложения с адресом шлюза) и тестовые секреты попытки (alpha.72) со
 * списком их имён в `HARNESS_ATTEMPT_SECRETS`.
 */
export function attemptVariables(
  attemptId: string,
  ports: Record<string, number>,
  gateway: GatewayPolicy | undefined,
  repositoryId = '',
  /** Путь файла окружения этого репозитория попытки (`HARNESS_ATTEMPT_ENV_FILE`). */
  envFile?: string,
  /** Тестовые секреты этой попытки и репозитория (`attemptSecrets`). */
  secrets: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {
    HARNESS_ATTEMPT_ID: attemptId,
    ...(envFile ? { HARNESS_ATTEMPT_ENV_FILE: envFile } : {}),
    COMPOSE_PROJECT_NAME: composeProjectName(attemptId, repositoryId),
    ...Object.fromEntries(Object.entries(ports).map(([k, v]) => [k, String(v)])),
    ...secrets,
    ...(Object.keys(secrets).length
      ? { [ATTEMPT_SECRETS_KEY]: Object.keys(secrets).sort().join(',') }
      : {}),
  };
  if (gateway) {
    const url = expandPorts(gateway.url, ports).replace(/\/+$/, '');
    env.HARNESS_GATEWAY_URL = url;
    for (const [name, suffix] of Object.entries(gateway.env)) env[name] = url + suffix;
  }
  // Имена переменных попытки — в receipt окружения: очистка в новом
  // процессе получает то же имя проекта compose и те же порты.
  env[ATTEMPT_ENV_KEYS] = [...Object.keys(env), ATTEMPT_ENV_KEYS].join(',');
  return env;
}

/** Переменная со списком имён переменных попытки (для receipt и очистки). */
export const ATTEMPT_ENV_KEYS = 'HARNESS_ATTEMPT_ENV_KEYS';
