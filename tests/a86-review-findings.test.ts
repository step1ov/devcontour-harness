/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access --
 * Тест правит JSON политики примера как есть; форму проверяет схема политики.
 */
/**
 * 0.1.0-alpha.86, трек B: что говорят ревью выпуска и запрос исправлений.
 * B1 — правило «настройку — во все места» без безусловных compose и файлов
 * выкладки, защищённые пути в запросах писателя и reviewer, одно
 * определение безопасного умолчания во всех текстах; B2 — сверка настроек
 * не указывает на `.harness/**` и защищённые пути: защищённая конфигурация
 * без настройки — одна находка у файла выпуска, который её читает, а при
 * прошедших полных gates — заметка; B3 — новые находки одного раунда,
 * называющие одну настройку, введённую выпуском, считаются и уходят одной
 * находкой (только поток agent). Сквозной случай — эталонный сценарий:
 * новая настройка, находка списка окружения сборки, молчаливое умолчание,
 * рамки, находки сверки и два gate, называющие настройку.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { codeReviewRecordSchema, digestOf, type CodeReviewRecord } from '../src/contracts/index.ts';
import type { Engine } from '../src/engine/engine.ts';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { reviewRelease } from '../src/control/review-release.ts';
import {
  RELEASE_DEFECT_CLASSES_TEXT,
  SECOND_FIRST_PASS_TEXT,
  addedTokens,
  reviewerProtectedPathsText,
  withRootCauses,
} from '../src/control/review-code.ts';
import { RELEASE_FIX_SETTING_TEXT, pairWriterText } from '../src/thin/prompt.ts';
import { SAFE_DEFAULT_TEXT } from '../src/control/safe-default.ts';
import {
  agentRoundDecision,
  answerMessage,
  firstPrompt,
  fixMessage,
  protectedPathsText,
} from '../src/control/agent.ts';
import { roundBalance } from '../src/control/pair.ts';
import {
  GATES_PASSED_NOTE_TEXT,
  PROTECTED_SETTING_TEXT,
  guardedSettingPlace,
  releaseSettingKeys,
  settingMissEnvironment,
  settingMissMessage,
  settingMissOpen,
  settingMissSource,
  settingMisses,
} from '../src/control/setting-check.ts';
import {
  findingIdentifiers,
  groupedBlocking,
  introducedIdentifiers,
  rootCauseGroups,
} from '../src/control/root-cause.ts';
import { engineOf, graphOf, policyOf, ready } from './engine-fixture.ts';
import { bin } from './runner-fixture.ts';
import { junit } from './git-fixture.ts';
import { verdict } from './review-fixture.ts';

const KEY = 'ITEM_STORAGE_ENDPOINT';
const FAMILY = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'DATABASE_URL'];
const SOURCE = 'infra/deploy/.env.example';
const READER = 'apps/api/src/item-storage.config.ts';
const env = (keys: string[]) => keys.map((k) => `${k}=x`).join('\n') + '\n';
const composeOf = (keys: string[], extra = '') =>
  'services:\n  backend:\n    environment:\n' +
  keys.map((k) => `      ${k}: \${${k}}\n`).join('') +
  extra;
const PROTECTED = ['.github/', '.harness/', 'scripts/worktrees/'];

function repo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-b-')));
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
  const diff = (from: string, to: string) => git('diff', from, to);
  return { root, commit, diff, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Дерево до раунда: семейство S3 в примере окружения, compose, harness, генераторе, документе. */
const settingsTree = () => ({
  [SOURCE]: env(FAMILY),
  'docker-compose.yml': composeOf(FAMILY),
  '.harness/compose.acceptance.yml': composeOf(FAMILY),
  '.harness/policy.json': JSON.stringify({
    environment: Object.fromEntries(FAMILY.map((k) => [k, 'x'])),
  }),
  'scripts/worktrees/environment.mjs': `export const backend = { ${FAMILY.map((k) => `${k}: 1`).join(', ')} };\n`,
  'docs/setup.md': FAMILY.join(', ') + '\n',
  // Код продукта читает часть семейства: не место семейства.
  'apps/api/src/storage.config.ts': FAMILY.slice(0, 2)
    .map((k) => `export const ${k.toLowerCase()} = process.env.${k};\n`)
    .join(''),
});

/** Изменения раунда: новая настройка в примере, production compose и коде продукта. */
const settingChange = (reader = `export const endpoint = process.env.${KEY};\n`) => ({
  [SOURCE]: env([...FAMILY, KEY]),
  'docker-compose.yml': composeOf(FAMILY, `      ${KEY}: \${${KEY}:-http://minio:9000}\n`),
  [READER]: reader,
});

/** Читатель с безопасным умолчанием: существующая настройка. */
const OPTIONAL_READER = `// optional: falls back to the existing S3_ENDPOINT\nexport const endpoint = process.env.${KEY} ?? process.env.S3_ENDPOINT;\n`;

/** Предложения текста (для сверки умолчаний). */
const sentences = (text: string) =>
  text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.;:])\s+|\n/)
    .filter(Boolean);
const oneLine = (text: string) => text.replace(/\s+/g, ' ');

