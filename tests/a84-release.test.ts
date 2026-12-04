/**
 * 0.1.0-alpha.84, раунд ревью выпуска: слияние находок двух первых проходов
 * по месту (тот же путь, строки рядом, общие слова) и механическая
 * сверка настроек раунда 2+ (семейство мест выводится из существующих
 * переменных). Интеграция с `review-release` — в review-release.test.ts.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { digestOf, type ReviewResult } from '../src/contracts/index.ts';
import {
  controllerFinding,
  mergeFirstPassFindings,
  sameDefect,
} from '../src/control/review-code.ts';
import {
  isComposeFile,
  isEnvExample,
  productCodeFile,
  settingKeys,
  settingMissMessage,
  settingMissOpen,
  settingMissSource,
  settingKeyVariants,
  settingMisses,
} from '../src/control/setting-check.ts';

type Finding = ReviewResult['findings'][number];
const f = (over: Partial<Finding>): Finding => ({
  severity: 'blocking',
  message: 'm',
  path: null,
  line: null,
  rule: null,
  consequence: null,
  evidence: null,
  reproduction: null,
  ...over,
});

test('alpha.84 B3: тот же путь, строки в пределах 3 и общие слова — одна находка; оба текста и оба правила', () => {
  // Первый проход — абзац, второй — заголовок в одну фразу: похожесть слов
  // низкая, место то же.
  const paragraph =
    'The shared page helper now always starts the full service stack, so the quick unit suite cannot run on a machine without containers, which contradicts the setup guide.';
  const title = 'Quick suite needs containers now.';
  const { all, added } = mergeFirstPassFindings(
    's',
    [
      f({
        path: 'web/test/helpers/page.mjs',
        line: 17,
        rule: 'test-rigor',
        message: paragraph,
      }),
    ],
    [f({ path: './web/test/helpers/page.mjs', line: 19, rule: 'fast-suite', message: title })],
  );
  assert.equal(all.length, 1);
  assert.equal(added, 0);
  assert.equal(all[0]!.message, `${paragraph}\nAlso reported by the other pass: ${title}`);
  assert.equal(all[0]!.rule, 'test-rigor + fast-suite');
  // То же правило у обоих — одно правило, не повтор.
  const same = mergeFirstPassFindings(
    's',
    [f({ path: 'a.ts', line: 3, rule: 'Unique', message: 'second insert fails' })],
    [f({ path: 'a.ts', line: 3, rule: 'unique', message: 'insert conflicts' })],
  );
  assert.equal(same.all[0]!.rule, 'Unique');
});

test('alpha.84 review (D7): короткий заголовок и абзац об одном дефекте сливаются; разные дефекты одного места — нет', () => {
  const title = 'Plain HTTP site tests now unconditionally require the acceptance environment.';
  const paragraph =
    'web/test/html.mjs now throws when ACCEPTANCE_BASE_URL is unset, so the plain tests that only render static pages require the acceptance environment as well; a developer without the stack can no longer run them, contrary to the setup guide.';
  const merged = mergeFirstPassFindings(
    's',
    [f({ path: 'web/test/html.mjs', line: 12, rule: 'test-environment', message: paragraph })],
    [f({ path: 'web/test/html.mjs', line: 14, rule: 'fast-suite', message: title })],
  );
  assert.equal(merged.all.length, 1);
  assert.equal(merged.added, 0);
  // Похожие правила при немногих общих словах — тоже один дефект.
  assert.equal(
    sameDefect(
      's',
      f({
        path: 'a.ts',
        line: 5,
        rule: 'unique-constraint',
        message: 'settings row insert fails on rerun of the setup script',
      }),
      f({ path: 'a.ts', line: 6, rule: 'unique constraint', message: 'duplicate key on settings' }),
    ),
    true,
  );
  // Без общих слов — разные дефекты при любом правиле.
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 5, rule: 'security', message: 'token logged to console' }),
      f({ path: 'a.ts', line: 5, rule: 'security', message: 'CSRF check missing on form' }),
    ),
    false,
  );
  // Общие только служебные слова («the», «is», «not», «when») — тоже разные.
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 5, rule: 'security', message: 'the token is logged to the console' }),
      f({
        path: 'a.ts',
        line: 6,
        rule: 'security',
        message: 'the CSRF check is missing on the form',
      }),
    ),
    false,
  );
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 5, message: 'Token is not validated when the header is missing' }),
      f({ path: 'a.ts', line: 6, message: 'Response body is not closed when the request fails' }),
    ),
    false,
  );
});

test('alpha.84 B3: защита от лишнего слияния — другой путь, строки дальше 3, находка без строки с находкой со строкой', () => {
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 10, message: 'x' }),
      f({ path: 'b.ts', line: 10, message: 'x y' }),
    ),
    false,
    'другой путь',
  );
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 10, message: 'insert fails' }),
      f({ path: 'a.ts', line: 14, message: 'insert conflicts' }),
    ),
    false,
    'строки дальше 3',
  );
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 10, message: 'insert fails' }),
      f({ path: 'a.ts', line: 13, message: 'insert conflicts' }),
    ),
    true,
    'ровно 3',
  );
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', rule: 'r', message: 'token logged to console' }),
      f({ path: 'a.ts', rule: 'r', line: 2, message: 'CSRF check missing' }),
    ),
    false,
    'без строки — правило по месту не действует, нужен похожий текст',
  );
  assert.equal(
    sameDefect('s', f({ message: 'x', line: 3 }), f({ message: 'y', line: 3 })),
    false,
    'без пути — не место',
  );
});

/** Git-репозиторий с коммитами; удаляется только каталог, созданный здесь. */
function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a84-settings-')));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (files: Record<string, string | null>) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) git('rm', '-q', file);
      else {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
    }
    git('add', '-A');
    git('commit', '-qm', 'c', '--allow-empty');
    return git('rev-parse', 'HEAD');
  };
  return { root, commit, done: () => rmSync(root, { recursive: true, force: true }) };
}

