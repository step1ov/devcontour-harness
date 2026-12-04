/**
 * 0.1.0-alpha.84, раунд ревью выпуска: слияние находок двух первых проходов
 * по месту (тот же путь, строки рядом — при любом тексте) и механическая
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
import type { ReviewResult } from '../src/contracts/index.ts';
import { mergeFirstPassFindings, sameDefect } from '../src/control/review-code.ts';
import {
  isComposeFile,
  isEnvExample,
  settingKeys,
  settingMissMessage,
  settingMissOpen,
  settingMissSource,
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

test('alpha.84 B3: тот же путь и строки в пределах 3 — одна находка при любом тексте; оба текста и оба правила', () => {
  // Первый проход — абзац, второй — заголовок в одну фразу: похожесть слов
  // низкая, место то же.
  const paragraph =
    'The shared HTML test helper now requires the acceptance environment unconditionally: plain HTTP site tests fail on a machine without the compose project, which breaks the fast suite contract described in the README.';
  const title = 'Site HTTP tests now always need acceptance env.';
  const { all, added } = mergeFirstPassFindings(
    's',
    [
      f({
        path: 'apps/web/test/support/html.mjs',
        line: 17,
        rule: 'test-rigor',
        message: paragraph,
      }),
    ],
    [f({ path: './apps/web/test/support/html.mjs', line: 19, rule: 'fast-suite', message: title })],
  );
  assert.equal(all.length, 1);
  assert.equal(added, 0);
  assert.equal(all[0]!.message, `${paragraph}\nAlso reported by the other pass: ${title}`);
  assert.equal(all[0]!.rule, 'test-rigor + fast-suite');
  // То же правило у обоих — одно правило, не повтор.
  const same = mergeFirstPassFindings(
    's',
    [f({ path: 'a.ts', line: 3, rule: 'Unique', message: 'x one' })],
    [f({ path: 'a.ts', line: 3, rule: 'unique', message: 'y two' })],
  );
  assert.equal(same.all[0]!.rule, 'Unique');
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
      f({ path: 'a.ts', line: 10, message: 'x' }),
      f({ path: 'a.ts', line: 14, message: 'y' }),
    ),
    false,
    'строки дальше 3',
  );
  assert.equal(
    sameDefect(
      's',
      f({ path: 'a.ts', line: 10, message: 'x' }),
      f({ path: 'a.ts', line: 13, message: 'y' }),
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
    'admin.env.example',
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
    ['API_URL', 'BARE_MAP', 'MEDIA_URL', 'PASSED_THROUGH'],
    'жёстко заданные значения и $${} — не переменные окружения',
  );
  assert.equal(settingKeys('src/env.ts', 'API_URL'), undefined);
});

test('alpha.84 B4: добавленная переменная — пропуск в каждом месте семейства (≥ 80 % прежних переменных); не места — не находки', async () => {
  const r = repo();
  try {
    const from = r.commit({
      'apps/admin/.env.example': env(KEYS),
      'apps/admin/env.example': env(KEYS),
      // Генератор окружения: все 5 — место.
      'scripts/worktrees/environment.mjs': `export const admin = { ${KEYS.map((k) => `${k}: 1`).join(', ')} };\n`,
      // 4 из 5 = 80 % — место.
      'docs/setup.md': KEYS.slice(0, 4).join(', ') + '\n',
      // 3 из 5 — не место.
      'README.md': KEYS.slice(0, 3).join(', ') + '\n',
      // Тест со всеми переменными — не место.
      'apps/admin/test/env.test.ts': KEYS.join('\n') + '\n',
      'apps/admin/src/env.spec.ts': KEYS.join('\n') + '\n',
      // Семейство меньше 4 переменных — не выводится.
      'apps/tiny/.env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY']),
      'apps/tiny/env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY']),
    });
    const head = r.commit({
      'apps/admin/.env.example': env([...KEYS, 'CLIENT_API_INTERNAL_URL']),
      'apps/admin/env.example': env([...KEYS, 'CLIENT_API_INTERNAL_URL']),
      'docs/setup.md': KEYS.slice(0, 4).join(', ') + ', CLIENT_API_INTERNAL_URL\n',
      'apps/tiny/.env.example': env(['ONE_KEY', 'TWO_KEY', 'SIX_KEY', 'THREE_KEY']),
    });
    const misses = await settingMisses(r.root, from, head);
    assert.deepEqual(
      misses.map((m) => [m.key, m.source, m.place, m.matched, m.family]),
      [
        [
          'CLIENT_API_INTERNAL_URL',
          'apps/admin/.env.example',
          'scripts/worktrees/environment.mjs',
          5,
          5,
        ],
        [
          'CLIENT_API_INTERNAL_URL',
          'apps/admin/env.example',
          'scripts/worktrees/environment.mjs',
          5,
          5,
        ],
      ],
    );
    const message = settingMissMessage(misses[0]!);
    assert.equal(settingMissSource(message), 'apps/admin/.env.example');
    assert.match(message, /scripts\/worktrees\/environment\.mjs does not mention it/);
    // Пересверка: нет в месте — держится; добавили — закрыта; убрали из
    // источника — закрыта; место удалено — закрыта.
    const key = 'CLIENT_API_INTERNAL_URL';
    const place = 'scripts/worktrees/environment.mjs';
    const source = 'apps/admin/.env.example';
    assert.deepEqual(await settingMissOpen(r.root, head, key, place, source), { open: true });
    const added = r.commit({ [place]: `export const admin = { ${[...KEYS, key].join(', ')} };\n` });
    assert.equal((await settingMissOpen(r.root, added, key, place, source)).open, false);
    const dropped = r.commit({ [place]: 'export const admin = {};\n', [source]: env(KEYS) });
    assert.match(
      JSON.stringify(await settingMissOpen(r.root, dropped, key, place, source)),
      /no longer set in apps\/admin\/\.env\.example/,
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
    const sub = r.commit({ 'compose.yml': compose('      - NEW_URL=${NEW_URL}\n') });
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