test('alpha.86 B1: одно определение безопасного умолчания во всех текстах; ни один не советует хост или порт по умолчанию', () => {
  const brief = '# Items\n\n## Не трогать\n- инфраструктуру выкладки\n';
  const record = {
    round: 1,
    approved: false,
    head: 'b'.repeat(40),
    summary: 's',
    findings: [
      { id: 'f'.repeat(64), severity: 'blocking', status: 'open', message: 'Broken upload' },
    ],
  } as never;
  const plain = {
    key: KEY,
    source: SOURCE,
    place: 'docs/setup.md',
    matched: 5,
    family: 5,
  };
  const guide = readFileSync(new URL('../skills/harness/guide/agent.md', import.meta.url), 'utf8');
  const texts: [string, string][] = [
    ['writer setting rule', RELEASE_FIX_SETTING_TEXT],
    ['protected paths', protectedPathsText(PROTECTED)],
    ['fix message', fixMessage(record, brief, { protectedPaths: PROTECTED })],
    ['pair writer', pairWriterText(true, [], true)],
    ['setting finding', settingMissMessage(plain)],
    [
      'protected configuration finding',
      settingMissMessage({ ...plain, place: READER, environment: ['.harness/policy.json'] }),
    ],
    ['second pass', SECOND_FIRST_PASS_TEXT],
    ['defect classes', RELEASE_DEFECT_CLASSES_TEXT],
    ['reviewer protected paths', reviewerProtectedPathsText(PROTECTED)],
    ['agent guide', guide],
  ];
  for (const [name, text] of texts) {
    // Говорит о необязательной настройке или умолчании — несёт одно определение.
    if (/safe default|optional/i.test(text))
      assert.ok(oneLine(text).includes(SAFE_DEFAULT_TEXT), `${name}: нет определения`);
    // Хост, порт или служба по умолчанию называются только как запрет.
    for (const s of sentences(text))
      if (/(default|standard) (host|port|service)|localhost/i.test(s))
        assert.match(s, /never|instead of failing|blocking finding/i, `${name}: ${s}`);
  }
  // Определение само запрещает такой откат и называет оба безопасных пути.
  assert.match(SAFE_DEFAULT_TEXT, /existing configuration/);
  assert.match(SAFE_DEFAULT_TEXT, /switched off with a clear error/);
  assert.match(SAFE_DEFAULT_TEXT, /never a fallback to a default host, port or service/);
  // Писатель отвечает в последнем сообщении хода, не в «заметке» без канала.
  assert.ok(!/say so in a note/.test(RELEASE_FIX_SETTING_TEXT + protectedPathsText(PROTECTED)));
  assert.match(
    fixMessage(record, brief, { protectedPaths: PROTECTED }),
    /say so in your final message/,
  );
});

test('alpha.86 B1: запрос писателя и reviewer несут защищённые пути; находка о месте, которое запрещает постановка, называет выход без правки', () => {
  const brief = '# Items\n\n## Не трогать\n- инфраструктуру выкладки\n';
  const repo = {
    id: 'app',
    gates: [{ id: 'unit', kind: 'test', command: ['pnpm', 'test'] }],
    protectedPaths: PROTECTED,
  } as never;
  const first = firstPrompt({
    brief,
    briefPath: '/b.md',
    repo,
    branch: 'harness/agent-x',
    base: 'a'.repeat(40),
    maxRounds: 3,
  });
  const record = {
    round: 1,
    approved: false,
    head: 'b'.repeat(40),
    summary: 's',
    findings: [
      { id: 'f'.repeat(64), severity: 'blocking', status: 'open', message: 'Broken upload' },
    ],
  } as never;
  const list = protectedPathsText(PROTECTED);
  assert.match(list, /^Protected paths of this repository \(policy\): never edit them/);
  assert.match(list, /\n- \.harness\/\n- scripts\/worktrees\/$/);
  for (const [name, text] of [
    ['first', first],
    ['fix', fixMessage(record, brief, { protectedPaths: PROTECTED })],
    ['continued', fixMessage(record, brief, { continued: true, protectedPaths: PROTECTED })],
    ['answer', answerMessage('Grid?', 'Grid', brief, PROTECTED)],
  ] as const) {
    assert.ok(text.includes(list), `${name}: ${text}`);
    // Рядом с рамками: после «Frame conditions found in the brief».
    assert.ok(text.indexOf(list) > text.indexOf('Frame conditions found in the brief'), name);
    // Правило настройки: compose и выкладка — только где постановка разрешает.
    if (name !== 'first' && name !== 'answer')
      assert.ok(text.includes(RELEASE_FIX_SETTING_TEXT), name);
  }
  // Пустой список — раздела нет ни у писателя, ни у reviewer.
  assert.equal(protectedPathsText([]), '');
  assert.equal(reviewerProtectedPathsText([]), '');
  assert.ok(!fixMessage(record, brief).includes('Protected paths'));
  assert.match(
    reviewerProtectedPathsText(PROTECTED),
    /\n- \.github\/\n- \.harness\/\n- scripts\/worktrees\/$/,
  );
  // Находка сверки о месте, которое постановка может запрещать: не править
  // его, а обойтись без настройки или сделать её необязательной.
  const text = settingMissMessage({
    key: KEY,
    source: SOURCE,
    place: 'docker-compose.yml',
    matched: 5,
    family: 5,
  });
  assert.match(
    text,
    /If the brief forbids changing docker-compose\.yml, do not edit it: avoid the new setting \(use the existing configuration\), or drop it from infra\/deploy\/\.env\.example and make the code that reads it optional with a safe default\./,
  );
  assert.equal(settingMissSource(text), SOURCE);
});