const KEYS = ['API_URL', 'MEDIA_URL', 'SESSION_TTL', 'UPLOAD_LIMIT', 'QUEUE_URL'];
const env = (keys: string[]) => keys.map((k) => `${k}=x`).join('\n') + '\n';

test('alpha.84 B4: имена источников и переменные источника', () => {
  for (const p of [
    '.env.example',
    'apps/a/env.example',
    'console.env.example',
    '.env.production.example',
  ])
    assert.ok(isEnvExample(p), p);
  for (const p of ['.env', 'env.ts', 'example.env', 'README.md']) assert.ok(!isEnvExample(p), p);
  for (const p of ['compose.yml', 'docker-compose.prod.yaml', 'deploy/compose.yaml'])
    assert.ok(isComposeFile(p), p);
  assert.deepEqual(
    [
      ...settingKeys(
        '.env.example',
        '# OPTIONAL_KEY=1\nexport API_URL=x\nlower=1\n# NOTE: text\nX=1\n',
      )!,
    ],
    ['OPTIONAL_KEY', 'API_URL'],
  );
  assert.deepEqual(
    [
      ...settingKeys(
        'compose.yml',
        'services:\n  api:\n    environment:\n      - API_URL=${API_URL}\n      - PLAIN_PORT=8080\n      - PASSED_THROUGH\n      MEDIA_URL: ${MEDIA_URL:-http://m}\n      LITERAL: $${NOT_ENV}\n      BARE_MAP:\n',
      )!,
    ].sort(),
    ['API_URL', 'BARE_MAP', 'PASSED_THROUGH'],
    'жёстко заданные значения, подстановки по умолчанию и $${} — не переменные окружения',
  );
  assert.equal(settingKeys('src/env.ts', 'API_URL'), undefined);
});

