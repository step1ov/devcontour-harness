// Проверка модели compose до smoke (alpha.68, P6-16): Docker не публикует
// порты контейнера, подключённого только к сетям `internal: true`, — порты на
// 127.0.0.1 недоступны, smoke падает на готовности без явной причины.
// `doctor` находит файлы compose, которые называют шаги lifecycle политики
// (`docker|podman compose -f <file>`, `docker-compose -f`, мост
// `compose-bridge.mjs --compose <file>` с его умолчанием, `harness
// env-up|env-down --file <file>`), и проверяет их.
//
// Сборка образов на каждый прогон (alpha.86): у каждой попытки и каждого
// прогона gates своё имя проекта compose, поэтому сервис с `build:` без
// `image:` собирается заново при каждом подъёме, а шаг `compose build` или
// `up --build` в setup/ready — тем более. Это минуты на прогон, зависимость
// от реестра пакетов и образы `hx-*` на диске. `doctor` предупреждает
// (`compose-build-per-run`), отказа нет: файл compose — файл проекта.
//
// Зависимости YAML в пакете нет: файл читается консервативным разбором
// блочного подмножества YAML (отображения, последовательности, скаляры,
// простые `[a, b]` и `{k: v}`, якоря `&a`, ссылки `*a` и слияние `<<: *a`).
// Теги, несколько документов, табуляция и прочее вне подмножества — итог
// `unknown` (проверка пропущена, строка в notes), а не догадка: ошибку
// называем только по тому, что разобрали точно.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { ExecutionPolicy } from '../contracts/index.ts';

/** Наибольший размер файла compose, который проверяется. */
const MAX_BYTES = 1024 * 1024;
/** Умолчание моста compose примера (`--compose`). */
const BRIDGE_DEFAULT = '.harness/compose.acceptance.yml';
const BRIDGE = /(^|[/\\])compose-bridge\.mjs$/;
/** Файлы compose по умолчанию, если команда compose не называет `-f`. */
const COMPOSE_DEFAULTS = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
];

type Yaml = string | null | Yaml[] | { [key: string]: Yaml };

class Unsupported extends Error {}

interface Line {
  indent: number;
  text: string;
  no: number;
}

/** Строка без комментария `#` вне кавычек; без хвостовых пробелов. */
function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"') i++;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function linesOf(source: string): Line[] {
  const out: Line[] = [];
  let started = false;
  source.split(/\r?\n/).forEach((raw, index) => {
    const lead = /^[ \t]*/.exec(raw)![0];
    const body = raw.slice(lead.length);
    if (!body || body.startsWith('#')) return;
    if (lead.includes('\t')) throw new Unsupported(`табуляция в отступе (строка ${index + 1})`);
    if (lead.length === 0 && /^(---|\.\.\.)(\s|$)/.test(body)) {
      if (started) throw new Unsupported('несколько документов YAML');
      return;
    }
    if (lead.length === 0 && body.startsWith('%')) throw new Unsupported('директива YAML');
    started = true;
    out.push({ indent: lead.length, text: body, no: index + 1 });
  });
  return out;
}