test('alpha.86 B2: сверка настроек не указывает на .harness и защищённые пути; защищённая конфигурация без настройки — одна находка у файла выпуска', async () => {
  const r = repo();
  try {
    const from = r.commit(settingsTree());
    const head = r.commit(settingChange());
    // Без политики защищённых путей генератор — место, .harness — нет.
    const plain = await settingMisses(r.root, from, head);
    assert.deepEqual(
      plain.map((m) => [m.place, m.environment ?? null]),
      [
        ['docs/setup.md', null],
        ['scripts/worktrees/environment.mjs', null],
        [READER, ['.harness/compose.acceptance.yml', '.harness/policy.json']],
      ],
    );
    const misses = await settingMisses(r.root, from, head, {
      protectedPaths: PROTECTED,
      releaseFiles: [READER],
    });
    assert.ok(
      misses.every((m) => !guardedSettingPlace(m.place, PROTECTED)),
      JSON.stringify(misses),
    );
    // Защищённый генератор не пропущен молча: он в той же находке у читателя.
    assert.deepEqual(
      misses.map((m) => [m.key, m.place, m.environment ?? null]),
      [
        [KEY, 'docs/setup.md', null],
        [
          KEY,
          READER,
          [
            '.harness/compose.acceptance.yml',
            '.harness/policy.json',
            'scripts/worktrees/environment.mjs',
          ],
        ],
      ],
    );
    const gatesEnv = misses[1]!;
    const message = settingMissMessage(gatesEnv);
    assert.ok(message.startsWith(`${PROTECTED_SETTING_TEXT} ${KEY}`), message);
    assert.match(message, /the harness configuration and protected paths/);
    assert.match(
      message,
      /The release must work without it, or make it optional with a safe default/,
    );
    assert.doesNotMatch(message, /Add .* to (\.harness|scripts\/worktrees)/);
    assert.equal(settingMissSource(message), SOURCE);
    assert.deepEqual(settingMissEnvironment(message), gatesEnv.environment);
    assert.equal(settingMissEnvironment(settingMissMessage(misses[0]!)), undefined);
    assert.equal(settingMissSource(settingMissMessage(misses[0]!)), SOURCE);

    // Пересверка находки защищённой конфигурации.
    const open = (rev: string) =>
      settingMissOpen(r.root, rev, KEY, gatesEnv.place, SOURCE, {
        protectedPaths: PROTECTED,
        environment: gatesEnv.environment!,
      });
    assert.deepEqual(await open(head), { open: true });
    // Стек приёмки и политика дают настройку, генератор — ещё нет: открыта.
    const harnessOnly = r.commit({
      '.harness/compose.acceptance.yml': composeOf([...FAMILY, KEY]),
      '.harness/policy.json': JSON.stringify({ environment: { [KEY]: 'x' } }),
    });
    assert.deepEqual(await open(harnessOnly), { open: true });
    // Все места дают — закрыта.
    const provided = r.commit({
      'scripts/worktrees/environment.mjs': `export const backend = { ${KEY}: 1 };\n`,
    });
    assert.match(JSON.stringify(await open(provided)), /the protected configuration provides/);
    // Настройку убрали из примера — закрыта.
    const dropped = r.commit({ [SOURCE]: env(FAMILY) });
    assert.match(
      JSON.stringify(await open(dropped)),
      /no longer set in infra\/deploy\/\.env\.example/,
    );

    // Прежняя находка о файле harness или защищённом пути (записи alpha.85) — закрыта.
    for (const place of ['.harness/policy.json', 'scripts/worktrees/environment.mjs'])
      assert.match(
        JSON.stringify(
          await settingMissOpen(r.root, head, KEY, place, SOURCE, { protectedPaths: PROTECTED }),
        ),
        /harness configuration or a protected path/,
        place,
      );
  } finally {
    r.done();
  }
});

test('alpha.86 B2: защищённый путь без .harness — находка «protected paths»; сверка путей как у прочих сверок (`.`, регистр)', async () => {
  const r = repo();
  try {
    const tree: Record<string, string | null> = settingsTree();
    delete tree['.harness/compose.acceptance.yml'];
    delete tree['.harness/policy.json'];
    const from = r.commit(tree);
    const head = r.commit(settingChange());
    const misses = await settingMisses(r.root, from, head, {
      protectedPaths: ['Scripts/Worktrees'],
      releaseFiles: [READER],
    });
    assert.deepEqual(
      misses.map((m) => [m.place, m.environment ?? null]),
      [
        ['docs/setup.md', null],
        [READER, ['scripts/worktrees/environment.mjs']],
      ],
    );
    const message = settingMissMessage(misses[1]!);
    assert.match(
      message,
      /: the protected paths scripts\/worktrees\/environment\.mjs does not set it\. /,
    );
    assert.deepEqual(settingMissEnvironment(message), ['scripts/worktrees/environment.mjs']);
    // `.` — всё защищено: ни одного места для правки.
    assert.ok(guardedSettingPlace('docs/setup.md', ['.']));
    assert.ok(guardedSettingPlace('./.Harness/policy.json'));
    assert.ok(!guardedSettingPlace('docs/setup.md', ['doc']));
  } finally {
    r.done();
  }
});