test('alpha.84 B4: добавленная переменная — пропуск в каждом месте семейства (≥ 80 % прежних переменных); не места — не находки', async () => {
  const r = repo();
  try {
    const from = r.commit({
      'apps/console/.env.example': env(KEYS),
      'apps/console/env.example': env(KEYS),
      // Генератор окружения: все 5 — место.
      'scripts/worktrees/environment.mjs': `export const consoleApp = { ${KEYS.map((k) => `${k}: 1`).join(', ')} };\n`,
      // 4 из 5 = 80 % — место.
      'docs/setup.md': KEYS.slice(0, 4).join(', ') + '\n',
      // 3 из 5 — не место.
      'README.md': KEYS.slice(0, 3).join(', ') + '\n',
      // Тест со всеми переменными — не место.
      'apps/console/test/env.test.ts': KEYS.join('\n') + '\n',
      'apps/console/src/env.spec.ts': KEYS.join('\n') + '\n',
      // Семейство меньше 4 переменных — не выводится.
      'apps/tiny/.env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY']),
      'apps/tiny/env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY']),
    });
    const head = r.commit({
      'apps/console/.env.example': env([...KEYS, 'INTERNAL_API_URL']),
      'apps/console/env.example': env([...KEYS, 'INTERNAL_API_URL']),
      'docs/setup.md': KEYS.slice(0, 4).join(', ') + ', INTERNAL_API_URL\n',
      'apps/tiny/.env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY', 'THREE_KEY']),
      // alpha.85: настройку читает код продукта — иначе она не находка.
      'apps/console/src/config.ts': 'export const internal = process.env.INTERNAL_API_URL;\n',
    });
    const misses = await settingMisses(r.root, from, head);
    assert.deepEqual(
      misses.map((m) => [m.key, m.source, m.place, m.matched, m.family]),
      [
        [
          'INTERNAL_API_URL',
          'apps/console/.env.example',
          'scripts/worktrees/environment.mjs',
          5,
          5,
        ],
        ['INTERNAL_API_URL', 'apps/console/env.example', 'scripts/worktrees/environment.mjs', 5, 5],
      ],
    );
    const message = settingMissMessage(misses[0]!);
    assert.equal(settingMissSource(message), 'apps/console/.env.example');
    assert.match(message, /scripts\/worktrees\/environment\.mjs does not mention it/);
    // Пересверка: нет в месте — держится; добавили — закрыта; убрали из
    // источника — закрыта; место удалено — закрыта.
    const key = 'INTERNAL_API_URL';
    const place = 'scripts/worktrees/environment.mjs';
    const source = 'apps/console/.env.example';
    assert.deepEqual(await settingMissOpen(r.root, head, key, place, source), { open: true });
    const added = r.commit({
      [place]: `export const consoleApp = { ${[...KEYS, key].join(', ')} };\n`,
    });
    assert.equal((await settingMissOpen(r.root, added, key, place, source)).open, false);
    const dropped = r.commit({ [place]: 'export const consoleApp = {};\n', [source]: env(KEYS) });
    assert.match(
      JSON.stringify(await settingMissOpen(r.root, dropped, key, place, source)),
      /no longer set in apps\/console\/\.env\.example/,
    );
    const removed = r.commit({ [place]: null, [source]: env([...KEYS, key]) });
    assert.match(
      JSON.stringify(await settingMissOpen(r.root, removed, key, place, source)),
      /no longer exists at head/,
    );
  } finally {
    r.done();
  }
});

