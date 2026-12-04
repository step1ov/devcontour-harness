/**
 * 0.1.0-alpha.83: стоимость ревью. Статическая пропущенная находка второго
 * прохода не снимает одобрение первого; отказ называет свои находки; один
 * дефект двух первых проходов — одна находка; второй первый проход — свой
 * угол; исправление выпуска в solo — без ревью сдачи.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  executedMissed,
  handoverReviewOn,
  mergePasses,
  refutePromptText,
  refuteResultSchema,
  rejectSummary,
  reviewPassesRecordSchema,
  workSeenSchema,
  type ReviewResult,
} from '../src/contracts/index.ts';
import { refuteOutputSchema } from '../src/agents/schemas.ts';
import {
  mergeFirstPassFindings,
  releaseDeltaText,
  sameDefect,
  SECOND_FIRST_PASS_TEXT,
} from '../src/control/review-code.ts';
import { RELEASE_FIX_SETTING_TEXT, soloWriterText } from '../src/thin/prompt.ts';
import { standaloneInstructions } from '../src/planning/standalone.ts';
import { implement, runAll, setup } from './runner-fixture.ts';
import { close, verdict } from './review-fixture.ts';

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

test('alpha.83: статическая пропущенная находка против одобрения — заметка; исполненная — блокирующая; против отказа — блокирующая', () => {
  const missed = (command?: string | null) =>
    refuteResultSchema.parse({
      summary: 'второй проход',
      verdicts: [],
      missed: [
        {
          message: 'user_settings: второй INSERT нарушает уникальность',
          path: 'src/db.ts',
          line: 7,
          rule: 'unique',
          evidence: 'INSERT INTO user_settings',
          ...(command !== undefined ? { command } : {}),
        },
      ],
    });
  const approving = { approved: true, findings: [], reopened: false };
  for (const command of [undefined, null, '   ']) {
    const m = mergePasses(approving, missed(command), 'always');
    assert.equal(m.approved, true, 'статическая находка одобрение не снимает');
    assert.equal(m.missed, 0);
    assert.equal(m.advisory, 1);
    assert.equal(m.findings[0]!.severity, 'note');
    assert.match(m.findings[0]!.message, /^\[advisory: второй проход, без исполненной проверки\]/);
  }
  const run = mergePasses(approving, missed('grep -n user_settings src/db.ts'), 'always');
  assert.equal(run.approved, false, 'исполненная находка снимает одобрение');
  assert.equal(run.missed, 1);
  assert.equal(run.advisory, 0);
  const rejecting = mergePasses(
    { approved: false, findings: [f({ message: 'A' })], reopened: false },
    missed(null),
    'always',
  );
  assert.equal(rejecting.missed, 1, 'против отказа статическая находка — блокирующая');
  assert.equal(rejecting.advisory, 0);
  assert.equal(executedMissed({ command: 'curl -s http://127.0.0.1' }), true);
  assert.equal(executedMissed({}), false);
  // Схемы: команда в wire-схеме обязательна (null — статическая), запись — счёт заметок.
  const ajv = new Ajv2020({ strict: false });
  const item = { message: 'x y z', path: null, line: null, rule: null, evidence: null };
  assert.equal(
    ajv.validate(refuteOutputSchema, { summary: 's', verdicts: [], missed: [item] }),
    false,
  );
  assert.ok(
    ajv.validate(refuteOutputSchema, {
      summary: 's',
      verdicts: [],
      missed: [{ ...item, command: null }],
    }),
  );
  assert.ok(
    reviewPassesRecordSchema.safeParse({
      mode: 'always',
      source: 'default',
      status: 'ran',
      first: 0,
      confirmed: 0,
      refuted: [],
      missed: 0,
      advisory: 1,
      overturned: false,
    }).success,
  );
  assert.match(refutePromptText([], 'always'), /set `command` to null/);
  assert.match(refutePromptText([], 'always'), /recorded as advisory, not blocking/);
});

test('alpha.83: причина отказа после одобрения — свои блокирующие находки', () => {
  const text = rejectSummary([
    f({ message: 'crypto.randomUUID по HTTP', path: 'web/id.ts', line: 3 }),
    f({ severity: 'note', message: 'стиль' }),
  ]);
  assert.match(text, /блокирующих находок 1: web\/id\.ts:3: crypto\.randomUUID по HTTP/);
  assert.doesNotMatch(text, /стиль/);
  // Ревью alpha.83 N1: отказ держат прежние снова открытые находки.
  const reopened = rejectSummary([f({ severity: 'note', message: 'стиль' })]);
  assert.match(reopened, /новых блокирующих находок нет, отказ держат прежние/);
  assert.doesNotMatch(reopened, /блокирующих находок 0/);
});

test('alpha.83: один дефект двух первых проходов — одна находка с более строгой оценкой', () => {
  const s = 'subject';
  // Тот же путь и правило, строки рядом, текст похож (от 0.3).
  assert.equal(
    sameDefect(
      s,
      f({
        path: 'src/a.ts',
        rule: 'Unique',
        line: 4,
        message: 'user_settings second insert fails',
      }),
      f({
        path: './src/a.ts',
        rule: 'unique ',
        line: 6,
        message: 'singleton user_settings insert conflicts',
      }),
    ),
    true,
  );
  // alpha.84 (B3): тот же путь и строки рядом — один дефект при любом тексте
  // (было: ревью alpha.83 S2 — два дефекта); оба текста и оба правила остаются.
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', rule: 'security', line: 10, message: 'token logged to console' }),
      f({ path: 'src/a.ts', rule: 'security', line: 12, message: 'CSRF check missing on form' }),
    ),
    true,
  );
  const security = mergeFirstPassFindings(
    s,
    [f({ path: 'src/a.ts', rule: 'security', line: 10, message: 'token logged to console' })],
    [f({ path: 'src/a.ts', rule: 'security', line: 12, message: 'CSRF check missing on form' })],
  );
  assert.equal(security.all.length, 1, 'security в строках 10 и 12 — одна находка');
  assert.equal(security.added, 0);
  assert.match(security.all[0]!.message, /token logged.*\nAlso reported by the other pass: CSRF/s);
  // Общее правило одного файла само не сливает: строки далеко — разные
  // дефекты; без строки — нужен и похожий текст (ревью a83).
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', rule: 'correctness', line: 10, message: 'token logged to console' }),
      f({ path: 'src/a.ts', rule: 'correctness', line: 80, message: 'cleanup races session' }),
    ),
    false,
  );
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', rule: 'correctness', message: 'token logged to console' }),
      f({ path: 'src/a.ts', rule: 'correctness', message: 'cleanup races session' }),
    ),
    false,
  );
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', rule: 'unique', message: 'user_settings insert conflicts' }),
      f({
        path: 'src/a.ts',
        rule: 'unique',
        line: 5,
        message: 'user_settings insert conflicts twice',
      }),
    ),
    true,
    'без строки — правило и похожий текст',
  );
  // Тот же путь, строки рядом, похожий текст.
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', line: 10, message: 'session cleanup races with active session' }),
      f({ path: 'src/a.ts', line: 12, message: 'cleanup races with an active session token' }),
    ),
    true,
  );
  // Строки далеко — разные при похожем тексте.
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', line: 10, message: 'session cleanup races with active session' }),
      f({ path: 'src/a.ts', line: 40, message: 'session cleanup races with an active session' }),
    ),
    false,
  );
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', line: 10, message: 'session cleanup races' }),
      f({ path: 'src/a.ts', line: 11, message: 'missing env variable in compose' }),
    ),
    true,
    'alpha.84 (B3): строки рядом — один дефект при любом тексте',
  );
  assert.equal(
    sameDefect(
      s,
      f({ path: 'src/a.ts', rule: 'r', message: 'first text' }),
      f({ path: 'src/b.ts', rule: 'r', message: 'other text' }),
    ),
    false,
  );
  const { all, added } = mergeFirstPassFindings(
    s,
    [
      f({
        severity: 'note',
        path: 'src/a.ts',
        rule: 'unique',
        line: 3,
        message: 'user_settings second insert',
      }),
      f({ message: 'B' }),
      f({ path: 'src/c.ts', line: 7, message: 'session cleanup races with active session' }),
    ],
    [
      f({ path: 'src/a.ts', rule: 'unique', line: 5, message: 'user_settings insert conflicts' }),
      f({ message: 'B' }),
      f({ message: 'C' }),
      f({ path: 'src/c.ts', line: 8, message: 'session cleanup races with an active session' }),
    ],
  );
  // Поглощённый текст заметно другой — дописан к оставленной (ревью alpha.83
  // S2); тот же или почти тот же — нет.
  assert.deepEqual(
    all.map((x) => [x.severity, x.message]),
    [
      [
        'blocking',
        'user_settings insert conflicts\nAlso reported by the other pass: user_settings second insert',
      ],
      ['blocking', 'B'],
      ['blocking', 'session cleanup races with active session'],
      ['blocking', 'C'],
    ],
  );
  assert.equal(added, 1);
});

test('alpha.83: второй первый проход — чек-лист договора и классы дефектов; раунд 2+ — класс исправленного', () => {
  for (const re of [
    /RELEASE CONTRACT above/,
    /acceptance criterion/,
    /owner answer/,
    /secure context/,
    /crypto\.randomUUID/,
    /unique constraints/,
    /LAN or offline/,
    /expiry and cleanup/,
    /not updated in every place it lives/,
    /fixed at one line but not by class/,
  ])
    assert.match(SECOND_FIRST_PASS_TEXT, re);
  const delta = releaseDeltaText(
    { from: 'a'.repeat(40), files: 1, names: ['x'], digest: 'd', diff: '+x' },
    1,
  );
  assert.match(delta, /Fixed-class check: for every defect this delta fixes/);
});

test('alpha.83: правило ревью сдачи — исправление выпуска в solo без ревью при любых метках', () => {
  const solo = { harnessMode: 'thin' as const, thinFlow: 'solo' as const };
  assert.equal(handoverReviewOn(solo, ['auth']), true);
  assert.equal(handoverReviewOn(solo, ['auth'], true), false);
  assert.equal(handoverReviewOn(solo, undefined, false), false);
  assert.equal(handoverReviewOn({ harnessMode: 'thin' }, ['auth'], true), true, 'works — всегда');
  assert.ok(
    workSeenSchema.safeParse({ at: new Date().toISOString(), graphId: 'g', releaseFix: 'RR-1' })
      .success,
  );
});

test('alpha.83: тексты — настройка во все места у исправления, чувствительная метка только у кода auth/security/payments', () => {
  const fix = soloWriterText(true, [], undefined, []);
  assert.ok(fix.includes(RELEASE_FIX_SETTING_TEXT));
  // Правило — по признаку, отдельно от списка дешёвых gates (ревью a83).
  assert.ok(!soloWriterText(true, [], undefined, [], false).includes(RELEASE_FIX_SETTING_TEXT));
  assert.ok(
    soloWriterText(true, [], undefined, undefined, true).includes(RELEASE_FIX_SETTING_TEXT),
  );
  assert.match(
    RELEASE_FIX_SETTING_TEXT,
    /environment example.*compose.*config schema.*docs.*tests/,
  );
  assert.ok(
    !soloWriterText(true, []).includes(RELEASE_FIX_SETTING_TEXT),
    'не исправление — без текста',
  );
  const lead = standaloneInstructions({ requirements: [] }).join('\n');
  assert.match(
    lead,
    /Sensitive labels: put "security", "auth" or "payments" in labels only on a task that itself changes/,
  );
  assert.match(lead, /does not copy the labels of the work it fixes/);
});

// Ревью попытки: одобрение первого прохода и пропущенная находка второго
// (второй проход always: `code: 'always'` без чувствительной метки; с меткой
// security — строгий режим, ревью alpha.83 S3).
async function refuted(command: string | null, labels?: string[]) {
  const ctx = setup({
    scenario: {
      writer: [implement()],
      // Фаза интеграции называет состояние заметки фазы кандидата.
      reviewer: [
        verdict(true, { summary: 'No blocking findings established' }),
        verdict(true, { previous: [close(0, 'заметка второго прохода, не дефект')] }),
      ],
      refuter: [
        {
          result: {
            summary: 'пропущено',
            verdicts: [],
            missed: [
              {
                message: 'Токен пишется в журнал',
                path: 'src/greet.js',
                line: 1,
                rule: null,
                evidence: 'console.log(token)',
                command,
              },
            ],
          },
        },
        { result: { summary: 'нет', verdicts: [], missed: [] } },
      ],
    } as never,
    policy: (p) => {
      p.maxAttempts = 1;
      (p as { review: { passes?: unknown } }).review.passes = { code: 'always' };
    },
    graph: (g) => {
      if (labels) (g as { orders: { labels?: string[] }[] }).orders[0]!.labels = labels;
    },
  });
  await runAll(ctx);
  return ctx.engine.read((v) => v.attempts('add-greeting')[0]!);
}

test('alpha.83: ревью попытки — статическая пропущенная находка не отклоняет одобрение; исполненная — отказ со своей причиной', async () => {
  const ok = await refuted(null);
  assert.equal(ok.status, 'succeeded', ok.error);
  const r = ok.evidence.find((e) => e.kind === 'review')!;
  assert.equal(r.passed, true);
  assert.equal(r.reviewPasses?.advisory, 1);
  assert.equal(r.findings?.[0]?.severity, 'note');
  assert.match(r.summary ?? '', /без исполненной проверки \(заметки\) 1/);

  const bad = await refuted('grep -n token src/greet.js');
  assert.equal(bad.failureKind, 'review', bad.error);
  assert.doesNotMatch(bad.error ?? '', /No blocking findings/, 'причина — не сводка одобрения');
  assert.match(bad.error ?? '', /src\/greet\.js:1: Токен пишется в журнал/);

  // Ревью alpha.83 S3: работа с меткой security — статическая находка блокирует.
  const strict = await refuted(null, ['security']);
  assert.equal(strict.failureKind, 'review', strict.error);
  const s3 = strict.evidence.find((e) => e.kind === 'review')!;
  assert.equal(s3.reviewPasses?.sensitive, 'security');
  assert.equal(s3.reviewPasses?.missed, 1);
  assert.equal(s3.reviewPasses?.advisory, undefined);
  assert.match(strict.error ?? '', /src\/greet\.js:1: Токен пишется в журнал/);
});