/** Находки эталонного сценария (тексты сокращены). */
const reference = () => {
  const id = (n: number) => digestOf({ n });
  return [
    {
      id: id(1),
      rule: 'controller-gate:client-api',
      path: 'gate:client-api',
      message: `Gate client-api failed: POST /items/a: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT.`,
    },
    {
      id: id(2),
      rule: 'controller-gate:admin-api',
      path: 'gate:admin-api',
      message: `Gate admin-api failed: POST /items/b: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT.`,
    },
    {
      id: id(3),
      rule: 'New-setting check',
      path: 'turbo.json',
      message: `New ${KEY} is lost when started through the root dev script: ${READER} adds it, but the backend env list in turbo.json does not pass it.`,
    },
    {
      id: id(4),
      rule: 'Defect-class check',
      path: READER,
      message: `The new storage config silently falls back to localhost:9000 when ${KEY} is missing (StorageConfig default).`,
    },
    {
      id: id(5),
      rule: 'Frame condition: do not change the deploy infrastructure',
      path: 'docker-compose.yml',
      message: `The fix adds ${KEY} to the production compose and ${SOURCE} although the brief forbids touching the deploy infrastructure.`,
    },
    {
      id: id(6),
      rule: 'Unrelated',
      path: 'apps/web/src/item.tsx',
      message: 'The item placeholder has no alt text (S3_ENDPOINT unrelated).',
    },
  ];
};

test('alpha.86 B3: группа — от двух находок, называющих одно введённое имя; прочие и старые имена — нет', async () => {
  const findings = reference();
  assert.deepEqual([...findingIdentifiers(findings[0]!)].sort(), ['S3_ENDPOINT', KEY].sort());
  const groups = rootCauseGroups(findings, new Set([KEY]));
  assert.deepEqual(
    findings.map((f) => groups.get(f.id) ?? null),
    [KEY, KEY, KEY, KEY, KEY, null],
  );
  assert.equal(rootCauseGroups(findings, new Set()).size, 0, 'не введён выпуском');
  assert.equal(rootCauseGroups([findings[2]!, findings[5]!], new Set([KEY])).size, 0);
  const r = repo();
  try {
    const base = r.commit(settingsTree());
    const head = r.commit({
      ...settingChange(),
      'src/export.ts': 'export const ORDER_EXPORT_V2 = 1;\n',
    });
    assert.deepEqual(
      [
        ...(await introducedIdentifiers(
          r.root,
          base,
          [KEY, 'S3_ENDPOINT', 'NOT_ADDED_KEY'],
          new Set([KEY, 'S3_ENDPOINT']),
        )),
      ],
      [KEY],
    );
    // Настройки выпуска — по сверке настроек: ключ примера окружения, не
    // константа кода.
    assert.deepEqual(
      [
        ...(await releaseSettingKeys(r.root, base, head, [
          SOURCE,
          'docker-compose.yml',
          'src/export.ts',
        ])),
      ],
      [KEY],
    );
    assert.equal(
      (await introducedIdentifiers(r.root, 'f'.repeat(40), [KEY], new Set([KEY]))).size,
      0,
    );
  } finally {
    r.done();
  }
});

type Finding = CodeReviewRecord['findings'][number];
const finding = (n: number, message: string, more: Partial<Finding> = {}): Finding => ({
  id: digestOf({ f: n }),
  severity: 'blocking',
  status: 'open',
  message,
  path: null,
  line: null,
  openedIn: 1,
  changedIn: 1,
  ...more,
});
const roundOf = (round: number, findings: Finding[]) =>
  ({
    round,
    approved: false,
    head: String(round).repeat(40),
    summary: 's',
    findings,
  }) as unknown as CodeReviewRecord;