test('alpha.84 B4: compose — подстановки окружения; новый источник, переписанный источник и удалённое место — без находок', async () => {
  const r = repo();
  try {
    const compose = (extra: string) =>
      `services:\n  api:\n    environment:\n${['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL'].map((k) => `      - ${k}=\${${k}}`).join('\n')}\n${extra}`;
    const from = r.commit({
      'compose.yml': compose(''),
      '.env.example': env(['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL', 'OTHER_KEY']),
      'scripts/env.mjs': 'API_URL MEDIA_URL QUEUE_URL CACHE_URL\n',
    });
    // Жёстко заданное значение сервиса — не переменная окружения.
    const literal = r.commit({ 'compose.yml': compose('      - PLAIN_PORT=8080\n') });
    assert.deepEqual(await settingMisses(r.root, from, literal), []);
    const sub = r.commit({
      'compose.yml': compose('      - NEW_URL=${NEW_URL}\n'),
      'src/app.js': 'module.exports = [process.env.NEW_URL, process.env.LATE_KEY];\n',
    });
    assert.deepEqual(
      (await settingMisses(r.root, literal, sub)).map((m) => [m.key, m.place]),
      [
        ['NEW_URL', '.env.example'],
        ['NEW_URL', 'scripts/env.mjs'],
      ],
    );
    // Источник появился только сейчас — семейства на прошлом head нет.
    const fresh = r.commit({ 'apps/new/.env.example': env([...KEYS, 'NEW_ONE']) });
    assert.deepEqual(await settingMisses(r.root, sub, fresh), []);
    // Источник переписан (из прежних осталось меньше половины) — пропуск.
    const rewritten = r.commit({
      '.env.example': env(['API_URL', 'ALPHA_KEY', 'BETA_KEY', 'GAMMA_KEY']),
    });
    assert.deepEqual(await settingMisses(r.root, fresh, rewritten), []);
    // Место удалено в той же дельте — пропуск.
    const before = r.commit({
      '.env.example': env(['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL']),
    });
    const gone = r.commit({
      '.env.example': env(['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL', 'LATE_KEY']),
      'scripts/env.mjs': null,
    });
    assert.deepEqual(
      (await settingMisses(r.root, before, gone)).map((m) => m.place),
      ['compose.yml'],
      'compose — место семейства .env.example; генератор удалён; apps/new (3 из 4) — не место',
    );
  } finally {
    r.done();
  }
});

test('alpha.84 review: setting check skips host variables, optional compose substitutions and compose files of other environments', async () => {
  assert.deepEqual(
    [
      ...settingKeys(
        'compose.yml',
        'services:\n  api:\n    environment:\n      A_URL: ${A_URL:-x}\n      B_URL: ${B_URL-x}\n      C_URL: ${C_URL:+x}\n      D_URL: ${D_URL+x}\n      E_URL: ${E_URL:?set E_URL}\n      F_URL: ${F_URL?set}\n      G_URL: ${G_URL}\n      HOME_DIR: ${HOME}\n      - COMPOSE_PROJECT_NAME\n      - DOCKER_HOST\n      - PATH\n      - LC_ALL\n',
      )!,
    ].sort(),
    ['E_URL', 'F_URL', 'G_URL'],
    'обязательные подстановки — настройки; со значением по умолчанию и переменные хоста — нет',
  );
  assert.deepEqual(
    [...settingKeys('.env.example', 'HOME=/x\nUID=1000\nAPI_URL=x\nDOCKER_BUILDKIT=1\n')!],
    ['API_URL'],
  );
  const r = repo();
  try {
    const family = ['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL'];
    const compose = (extra: string) =>
      `services:\n  api:\n    environment:\n${family.map((k) => `      - ${k}=\${${k}}`).join('\n')}\n${extra}`;
    const from = r.commit({
      'compose.dev.yml': compose(''),
      'compose.prod.yml': compose(''),
      '.env.example': env(family),
    });
    // Переменная хоста и подстановка по умолчанию — без находок.
    const host = r.commit({
      'compose.dev.yml': compose(
        '      - UID=${UID}\n      - DEBUG_LEVEL=${DEBUG_LEVEL:-info}\n      - HOME\n',
      ),
    });
    assert.deepEqual(await settingMisses(r.root, from, host), []);
    // Новая настройка dev-compose: пример окружения — место, prod-compose — нет.
    const dev = r.commit({
      'compose.dev.yml': compose('      - DEV_TOOLS_URL=${DEV_TOOLS_URL}\n'),
      'src/app.py': 'import os\nURL = os.environ["DEV_TOOLS_URL"]\nKEY = os.environ["NEW_KEY"]\n',
    });
    assert.deepEqual(
      (await settingMisses(r.root, host, dev)).map((m) => [m.key, m.place]),
      [['DEV_TOOLS_URL', '.env.example']],
    );
    // Новая настройка примера окружения: compose — место.
    const envAdd = r.commit({ '.env.example': env([...family, 'NEW_KEY']) });
    assert.deepEqual(
      (await settingMisses(r.root, dev, envAdd)).map((m) => [m.key, m.place]).sort(),
      [
        ['NEW_KEY', 'compose.dev.yml'],
        ['NEW_KEY', 'compose.prod.yml'],
      ],
    );
    // Выход из ложной находки: упоминание в месте закрывает её.
    const noted = r.commit({
      'compose.prod.yml': compose('      # NEW_KEY is not used in production\n'),
    });
    assert.equal(
      (await settingMissOpen(r.root, noted, 'NEW_KEY', 'compose.prod.yml', '.env.example')).open,
      false,
    );
  } finally {
    r.done();
  }
});