/** Ключ и остаток строки отображения (`key: value`, `key:`); не отображение — undefined. */
function splitKey(text: string): { key: string; rest: string } | undefined {
  if (text.startsWith('? ')) throw new Unsupported('сложный ключ YAML');
  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(\s|$)/.exec(text);
  if (quoted)
    return { key: scalar(quoted[1]!), rest: stripComment(text.slice(quoted[0].length)).trim() };
  const m = /^([^\s"'{[\]#&*!|>%@`][^:#]*?)\s*:(\s|$)/.exec(text);
  if (!m) return undefined;
  return { key: m[1]!, rest: stripComment(text.slice(m[0].length)).trim() };
}

function scalar(v: string): string {
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2)
    return v.slice(1, -1).replace(/\\(.)/g, '$1');
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
    return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** Элементы потока `a, b` верхнего уровня; вложенный поток — вне подмножества. */
function flowItems(inner: string): string[] {
  if (/[[\]{}]/.test(inner.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '')))
    throw new Unsupported('вложенный поток YAML');
  const out: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"') i++;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ',') {
      out.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  out.push(inner.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Якоря разбираемого документа (`&name`) — для ссылок `*name` и `<<: *name`. */
let anchors = new Map<string, Yaml>();
const ANCHOR = /^&([A-Za-z0-9_.-]+)(?:\s+|$)/;

function inline(value: string): Yaml {
  const v = stripComment(value).trim();
  if (!v || v === '~' || v === 'null') return null;
  const alias = /^\*([A-Za-z0-9_.-]+)$/.exec(v);
  if (alias) {
    if (!anchors.has(alias[1]!)) throw new Unsupported(`ссылка на неизвестный якорь *${alias[1]}`);
    return anchors.get(alias[1]!)!;
  }
  const anchor = ANCHOR.exec(v);
  if (anchor) {
    const anchored = inline(v.slice(anchor[0].length));
    anchors.set(anchor[1]!, anchored);
    return anchored;
  }
  if (/^[&*!]/.test(v)) throw new Unsupported('якорь, ссылка или тег YAML');
  if (v.startsWith('[')) {
    if (!v.endsWith(']')) throw new Unsupported('многострочный поток YAML');
    return flowItems(v.slice(1, -1)).map((x) => inline(x));
  }
  if (v.startsWith('{')) {
    if (!v.endsWith('}')) throw new Unsupported('многострочный поток YAML');
    const out: Record<string, Yaml> = {};
    for (const item of flowItems(v.slice(1, -1))) {
      const kv = splitKey(item) ?? (/^[^:]+$/.test(item) ? { key: item, rest: '' } : undefined);
      if (!kv) throw new Unsupported('поток YAML');
      out[scalar(kv.key)] = inline(kv.rest);
    }
    return out;
  }
  return scalar(v);
}

/** Разбор блока строк с отступом `indent` начиная с `i`. */
function block(lines: Line[], i: number, indent: number): [Yaml, number] {
  const first = lines[i];
  if (!first || first.indent < indent) return [null, i];
  return first.text === '-' || first.text.startsWith('- ')
    ? sequence(lines, i, first.indent)
    : mapping(lines, i, first.indent);
}

/** Значение после `key:` без значения в строке: вложенный блок или ничего. */
function nested(lines: Line[], i: number, indent: number): [Yaml, number] {
  const next = lines[i];
  if (!next) return [null, i];
  if (next.indent > indent) return block(lines, i, next.indent);
  // Последовательность на том же отступе, что ключ (`ports:\n- "80:80"`).
  if (next.indent === indent && (next.text === '-' || next.text.startsWith('- ')))
    return sequence(lines, i, indent);
  return [null, i];
}

/** Строки блочного скаляра (`|`, `>`) — пропускаются: их отступ больше ключа. */
function skipBlockScalar(lines: Line[], i: number, indent: number): number {
  while (lines[i] && lines[i]!.indent > indent) i++;
  return i;
}

function value(lines: Line[], i: number, indent: number, rest: string): [Yaml, number] {
  const anchor = ANCHOR.exec(rest);
  if (anchor) {
    const [v, next] = value(lines, i, indent, rest.slice(anchor[0].length).trim());
    anchors.set(anchor[1]!, v);
    return [v, next];
  }
  if (rest === '') return nested(lines, i, indent);
  if (/^[|>][0-9+-]*$/.test(rest)) return ['', skipBlockScalar(lines, i, indent)];
  return [inline(rest), i];
}

function mapping(lines: Line[], i: number, indent: number): [Yaml, number] {
  const out: Record<string, Yaml> = {};
  // Слияние ключей (`<<: *a` или `<<: [*a, *b]`): явные ключи отображения
  // сильнее, из ранних источников — сильнее поздних.
  const merged: Record<string, Yaml>[] = [];
  while (lines[i] && lines[i]!.indent === indent) {
    const line = lines[i]!;
    if (line.text === '-' || line.text.startsWith('- ')) break;
    const kv = splitKey(line.text);
    if (!kv) throw new Unsupported(`строка ${line.no} — не ключ отображения`);
    const [v, next] = value(lines, i + 1, indent, kv.rest);
    if (kv.key === '<<') {
      const sources = Array.isArray(v) ? v : [v];
      if (!sources.every(isMap)) throw new Unsupported('слияние ключей YAML не с отображением');
      merged.push(...(sources as Record<string, Yaml>[]));
    } else out[scalar(kv.key)] = v;
    i = next;
  }
  for (const source of merged)
    for (const [k, v] of Object.entries(source)) if (!(k in out)) out[k] = v;
  if (lines[i] && lines[i]!.indent > indent)
    throw new Unsupported(`строка ${lines[i]!.no} — неожиданный отступ`);
  return [out, i];
}

function sequence(lines: Line[], i: number, indent: number): [Yaml, number] {
  const out: Yaml[] = [];
  while (lines[i] && lines[i]!.indent === indent) {
    const line = lines[i]!;
    if (!(line.text === '-' || line.text.startsWith('- '))) break;
    const rest = line.text.slice(1).trimStart();
    const offset = line.text.length - rest.length;
    if (!rest || rest.startsWith('#')) {
      const [v, next] = nested(lines, i + 1, indent);
      out.push(v);
      i = next;
      continue;
    }
    if (splitKey(rest)) {
      // Отображение в элементе: первая пара — в строке элемента, остальные — с её отступом.
      const inner = indent + offset;
      const copy = [...lines];
      copy[i] = { indent: inner, text: rest, no: line.no };
      const [v, next] = mapping(copy, i, inner);
      out.push(v);
      i = next;
      continue;
    }
    out.push(inline(rest));
    i++;
  }
  return [out, i];
}

/** Документ YAML блочного подмножества; вне подмножества — `Unsupported`. */
export function parseComposeYaml(source: string): Yaml {
  const lines = linesOf(source);
  if (!lines.length) return null;
  anchors = new Map();
  try {
    const [doc, end] = block(lines, 0, lines[0]!.indent);
    if (end < lines.length) throw new Unsupported(`строка ${lines[end]!.no} — не разобрана`);
    return doc;
  } finally {
    anchors = new Map();
  }
}

const isMap = (v: Yaml | undefined): v is { [key: string]: Yaml } =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const truthy = (v: Yaml | undefined) => typeof v === 'string' && /^(true|yes|on)$/i.test(v.trim());

export interface ComposeFileCheck {
  /** Путь файла относительно каталога политики (или абсолютный вне его). */
  file: string;
  /** Сервисы, которые публикуют порты, а подключены только к internal-сетям. */
  internalOnly: string[];
  /** Файл не разобран: проверка пропущена с причиной. */
  unknown?: string;
}

/** Проверка одного файла compose. */
export function checkComposeFile(path: string, shown = path): ComposeFileCheck {
  let doc: Yaml;
  try {
    if (statSync(path).size > MAX_BYTES)
      return { file: shown, internalOnly: [], unknown: 'файл больше 1 МБ' };
    doc = parseComposeYaml(readFileSync(path, 'utf8'));
  } catch (error) {
    return {
      file: shown,
      internalOnly: [],
      unknown:
        error instanceof Unsupported
          ? `формат вне разбираемого подмножества YAML: ${error.message}`
          : `не прочитан: ${(error as Error).message}`,
    };
  }
  if (!isMap(doc) || !isMap(doc.services)) return { file: shown, internalOnly: [] };
  const networks = isMap(doc.networks) ? doc.networks : {};
  const internal = (name: string) => {
    const n = networks[name];
    return isMap(n) && truthy(n.internal);
  };
  const internalOnly: string[] = [];
  for (const [name, service] of Object.entries(doc.services)) {
    if (!isMap(service) || service.network_mode !== undefined) continue;
    const ports = service.ports;
    if (!Array.isArray(ports) || !ports.length) continue;
    const joined = service.networks;
    const names = Array.isArray(joined)
      ? joined.filter((n): n is string => typeof n === 'string')
      : isMap(joined)
        ? Object.keys(joined)
        : joined === undefined || joined === null
          ? ['default']
          : [];
    if (names.length && names.every(internal)) internalOnly.push(name);
  }
  return { file: shown, internalOnly };
}

/** Значение флага команды: `-f x`, `-f=x`, `--file x`, `--file=x`. */
function flagValues(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    for (const n of names) {
      if (a === n && args[i + 1] !== undefined) out.push(args[++i]!);
      else if (a.startsWith(n + '=')) out.push(a.slice(n.length + 1));
    }
  }
  return out;
}

/**
 * Позиция вызова harness в команде шага: `harness`, путь к
 * его исполняемому файлу (`…/.bin/harness`), `npx harness`, `npx
 * devcontour-harness[@версия]` или `node …/devcontour-harness/…/cli.js`;
 * нет — -1.
 */
function harnessAt(command: readonly string[]): number {
  return command.findIndex(
    (a) =>
      /^(?:devcontour-)?harness(?:@[^\s/]*)?$/.test(basename(a)) ||
      /(?:^|[/\\])devcontour-harness(?:[/\\].*)?[/\\]cli\.(?:m?js|ts)$/.test(a),
  );
}

/** Команда — вызов compose: `docker|podman compose …` или `docker-compose|podman-compose …`; хвост после него. */
function composeArgs(command: readonly string[]): readonly string[] | undefined {
  const head = basename(command[0] ?? '');
  if (head === 'docker-compose' || head === 'podman-compose') return command.slice(1);
  if (head === 'docker' || head === 'podman') {
    const at = command.indexOf('compose');
    return at > 0 ? command.slice(at + 1) : undefined;
  }
  return undefined;
}

/** Флаги compose со значением перед подкомандой. */
const COMPOSE_VALUE_FLAGS = new Set([
  '-f',
  '--file',
  '-p',
  '--project-name',
  '--profile',
  '--env-file',
  '--project-directory',
  '--ansi',
  '--progress',
  '--parallel',
]);

/** Подкоманда compose (`build`, `up`, …) и её аргументы; глобальные флаги пропускаются. */
function composeSubcommand(args: readonly string[]): { name: string; rest: readonly string[] } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (COMPOSE_VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return { name: a, rest: args.slice(i + 1) };
  }
  return { name: '', rest: [] };
}

/**
 * Шаг — `harness env-up|env-down` (alpha.88): harness сам запускает compose
 * с `-p <проект прогона>`, так что `name:` верхнего уровня файла не действует.
 */
export function harnessEnvCommand(command: readonly string[]): boolean {
  const h = harnessAt(command);
  return h >= 0 && command.slice(h + 1).some((a) => a === 'env-up' || a === 'env-down');
}

/**
 * Файлы compose, которые называет команда шага (относительно `cwd`).
 * `exists` — есть ли файл (умолчания compose); по умолчанию — на диске.
 */
export function composeFilesOfCommand(
  command: readonly string[],
  cwd: string,
  exists: (path: string) => boolean = existsSync,
): string[] {
  const head = basename(command[0] ?? '');
  const at = (f: string) => (isAbsolute(f) ? f : resolve(cwd, f));
  const defaults = () => {
    const found = COMPOSE_DEFAULTS.map(at).find((f) => exists(f));
    return found ? [found] : [];
  };
  // `harness env-up|env-down [--file <file>]` (alpha.70): один файл или
  // умолчание compose; harness — любым путём к его исполняемому файлу.
  if (harnessEnvCommand(command)) {
    const h = harnessAt(command);
    const named = flagValues(command.slice(h + 1), ['--file']);
    return named.length ? named.map(at) : defaults();
  }
  if (head === 'node' && command.slice(1).some((a) => BRIDGE.test(a))) {
    const named = flagValues(command, ['--compose']);
    return (named.length ? named : [BRIDGE_DEFAULT]).map(at);
  }
  const args = composeArgs(command);
  if (!args) return [];
  const named = flagValues(args, ['-f', '--file']);
  if (named.length) return named.map(at);
  return defaults();
}

/**
 * Шаг compose сам собирает образы: подкоманда `build` или `up --build`
 * (по подкоманде, не по подстроке — `--profile build up` не
 * сборка).
 */
function buildsImages(command: readonly string[]): boolean {
  const args = composeArgs(command);
  if (!args) return false;
  const { name, rest } = composeSubcommand(args);
  return name === 'build' || (name === 'up' && rest.includes('--build'));
}

/** Сервисы файла compose, которые собираются из исходников без своего образа (`build:` без `image:`). */
export function buildOnlyServices(path: string): string[] {
  try {
    if (statSync(path).size > MAX_BYTES) return [];
    const doc = parseComposeYaml(readFileSync(path, 'utf8'));
    if (!isMap(doc) || !isMap(doc.services)) return [];
    return Object.entries(doc.services)
      .filter(([, s]) => isMap(s) && s.build !== undefined && s.build !== null && !s.image)
      .map(([name]) => name);
  } catch {
    return [];
  }
}

/** Совет `compose-build-per-run`: как обойтись без сборки образов на каждый прогон. */
export const COMPOSE_BUILD_PER_RUN_ADVICE =
  'у каждой попытки и каждого прогона gates своё имя проекта compose, поэтому образы собираются заново при каждом прогоне (минуты на прогон, зависимость от реестра пакетов, образы hx-* на диске). Предпочтительно: продукт запускается из сборки дерева проверки на хосте (gates сборки уже её делают), а compose поднимает только внешние сервисы из готовых образов (image: с тегом, скачанных или собранных один раз при настройке); собирать образы продукта — только в одном gate, когда выпуск меняет сами образы (Dockerfile, файлы выкладки)';

/**
 * Шаги setup/ready lifecycle, которые собирают образы на каждый прогон:
 * шаг `compose build` / `up --build` или файл compose шага с сервисами
 * `build:` без `image:`. Строки предупреждений `doctor`, без повторов.
 */
export function composeBuildWarnings(policy: ExecutionPolicy, baseDir: string): string[] {
  const out = new Set<string>();
  const shown = (path: string) => {
    const rel = relative(baseDir, path);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
  };
  const scan = (cwd: string, l: ExecutionPolicy['lifecycle']) => {
    for (const step of l ? [...(l.setup ?? []), ...(l.ready ?? [])] : []) {
      const files = composeFilesOfCommand(step.command, cwd).filter(
        (f) => !/\$\{|\$[A-Za-z_]/.test(f) && existsSync(f),
      );
      if (buildsImages(step.command))
        out.add(
          `compose-build-per-run шаг ${step.id}: ${step.command.join(' ').slice(0, 200)} собирает образы при каждом подъёме стека — ${COMPOSE_BUILD_PER_RUN_ADVICE}`,
        );
      for (const f of files) {
        const services = buildOnlyServices(f);
        if (services.length)
          out.add(
            `compose-build-per-run ${shown(f)}: сервисы ${services.join(', ')} собираются из исходников (build: без image:) — ${COMPOSE_BUILD_PER_RUN_ADVICE}`,
          );
      }
    }
  };
  // Шаги lifecycle репозитория (свой или общий lifecycle политики) идут в
  // его checkout; рабочего пространства — от каталога политики.
  scan(baseDir, policy.workspaceLifecycle);
  for (const r of policy.repositories)
    scan(isAbsolute(r.path) ? r.path : resolve(baseDir, r.path), r.lifecycle ?? policy.lifecycle);
  return [...out];
}

/**
 * Файлы compose шагов lifecycle политики (репозиториев — от каталога
 * репозитория, рабочего пространства — от каталога политики), которые есть
 * на диске; без повторов.
 */
export function composeFilesOf(policy: ExecutionPolicy, baseDir: string): string[] {
  const out = new Set<string>();
  const steps = (l: ExecutionPolicy['lifecycle']) =>
    l ? [...(l.setup ?? []), ...(l.ready ?? []), ...l.teardown] : [];
  const add = (cwd: string, l: ExecutionPolicy['lifecycle']) => {
    for (const s of steps(l))
      for (const f of composeFilesOfCommand(s.command, cwd))
        if (!/\$\{|\$[A-Za-z_]/.test(f) && existsSync(f)) out.add(f);
  };
  // Общий lifecycle политики — и от каталога политики (как прежде), и в
  // checkout каждого репозитория без своего lifecycle: там его шаги идут.
  add(baseDir, policy.lifecycle);
  add(baseDir, policy.workspaceLifecycle);
  for (const r of policy.repositories)
    add(isAbsolute(r.path) ? r.path : resolve(baseDir, r.path), r.lifecycle ?? policy.lifecycle);
  return [...out];
}

/**
 * Проверка файлов compose политики для `doctor`: `problems` — сервисы с
 * опубликованными портами только во внутренних сетях, `notes` — файлы, разбор
 * которых пропущен.
 */
export function composeChecks(
  policy: ExecutionPolicy,
  baseDir: string,
): { problems: string[]; notes: string[] } {
  const problems: string[] = [];
  const notes: string[] = [];
  for (const path of composeFilesOf(policy, baseDir)) {
    const rel = relative(baseDir, path);
    const shown = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
    const check = checkComposeFile(path, shown);
    if (check.unknown)
      notes.push(`compose-check ${shown}: ${check.unknown} — проверка внутренних сетей пропущена`);
    // Параллельные стеки (alpha.69): healthcheck RabbitMQ через
    // rabbitmq-diagnostics без ожидания файла cookie Erlang гоняется со
    // стартом брокера — совет, а не отказ: compose — файл проекта.
    try {
      const text = readFileSync(path, 'utf8');
      if (/rabbitmq-diagnostics/.test(text) && !/erlang\.cookie/.test(text))
        notes.push(
          `compose-rabbitmq-cookie ${shown}: healthcheck вызывает rabbitmq-diagnostics без проверки файла .erlang.cookie — под параллельными стеками попыток он падает раньше старта брокера; добавьте в проверку условие на cookie (например test -s /var/lib/rabbitmq/.erlang.cookie && rabbitmq-diagnostics -q ping)`,
        );
    } catch {
      /* файл уже разобран выше; отказ чтения назван там */
    }
    for (const name of check.internalOnly)
      problems.push(
        `compose-internal-ports ${shown}: Сервис ${name} публикует порты, но подключён только к внутренним сетям (internal: true): Docker не публикует такие порты — они будут недоступны на 127.0.0.1. Подключите сервис и к обычной сети или публикуйте порт через шлюз в обычной сети`,
      );
  }
  return { problems, notes };
}

/** Файлы compose по умолчанию и их дополнения (`override`), которые compose читает сам. */
export const COMPOSE_DEFAULT_FILES = [
  ...COMPOSE_DEFAULTS,
  'compose.override.yaml',
  'compose.override.yml',
  'docker-compose.override.yml',
  'docker-compose.override.yaml',
];

/** Шаг называет имя проекта compose сам (`-p`, `--project-name`): стек общий у всех прогонов. */
export function composeFixedProject(command: readonly string[]): boolean {
  const args = composeArgs(command);
  return (
    !!args &&
    args.some((a) => a === '-p' || a === '--project-name' || a.startsWith('--project-name='))
  );
}

/**
 * Что в файле compose делит стек или порты хоста между одновременными
 * прогонами: имя проекта верхнего уровня (`name:`),
 * `container_name:` службы, порт хоста числом (или переменной вне `ports` —
 * переменных портов попытки, которые harness выделяет на прогон). Файл вне
 * разбираемого подмножества YAML — тоже причина: судить не по чему.
 */
export function composeSharedParts(
  shown: string,
  text: string,
  ports: ReadonlySet<string>,
  /**
   * Файл поднимают только шаги `harness env-up` (alpha.88, P22c-1): их `-p`
   * перекрывает `name:` верхнего уровня — он не общий у прогонов.
   */
  options: { projectOverridden?: boolean } = {},
): string[] {
  let doc: Yaml;
  try {
    doc = parseComposeYaml(text);
  } catch (error) {
    return [`${shown}: не разобран (${(error as Error).message.slice(0, 200)})`];
  }
  if (!isMap(doc)) return [];
  const out: string[] = [];
  if (!options.projectOverridden && typeof doc.name === 'string' && doc.name.trim())
    out.push(`${shown}: name: ${doc.name}`);
  /** Порт хоста: пусто — эфемерный; переменная порта попытки — свой у прогона. */
  const fixed = (host: string) => {
    const h = host.trim();
    if (!h) return false;
    const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)/.exec(h);
    if (v) return !ports.has(v[1]!);
    return true;
  };
  if (isMap(doc.services))
    for (const [name, service] of Object.entries(doc.services)) {
      if (!isMap(service)) continue;
      if (service.container_name !== undefined && service.container_name !== null)
        out.push(`${shown}: services.${name}.container_name`);
      if (!Array.isArray(service.ports)) continue;
      for (const p of service.ports) {
        let host = '';
        if (typeof p === 'string') {
          // `[ip:]host:container[/proto]`; одно число — порт контейнера, хост эфемерный.
          const spec = p.replace(/\/[a-z]+$/i, '');
          const parts = spec.split(/:(?![^{]*\})/);
          host = parts.length === 2 ? parts[0]! : parts.length >= 3 ? parts[1]! : '';
        } else if (isMap(p) && typeof p.published === 'string') host = p.published;
        if (fixed(host)) {
          out.push(`${shown}: services.${name}.ports ${typeof p === 'string' ? p : host}`);
          break;
        }
      }
    }
  return out;
}

/** Образ сервиса файла compose (alpha.87, `acceptance-image-local-only`). */
export interface ComposeServiceImage {
  service: string;
  /** `image:` как записан (с переменными); нет — сервис без образа. */
  image?: string;
  /** У сервиса есть `build:`: образ собирает этот файл. */
  built: boolean;
  /** Рецепт сборки образа из поля расширения `x-harness-recipe` сервиса. */
  recipe?: string;
}

/** Сервисы файла compose с их `image:`, признаком `build:` и `x-harness-recipe`; файл не разобран — пусто. */
export function composeServiceImages(path: string): ComposeServiceImage[] {
  try {
    if (statSync(path).size > MAX_BYTES) return [];
    const doc = parseComposeYaml(readFileSync(path, 'utf8'));
    if (!isMap(doc) || !isMap(doc.services)) return [];
    return Object.entries(doc.services).flatMap(([service, s]) =>
      isMap(s)
        ? [
            {
              service,
              ...(typeof s.image === 'string' && s.image.trim() ? { image: s.image.trim() } : {}),
              built: s.build !== undefined && s.build !== null,
              ...(typeof s['x-harness-recipe'] === 'string' && s['x-harness-recipe'].trim()
                ? { recipe: s['x-harness-recipe'].trim() }
                : {}),
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}