test('alpha.86 B3: сводятся только новые находки одного раунда и только по настройке выпуска; оставшийся член группы хранит причину', async () => {
  const r = repo();
  try {
    const base = r.commit(settingsTree());
    const head = r.commit({
      ...settingChange(),
      'src/export.ts': 'export const ORDER_EXPORT_V2 = 1;\n',
    });
    const diff = r.diff(base, head);
    const group = (findings: Finding[], previous: Finding[] = []) =>
      withRootCauses(
        r.root,
        base,
        head,
        [SOURCE, 'docker-compose.yml', READER, 'src/export.ts'],
        diff,
        findings,
        previous,
      );
    assert.ok(addedTokens(diff).has('ORDER_EXPORT_V2'));

    // Раунд 1: две находки о настройке — группа; три о константе — нет.
    const r1 = await group([
      finding(1, `Gate api failed: ${KEY} is not set.`, { openedIn: 1 }),
      finding(2, `${READER} reads ${KEY} without validation.`),
      finding(3, 'Race in ORDER_EXPORT_V2 job.'),
      finding(4, 'Missing auth check on ORDER_EXPORT_V2 route.'),
      finding(5, 'ORDER_EXPORT_V2 payload is not validated.'),
    ]);
    assert.deepEqual(
      r1.map((f) => f.rootCause ?? null),
      [KEY, KEY, null, null, null],
    );

    // Раунд 2: F1 закрыта, F2 открыта одна — хранит причину; новые F6, F7 о
    // той же настройке — своя группа, прежнюю F2 не трогают.
    const r2 = await group(
      [
        { ...r1[0]!, status: 'closed', changedIn: 2 },
        r1[1]!,
        finding(6, `docs do not mention ${KEY}.`, { openedIn: 2, changedIn: 2 }),
        finding(7, `turbo.json does not pass ${KEY}.`, { openedIn: 2, changedIn: 2 }),
      ],
      r1,
    );
    assert.deepEqual(
      r2.map((f) => f.rootCause ?? null),
      [KEY, KEY, KEY, KEY],
    );
    // Новая группа, к которой примкнула прежняя причина, — новая;
    // закрытый член группы при открытой F2 — не закрытие.
    assert.deepEqual(roundBalance(roundOf(2, r2), roundOf(1, r1), { rootCauses: true }), {
      added: 1,
      closed: 0,
    });
    // Без групп (pair, ведущий) — как в alpha.85: по находке.
    assert.deepEqual(roundBalance(roundOf(2, r2), roundOf(1, r1)), { added: 2, closed: 1 });

    // Оставшаяся открытой находка, называющая причину без `rootCause`
    // (запись до этого правила), тоже держит причину открытой.
    const bare = { ...r1[1]! };
    delete bare.rootCause;
    assert.deepEqual(
      roundBalance(roundOf(2, [r2[0]!, bare]), roundOf(1, r1), { rootCauses: true }),
      { added: 0, closed: 0 },
    );
    // Последняя открытая закрыта — группа закрыта одной.
    assert.deepEqual(
      roundBalance(
        roundOf(2, [r2[0]!, { ...r1[1]!, status: 'closed', changedIn: 2 }]),
        roundOf(1, r1),
        { rootCauses: true },
      ),
      { added: 0, closed: 1 },
    );
  } finally {
    r.done();
  }
});

test('alpha.86 B3: пять новых дефектов, называющих не-настройку прежней находки, — пять новых, и остановка «новых больше» срабатывает', async () => {
  const r = repo();
  try {
    const base = r.commit(settingsTree());
    const head = r.commit({
      ...settingChange(),
      'src/export.ts': 'export const ORDER_EXPORT_V2 = 1;\n',
    });
    const diff = r.diff(base, head);
    const files = [SOURCE, 'docker-compose.yml', READER, 'src/export.ts'];
    const old = finding(1, 'ORDER_EXPORT_V2 is exported twice.');
    const r1 = await withRootCauses(r.root, base, head, files, diff, [old], []);
    const fresh = ['race', 'auth check', 'validation', 'retry storm', 'log leak'].map((x, i) =>
      finding(10 + i, `ORDER_EXPORT_V2 ${x} defect.`, { openedIn: 2, changedIn: 2 }),
    );
    const r2 = await withRootCauses(r.root, base, head, files, diff, [r1[0]!, ...fresh], r1);
    assert.ok(
      r2.every((f) => !f.rootCause),
      JSON.stringify(r2),
    );
    const record = roundOf(2, r2);
    assert.deepEqual(roundBalance(record, roundOf(1, r1), { rootCauses: true }), {
      added: 5,
      closed: 0,
    });
    const decision = agentRoundDecision(record, roundOf(1, r1), 5, false);
    assert.equal(decision.kind, 'owner', JSON.stringify(decision));
    assert.match((decision as { reason: string }).reason, /больше новых блокирующих находок \(5\)/);
  } finally {
    r.done();
  }
});

test('alpha.86 B3: сообщение исправлений потока agent — группа одной записью со всеми местами', () => {
  const group = reference().slice(0, 5);
  const record = roundOf(3, [
    ...(group.map((f) => ({
      ...f,
      severity: 'blocking',
      status: 'open',
      line: null,
      openedIn: 3,
      changedIn: 3,
      rootCause: KEY,
    })) as Finding[]),
    {
      ...reference()[5]!,
      severity: 'note',
      status: 'open',
      line: null,
      openedIn: 3,
      changedIn: 3,
    },
  ]);
  const text = fixMessage(record, '# Brief\n');
  assert.match(text, /found 1 blocking defect in your branch/);
  assert.match(
    text,
    new RegExp(`1\\. One root cause: ${KEY}, introduced by this release, is named by 5 findings`),
  );
  for (const f of group) assert.ok(text.includes(`   - [${f.id.slice(0, 8)}]`), f.rule);
  assert.ok(!text.includes('2. '), 'одна запись списка');
  assert.deepEqual(
    groupedBlocking(
      record.findings.filter((f) => f.severity === 'blocking' && f.status === 'open'),
    ).map((g) => [g.rootCause ?? null, g.members.length]),
    [[KEY, 5]],
  );
});