test('alpha.84 review: setting check ignores git grep settings of the user (line numbers, columns, colour)', async () => {
  const saved = {
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
    GIT_CONFIG_KEY_1: process.env.GIT_CONFIG_KEY_1,
    GIT_CONFIG_VALUE_1: process.env.GIT_CONFIG_VALUE_1,
    GIT_CONFIG_KEY_2: process.env.GIT_CONFIG_KEY_2,
    GIT_CONFIG_VALUE_2: process.env.GIT_CONFIG_VALUE_2,
  };
  const r = repo();
  try {
    const from = r.commit({
      '.env.example': env(KEYS),
      'scripts/env.mjs': KEYS.join('\n') + '\n',
    });
    const head = r.commit({
      '.env.example': env([...KEYS, 'NEW_KEY']),
      'src/config.go': 'var key = os.Getenv("NEW_KEY")\n',
    });
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_0: 'grep.lineNumber',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_KEY_1: 'grep.column',
      GIT_CONFIG_VALUE_1: 'true',
      GIT_CONFIG_KEY_2: 'color.grep',
      GIT_CONFIG_VALUE_2: 'always',
    });
    assert.deepEqual(
      (await settingMisses(r.root, from, head)).map((m) => [m.key, m.place]),
      [['NEW_KEY', 'scripts/env.mjs']],
    );
  } finally {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    r.done();
  }
});

test('alpha.84 review: controller finding needs the controller-computed id; a reviewer finding with such a rule is ordinary', () => {
  const subject = digestOf('subject');
  const gateId = digestOf({ subject, controller: 'gate', gate: 'unit' });
  const settingId = digestOf({ subject, controller: 'setting', key: 'NEW_KEY', path: 'a.env' });
  assert.equal(
    controllerFinding(subject, { id: gateId, rule: 'controller-gate:unit', path: 'gate:unit' }),
    true,
  );
  assert.equal(
    controllerFinding(subject, { id: gateId, rule: 'controller-gate:unit', path: 'src/a.ts' }),
    false,
    'путь gate — gate:<id>',
  );
  assert.equal(
    controllerFinding(subject, {
      id: digestOf('reviewer text'),
      rule: 'controller-gate:unit',
      path: 'gate:unit',
    }),
    false,
    'ID reviewer — по тексту',
  );
  assert.equal(
    controllerFinding(subject, {
      id: settingId,
      rule: 'controller-setting:NEW_KEY',
      path: 'a.env',
    }),
    true,
  );
  assert.equal(
    controllerFinding(subject, {
      id: digestOf('x'),
      rule: 'controller-setting:NEW_KEY',
      path: 'a.env',
    }),
    false,
  );
  assert.equal(
    controllerFinding(subject, { id: gateId, rule: 'security', path: 'gate:unit' }),
    false,
  );
});

