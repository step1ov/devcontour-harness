/**
 * 0.1.0-alpha.88: агент получает классы дефектов ревью выпуска в первом
 * запросе и в каждом сообщении исправлений (P22c-2) — из одного источника
 * с запросом ревью; сообщение исправлений требует наименьшей правки
 * (P22b-3); `name:` верхнего уровня файла, который поднимает только
 * `harness env-up`, не общий у прогонов (P22c-1).
 */
import './temp-scope.ts';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import type { CodeReviewRecord } from '../src/contracts/index.ts';
import { MINIMAL_FIX_TEXT, answerMessage, firstPrompt, fixMessage } from '../src/control/agent.ts';
import {
  AGENT_DEFECT_CLASSES_TEXT,
  KNOWN_DEFECT_CLASS_LIST,
  RELEASE_DEFECT_CLASS_LIST,
} from '../src/control/defect-classes.ts';
import { RELEASE_DEFECT_CLASSES_TEXT, SECOND_FIRST_PASS_TEXT } from '../src/control/review-code.ts';
import {
  composeFilesOfCommand,
  composeSharedParts,
  harnessEnvCommand,
} from '../src/environment/compose-check.ts';
import { policyOf } from './engine-fixture.ts';

const BRIEF = '# Photos\n\nAdd photos.\n';

const record = {
  round: 2,
  head: 'a'.repeat(40),
  summary: 'not approved',
  findings: [
    {
      id: 'f'.repeat(16),
      severity: 'blocking',
      status: 'open',
      rule: 'tests',
      path: 'src/photos.test.ts',
      line: 3,
      message: 'POSTGRES_HOST ?? localhost',
    },
  ],
} as unknown as CodeReviewRecord;

test('alpha.88 P22c-2: классы дефектов ревью — в первом запросе агента и в сообщении исправлений, из того же источника, что запрос ревью', () => {
  const repo = policyOf().repositories[0]!;
  const first = firstPrompt({
    brief: BRIEF,
    briefPath: '/brief.md',
    repo,
    branch: 'release',
    base: 'b'.repeat(40),
    maxRounds: 3,
  });
  const fix = fixMessage(record, BRIEF);
  for (const [what, text] of [
    ['первый запрос', first],
    ['сообщение исправлений', fix],
  ] as const) {
    assert.ok(text.includes(AGENT_DEFECT_CLASSES_TEXT), what);
    assert.equal(text.split(AGENT_DEFECT_CLASSES_TEXT).length - 1, 1, `${what}: один раз`);
  }
  assert.match(AGENT_DEFECT_CLASSES_TEXT, /fall back to standard ports, default hosts/);
  assert.match(AGENT_DEFECT_CLASSES_TEXT, /search your diff/);
  // Один источник: тексты ревью собраны из тех же списков.
  assert.ok(RELEASE_DEFECT_CLASSES_TEXT.includes(RELEASE_DEFECT_CLASS_LIST));
  assert.ok(SECOND_FIRST_PASS_TEXT.includes(KNOWN_DEFECT_CLASS_LIST));
  assert.ok(AGENT_DEFECT_CLASSES_TEXT.includes(RELEASE_DEFECT_CLASS_LIST));
  assert.ok(AGENT_DEFECT_CLASSES_TEXT.includes(KNOWN_DEFECT_CLASS_LIST));
  // Текст запроса ревью — тот же, что в alpha.87 (побайтно).
  assert.equal(
    createHash('sha256')
      .update(RELEASE_DEFECT_CLASSES_TEXT + '|' + SECOND_FIRST_PASS_TEXT)
      .digest('hex'),
    '4b2193479862b6e595a862a2c20bfc25732f04c5814162e19651dc5bc19f0ea9',
  );
  // Правило настройки — уже в первом запросе.
  assert.match(AGENT_DEFECT_CLASSES_TEXT, /does not update in every place it lives/);
  // Ответ владельца — без списка: он не о находках.
  assert.ok(!answerMessage('q?', 'a', BRIEF).includes(AGENT_DEFECT_CLASSES_TEXT));
});

test('alpha.88 P22b-3: сообщение исправлений требует наименьшей правки, которая снимает находку', () => {
  const fix = fixMessage(record, BRIEF);
  assert.ok(fix.includes(MINIMAL_FIX_TEXT), fix);
  assert.match(MINIMAL_FIX_TEXT, /smallest change/);
  assert.match(MINIMAL_FIX_TEXT, /tables, migrations/);
  assert.match(MINIMAL_FIX_TEXT, /say in your final message why/);
  assert.match(
    MINIMAL_FIX_TEXT,
    /one root cause, the smallest change is the one that removes that cause/,
  );
});

test('alpha.88 P22c-1: name: файла под harness env-up не общий; container_name и порт хоста числом — общие и там', () => {
  const step = ['/x/node_modules/.bin/harness', 'env-up', '--file', 'c.yml', '--wait', '120'];
  assert.equal(harnessEnvCommand(step), true);
  assert.equal(harnessEnvCommand(['docker', 'compose', '-f', 'c.yml', 'up']), false);
  assert.deepEqual(
    composeFilesOfCommand(step, '/r', () => true),
    ['/r/c.yml'],
  );
  const named = "name: 'app-dev'\nservices:\n  db:\n    image: postgres:16\n";
  const none = new Set<string>();
  assert.deepEqual(composeSharedParts('c.yml', named, none), ['c.yml: name: app-dev']);
  assert.deepEqual(composeSharedParts('c.yml', named, none, { projectOverridden: true }), []);
  const fixed =
    'name: app\nservices:\n  db:\n    image: postgres:16\n    container_name: app-db\n    ports:\n      - "5432:5432"\n';
  assert.deepEqual(composeSharedParts('c.yml', fixed, none, { projectOverridden: true }), [
    'c.yml: services.db.container_name',
    'c.yml: services.db.ports 5432:5432',
  ]);
});