/* ------------------------------------------------------------------ */
/* Сквозной эталонный сценарий через review-release                    */
/* ------------------------------------------------------------------ */

function releaseFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-a86-b-release-')));
  const app = join(root, 'app');
  mkdirSync(app);
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: app,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();
  const commit = (files: Record<string, string>, message: string) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(app, file)), { recursive: true });
      writeFileSync(join(app, file), text);
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const base = commit(
    { 'README.md': 'app\n', 'turbo.json': '{"tasks":{"dev":{"env":["S3_ENDPOINT"]}}}\n' },
    'init',
  );
  const head = commit(settingsTree(), 'settings');
  const scenarioPath = join(root, 'scenario.json');
  const scenario = (s: unknown) => writeFileSync(scenarioPath, JSON.stringify(s));
  // Gate красный, когда код продукта требует настройку, которой окружение
  // gates не даёт (необязательная — зелёный); вывод называет её.
  const gate = `const cfg = '${READER}'; if (require('fs').existsSync(cfg) && !require('fs').readFileSync(cfg, 'utf8').includes('optional')) { console.error('POST /items: 500; backend: ${KEY} is not set, falling back to S3_ENDPOINT'); process.exit(1); } ${junit('<testcase classname="app" name="ok"/>')}`;
  const policy = policyOf((p: Record<string, any>) => {
    p.repositories[0].path = app;
    p.repositories[0].protectedPaths = PROTECTED;
    p.isolation = { mode: 'none', domains: [] };
    p.environment = { values: { FIXTURE_SCENARIO: scenarioPath } };
    p.release = { review: 'required', cleanEnvGates: [] };
    p.review.passes = { release: 'off' };
    const gates = p.repositories[0].gates as Record<string, any>[];
    gates[0]!.command = [process.execPath, '-e', gate];
    gates.push({ ...structuredClone(gates[0]), id: 'api' });
  });
  const targetRef = policy.repositories[0]!.targetRef;
  git('update-ref', targetRef, head);
  const state = join(root, 'state');
  mkdirSync(state);
  const e = engineOf(policy, state);
  const ctx = {
    engine: e.engine,
    policy,
    adapters: {
      codex: cliAdapter('codex', {
        executable: bin('fake-codex'),
        toolProfiles: policy.toolProfiles,
      }),
      claude: cliAdapter('claude', {
        executable: bin('fake-claude'),
        toolProfiles: policy.toolProfiles,
      }),
    },
    stateDir: state,
    repoPath: (path: string) => path,
  };
  const brief = { path: join(root, 'brief.md'), text: '# Items\n\nStore item photos.\n' };
  return {
    engine: e.engine,
    git,
    commit,
    base,
    head,
    targetRef,
    scenario,
    state,
    /** Поток agent — договор из файлов; без `agent` — ревью выпуска ведущего. */
    review: (agent: boolean) =>
      reviewRelease(ctx, agent ? { base, inputs: { brief }, subject: 'a86-b' } : {}),
  };
}

function accept(e: Engine, base: string, sha: string) {
  const a = e.claim('c1')!;
  e.phase(a.id, a.token, 'running', { baseSha: base });
  e.phase(a.id, a.token, 'verifying', { candidateSha: sha });
  for (const phase of ['candidate', 'integration'] as const) {
    if (phase === 'integration') e.phase(a.id, a.token, 'integrating', { integrationSha: sha });
    for (const kind of ['test', 'review'] as const)
      e.evidence(a.id, a.token, {
        kind,
        phase,
        sha,
        gate: kind === 'test' ? 'unit' : 'independent-review',
        passed: true,
        command: ['x'],
        exitCode: 0,
        log: '',
        digest: digestOf(kind + phase),
        summary: 'ok',
        ...(kind === 'review' ? { findings: [] } : {}),
      });
  }
  e.finish(a.id, a.token, sha);
}

const reviewerFinding = (path: string, rule: string, message: string) => ({
  severity: 'blocking',
  message,
  path,
  line: 1,
  rule,
  consequence: null,
  evidence: null,
  reproduction: null,
});

/** Раунд 1 эталонного сценария: одна блокирующая находка reviewer. */
async function firstRound(f: ReturnType<typeof releaseFixture>, agent: boolean) {
  ready(f.engine, graphOf({ a: [] }));
  if (!agent) accept(f.engine, f.base, f.head);
  const internal = reviewerFinding(
    'apps/api/src/storage.config.ts',
    'Storage address',
    'Item URLs in apps/api/src/storage.config.ts use the internal address.',
  );
  f.scenario({ reviewer: [verdict(false, { findings: [internal] }), verdict(true)] });
  const first = await f.review(agent);
  assert.equal(first.approved, false, first.summary);
  const [blocking, ...more] = first.findings.filter(
    (x) => x.status === 'open' && x.severity === 'blocking',
  );
  assert.ok(blocking && !more.length, JSON.stringify(first.findings));
  return { first, blocking };
}