test('alpha.85 R4: настройка нужна везде, только если её читает код продукта; compose-only переменная — не находка', async () => {
  const r = repo();
  try {
    const family = ['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL'];
    const compose = (extra: string) =>
      `services:\n  api:\n    environment:\n${family.map((k) => `      - ${k}=\${${k}}`).join('\n')}\n${extra}`;
    const from = r.commit({
      'compose.yml': compose(''),
      '.env.example': env(family),
      'scripts/env.mjs': family.join(' ') + '\n',
      'src/config.ts': family.map((k) => `process.env.${k};`).join('\n') + '\n',
    });
    // Переменная образа брокера: compose, пример окружения, Dockerfile и
    // документ — но не код продукта.
    const broker = r.commit({
      'compose.yml': compose(
        '  broker:\n    environment:\n      - RABBITMQ_USER=${RABBITMQ_USER}\n',
      ),
      'docker/broker.Dockerfile': 'ENV RABBITMQ_USER=images\n',
      'docs/setup.md': 'Set RABBITMQ_USER.\n',
      'test/broker.test.ts': 'process.env.RABBITMQ_USER;\n',
    });
    assert.deepEqual(await settingMisses(r.root, from, broker), []);
    assert.equal(productCodeFile('src/config.ts'), true);
    for (const p of [
      'compose.yml',
      '.env.example',
      '.env',
      'deploy/prod.env',
      'Dockerfile',
      'docker/api.Dockerfile',
      'README.md',
      'docs/setup.txt',
      'test/a.ts',
      'src/a.test.ts',
    ])
      assert.equal(productCodeFile(p), false, p);
    // Код продукта начал её читать — находка в месте семейства.
    const read = r.commit({ 'src/broker.ts': 'export const user = process.env.RABBITMQ_USER;\n' });
    const late = r.commit({
      'compose.yml': compose(
        '  broker:\n    environment:\n      - RABBITMQ_USER=${RABBITMQ_USER}\n      - BROKER_URL=${BROKER_URL}\n',
      ),
      'src/broker.ts': 'export const url = process.env.BROKER_URL;\n',
    });
    void read;
    assert.deepEqual(
      (await settingMisses(r.root, broker, late)).map((m) => [m.key, m.place]),
      [
        ['BROKER_URL', '.env.example'],
        ['BROKER_URL', 'scripts/env.mjs'],
        ['BROKER_URL', 'src/config.ts'],
      ],
      'RABBITMQ_USER давно в источнике; схема конфигурации — тоже место семейства',
    );
    // Пересверка: код перестал читать — закрыта.
    const gone = r.commit({ 'src/broker.ts': 'export const url = "amqp://broker";\n' });
    assert.match(
      JSON.stringify(
        await settingMissOpen(r.root, gone, 'BROKER_URL', '.env.example', 'compose.yml'),
      ),
      /not read by product code at head/,
    );
    // Ревью B-S8: чтение через отображение имён — без учёта регистра и без
    // одного префикса (`APP_` настроек) — тоже чтение: находка, и пересверка
    // её не закрывает как «не читается».
    const mapped = r.commit({
      'compose.yml': compose(
        '  search:\n    environment:\n      - APP_SEARCH_INDEX_URL=${APP_SEARCH_INDEX_URL}\n',
      ),
      'src/features/docs/settings.py': 'search_index_url: str\n',
    });
    assert.deepEqual(
      (await settingMisses(r.root, from, mapped)).map((m) => m.key),
      ['APP_SEARCH_INDEX_URL', 'APP_SEARCH_INDEX_URL', 'APP_SEARCH_INDEX_URL'],
      'каталог docs внутри кода — код продукта',
    );
    assert.deepEqual(
      await settingMissOpen(r.root, mapped, 'APP_SEARCH_INDEX_URL', '.env.example', 'compose.yml'),
      { open: true },
    );
    assert.equal(productCodeFile('src/features/docs/handler.ts'), true);
    assert.equal(productCodeFile('docs/api/handler.ts'), false);
    assert.deepEqual(settingKeyVariants('RABBITMQ_USER'), ['RABBITMQ_USER']);
  } finally {
    r.done();
  }
});

