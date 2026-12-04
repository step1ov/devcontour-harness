/**
 * 0.1.0-alpha.84, раунд ревью выпуска: слияние находок двух первых проходов
 * по месту (тот же путь, строки рядом — при любом тексте). Интеграция с
 * `review-release` — в review-release.test.ts.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewResult } from '../src/contracts/index.ts';
import { mergeFirstPassFindings, sameDefect } from '../src/control/review-code.ts';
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