/** Находки reviewer раунда 2 эталонного сценария. */
const secondRoundFindings = () => [
  reviewerFinding(
    'turbo.json',
    'New-setting check',
    `New ${KEY} is lost when started through the root dev script: ${READER} adds it, but the backend env list in turbo.json does not pass it.`,
  ),
  reviewerFinding(
    READER,
    'Defect-class check',
    `The new storage config silently falls back to localhost:9000 when ${KEY} is missing.`,
  ),
  reviewerFinding(
    'docker-compose.yml',
    'Frame condition: do not change the deploy infrastructure',
    `The fix adds ${KEY} to the production compose although the brief forbids touching the deploy infrastructure.`,
  ),
];

/** Запрос reviewer записи раунда (каталог раунда в каталоге состояния). */
function reviewerPrompt(state: string, id: string): string {
  const find = (dir: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory())
        if (entry.name === id) return readFileSync(join(path, 'prompt.txt'), 'utf8');
        else {
          const found = find(path);
          if (found) return found;
        }
    }
    return undefined;
  };
  return find(state) ?? '';
}

test('alpha.86 B2+B3: эталонный сценарий в потоке agent — находок о .harness нет, остальное — одна причина; зелёные gates — заметка', async () => {
  const f = releaseFixture();
  const { first, blocking } = await firstRound(f, true);

  const fixed = f.commit(settingChange(), 'item storage endpoint');
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({
    reviewer: verdict(false, {
      previous: [{ id: blocking.id, status: 'closed', basis: 'a separate endpoint setting' }],
      findings: secondRoundFindings(),
    }),
  });
  const r = await f.review(true);
  assert.equal(codeReviewRecordSchema.safeParse(r).success, true);
  // Reviewer получил защищённые пути политики.
  assert.ok(reviewerPrompt(f.state, r.id).includes(reviewerProtectedPathsText(PROTECTED)));
  const open = r.findings.filter((x) => x.status === 'open' && x.severity === 'blocking');
  assert.deepEqual(
    open.filter((x) => guardedSettingPlace(x.path ?? '', PROTECTED)).map((x) => x.path),
    [],
  );
  assert.deepEqual(
    open.map((x) => [x.rule, x.path]).sort(),
    [
      [`controller-gate:api`, 'gate:api'],
      [`controller-gate:unit`, 'gate:unit'],
      [`controller-setting:${KEY}`, READER],
      [`controller-setting:${KEY}`, 'docs/setup.md'],
      ['Defect-class check', READER],
      ['Frame condition: do not change the deploy infrastructure', 'docker-compose.yml'],
      ['New-setting check', 'turbo.json'],
    ].sort(),
    JSON.stringify(open, null, 1),
  );
  const environment = open.find((x) => x.message.startsWith(PROTECTED_SETTING_TEXT))!;
  assert.equal(environment.path, READER);
  // Gates красные — блокирующая, без хвоста прошедших gates.
  assert.ok(!environment.message.includes(GATES_PASSED_NOTE_TEXT));
  // Все новые блокирующие называют одну настройку выпуска — одна причина.
  assert.deepEqual(
    open.map((x) => x.rootCause ?? null),
    open.map(() => KEY),
  );
  assert.deepEqual(roundBalance(r, first, { rootCauses: true }), { added: 1, closed: 1 });
  const text = fixMessage(r, '# Brief\n', { protectedPaths: PROTECTED });
  assert.match(text, /found 1 blocking defect in your branch/);
  assert.match(
    text,
    new RegExp(`One root cause: ${KEY}, introduced by this release, is named by 7 findings`),
  );
  assert.doesNotMatch(text, new RegExp(`Add ${KEY} to (\\.harness|scripts/worktrees)`));

  // Настройка стала необязательной (существующая настройка), документ её
  // называет: gates зелёные — находка защищённой конфигурации остаётся
  // заметкой, группа закрыта одной.
  const optional = f.commit(
    { [READER]: OPTIONAL_READER, 'docs/setup.md': [...FAMILY, KEY].join(', ') + '\n' },
    'optional endpoint',
  );
  f.git('update-ref', f.targetRef, optional);
  const reviewer = open.filter((x) => !x.rule?.startsWith('controller-'));
  f.scenario({
    reviewer: verdict(true, {
      previous: reviewer.map((x) => ({ id: x.id, status: 'closed', basis: 'optional setting' })),
    }),
  });
  const done = await f.review(true);
  assert.equal(done.approved, true, done.summary);
  const note = done.findings.find((x) => x.id === environment.id)!;
  assert.deepEqual([note.status, note.severity, note.changedIn], ['open', 'note', 3]);
  assert.ok(note.message.endsWith(GATES_PASSED_NOTE_TEXT), note.message);
  assert.equal(settingMissSource(note.message), SOURCE);
  assert.deepEqual(roundBalance(done, r, { rootCauses: true }), { added: 0, closed: 1 });
  assert.equal(agentRoundDecision(done, r, 3, false).kind, 'done');
});