test('ревью R2-S4: без учёта регистра и без префикса — только варианты с `_`; имя из одного слова — точно; документация — docs?/, .txt, .adoc, .markdown', async () => {
  const r = repo();
  try {
    const family = ['API_URL', 'MEDIA_URL', 'QUEUE_URL', 'CACHE_URL'];
    const compose = (extra: string) =>
      `services:\n  api:\n    environment:\n${family.map((k) => `      - ${k}=\${${k}}`).join('\n')}\n${extra}`;
    const from = r.commit({
      'compose.yml': compose(''),
      '.env.example': env(family),
      'scripts/env.mjs': family.join(' ') + '\n',
      'src/log.js': 'logger.debug("x"); const port = 1; const mode = "a";\n',
    });
    // DEBUG и PORT как слова в коде (logger.debug, port) — не чтение настроек.
    const words = r.commit({
      'compose.yml': compose('      - DEBUG=${DEBUG}\n      - PORT=${PORT}\n'),
    });
    assert.deepEqual(await settingMisses(r.root, from, words), []);
    assert.match(
      JSON.stringify(await settingMissOpen(r.root, words, 'DEBUG', '.env.example', 'compose.yml')),
      /not read by product code at head/,
    );
    // Точное имя в коде — чтение.
    const exact = r.commit({ 'src/config.js': 'export const debug = process.env.DEBUG;\n' });
    assert.deepEqual(
      (await settingMisses(r.root, from, exact)).map((m) => m.key).sort(),
      ['DEBUG', 'DEBUG'],
      'PORT по-прежнему не читается',
    );
    assert.deepEqual(await settingMissOpen(r.root, exact, 'DEBUG', '.env.example', 'compose.yml'), {
      open: true,
    });
    // Вариант с `_` без префикса и без учёта регистра — чтение: открытая
    // находка не закрывается как «не читается», хотя точного имени в коде нет.
    const mapped = r.commit({
      'compose.yml': compose('      - APP_MEDIA_BUCKET=${APP_MEDIA_BUCKET}\n'),
      'src/settings.py': 'media_bucket: str\n',
    });
    assert.deepEqual(
      await settingMissOpen(r.root, mapped, 'APP_MEDIA_BUCKET', '.env.example', 'compose.yml'),
      { open: true },
    );
    assert.deepEqual(settingKeyVariants('APP_MEDIA_BUCKET'), ['APP_MEDIA_BUCKET', 'MEDIA_BUCKET']);
    assert.deepEqual(settingKeyVariants('DEBUG'), ['DEBUG']);
    // Упоминание только в документации — не чтение.
    const docs = r.commit({
      'compose.yml': compose('      - SMTP_HOST=${SMTP_HOST}\n'),
      'README.txt': 'Set SMTP_HOST.\n',
      'doc/mail.sh': 'echo SMTP_HOST\n',
      'guide.adoc': 'SMTP_HOST\n',
      'notes/mail.markdown': 'SMTP_HOST\n',
    });
    assert.deepEqual(
      (await settingMisses(r.root, mapped, docs)).filter((m) => m.key === 'SMTP_HOST'),
      [],
    );
    for (const p of ['README.txt', 'doc/mail.sh', 'docs/x.ts', 'guide.adoc', 'a/b.markdown'])
      assert.equal(productCodeFile(p), false, p);
    for (const p of ['src/doc/handler.ts', 'src/features/docs/handler.ts'])
      assert.equal(productCodeFile(p), true, p);
  } finally {
    r.done();
  }
});