test('alpha.86 B2: записанный прошедший полный прогон gates на head — тоже заметка, не блокирующая', async () => {
  const f = releaseFixture();
  const { blocking } = await firstRound(f, true);
  // Раунд 2 сразу с необязательной настройкой: gates зелёные.
  const fixed = f.commit(
    { ...settingChange(OPTIONAL_READER), 'docs/setup.md': [...FAMILY, KEY].join(', ') + '\n' },
    'optional endpoint',
  );
  f.git('update-ref', f.targetRef, fixed);
  // Попытка без раунда: reviewer падает, полный прогон gates записан.
  f.scenario({ reviewer: { stderrPulses: { everyMs: 5, forMs: 10 } } });
  await assert.rejects(f.review(true));
  f.scenario({
    reviewer: verdict(true, {
      previous: [{ id: blocking.id, status: 'closed', basis: 'a separate endpoint setting' }],
    }),
  });
  const r = await f.review(true);
  // Прогон не этого ревью: записанный.
  assert.equal(r.gatesRun, undefined, JSON.stringify(r.gatesRun));
  assert.equal(r.gates?.passed, true);
  const environment = r.findings.find((x) => x.message.startsWith(PROTECTED_SETTING_TEXT))!;
  assert.ok(environment, JSON.stringify(r.findings, null, 1));
  assert.deepEqual([environment.status, environment.severity], ['open', 'note']);
  assert.ok(environment.message.endsWith(GATES_PASSED_NOTE_TEXT));
  assert.equal(r.approved, true, r.summary);
});

test('alpha.86: ревью выпуска вне потока agent не группирует — баланс pair и ведущего как в alpha.85', async () => {
  const f = releaseFixture();
  const { first, blocking } = await firstRound(f, false);
  const fixed = f.commit(settingChange(), 'item storage endpoint');
  f.git('update-ref', f.targetRef, fixed);
  f.scenario({
    reviewer: verdict(false, {
      previous: [{ id: blocking.id, status: 'closed', basis: 'a separate endpoint setting' }],
      findings: secondRoundFindings(),
    }),
  });
  const r = await f.review(false);
  const open = r.findings.filter((x) => x.status === 'open' && x.severity === 'blocking');
  assert.equal(open.length, 7, JSON.stringify(open, null, 1));
  assert.ok(
    r.findings.every((x) => x.rootCause === undefined),
    'без rootCause',
  );
  // Правило настроек и защищённые пути — во всех потоках.
  assert.ok(open.some((x) => x.message.startsWith(PROTECTED_SETTING_TEXT)));
  assert.deepEqual(roundBalance(r, first), { added: 7, closed: 1 });
});

test('смена веса открытой находки — не новая находка: заметка, ставшая блокирующей, не добавлена; блокирующая, ставшая заметкой, — закрыта (agent и pair)', () => {
  const setting = (severity: 'note' | 'blocking', changedIn: number) =>
    finding(1, `${PROTECTED_SETTING_TEXT} ${KEY}.`, {
      severity,
      openedIn: 1,
      changedIn,
    });
  const fixed = finding(2, 'Upload ignores the size limit.', { openedIn: 1 });
  // Раунд 2: находка настройки — заметка (полные gates прошли).
  const r2 = roundOf(2, [setting('note', 2), fixed]);
  // Раунд 3: исправление закрыло находку reviewer и принесло одну новую;
  // полные gates упали — заметка настройки снова блокирующая.
  const r3 = roundOf(3, [
    setting('blocking', 3),
    { ...fixed, status: 'closed', changedIn: 3 },
    finding(3, 'Thumbnail job leaks a temp file.', { openedIn: 3, changedIn: 3 }),
  ]);
  for (const options of [{ rootCauses: true }, {}])
    assert.deepEqual(
      roundBalance(r3, r2, options),
      { added: 1, closed: 1 },
      JSON.stringify(options),
    );
  assert.equal(agentRoundDecision(r3, r2, 5, false).kind, 'fix');
  // Обратно: блокирующая стала заметкой — закрыта для баланса.
  const r4 = roundOf(4, [setting('note', 4), r3.findings[1]!, r3.findings[2]!]);
  for (const options of [{ rootCauses: true }, {}])
    assert.deepEqual(
      roundBalance(r4, r3, options),
      { added: 0, closed: 1 },
      JSON.stringify(options),
    );
});

test('группа прежнего раунда закрыта, когда закрыты её находки, даже если новая несвязанная находка упоминает ту же настройку', () => {
  const r1 = roundOf(1, [
    finding(1, `Gate api failed: ${KEY} is not set.`, { rootCause: KEY }),
    finding(2, `${READER} reads ${KEY} without validation.`, { rootCause: KEY }),
  ]);
  const r2 = roundOf(2, [
    { ...r1.findings[0]!, status: 'closed', changedIn: 2 },
    { ...r1.findings[1]!, status: 'closed', changedIn: 2 },
    finding(3, `Now that ${KEY} is set, the retry loop never backs off.`, {
      openedIn: 2,
      changedIn: 2,
    }),
  ]);
  assert.deepEqual(roundBalance(r2, r1, { rootCauses: true }), { added: 1, closed: 1 });
  assert.equal(agentRoundDecision(r2, r1, 5, false).kind, 'fix');
});
