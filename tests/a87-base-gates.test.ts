/**
 * 0.1.0-alpha.87 B1: итог gates на базе выпуска (`baseGatesResult`) —
 * самый поздний записанный полный прогон `harness gates` на SHA из файлов
 * итога `gates-at/<id>/result.json`; строка «gates красные на базе» для журнала
 * `agent drive` и заметка «gates red at base» первого хода агента.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseGatesResult } from '../src/control/base-gates.ts';
import { redAtBase, redAtBaseLine, redAtBasePrompt } from '../src/control/base-gates-note.ts';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function stateDir() {
  return realpathSync(mkdtempSync(join(tmpdir(), 'harness-a87-base-gates-')));
}

function run(
  state: string,
  id: string,
  options: {
    sha?: string;
    at: string;
    gates: [string, string][];
    failFast?: boolean;
    interrupted?: string;
    file?: string;
  },
) {
  const logs = join(state, 'gates-at', id);
  mkdirSync(join(logs, 'artifacts'), { recursive: true });
  const data = {
    id,
    repositoryId: 'app',
    sha: options.sha ?? SHA,
    passed: options.gates.every(([, s]) => s === 'passed'),
    failFast: Boolean(options.failFast),
    ...(options.interrupted ? { interrupted: options.interrupted } : {}),
    durationMs: 1,
    gates: options.gates.map(([gate, status]) => ({
      gate,
      status,
      ...(status === 'passed' || status === 'failed'
        ? { exitCode: status === 'passed' ? 0 : 1, log: join(logs, 'artifacts', `${gate}.log`) }
        : {}),
    })),
    logs,
  };
  writeFileSync(
    join(logs, options.file ?? 'result.json'),
    JSON.stringify({ at: options.at, data }, null, 2),
  );
  return logs;
}

test('alpha.87 B1: нет каталога gates-at или прогона на SHA — null', () => {
  const state = stateDir();
  assert.equal(baseGatesResult(state, SHA), null);
  run(state, 'GA-other', { sha: OTHER, at: '2026-12-07T01:00:00Z', gates: [['unit', 'failed']] });
  assert.equal(baseGatesResult(state, SHA), null);
  assert.equal(baseGatesResult(state, ''), null);
});

test('alpha.87 B1: самый поздний полный прогон на SHA; прерванный, --fail-fast, одного gate, чистого окружения и битый файл — не в счёт', () => {
  const state = stateDir();
  run(state, 'GA-early', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'failed'],
      ['browser', 'failed'],
    ],
  });
  const latest = run(state, 'GA-latest', {
    at: '2026-12-07T02:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'passed'],
      ['browser', 'failed'],
    ],
  });
  // Позже, но не полные или не итог полного набора.
  run(state, 'GA-single', { at: '2026-12-07T03:00:00Z', gates: [['browser', 'passed']] });
  run(state, 'GA-fail-fast', {
    at: '2026-12-07T03:10:00Z',
    failFast: true,
    gates: [
      ['build', 'failed'],
      ['unit', 'skipped'],
      ['browser', 'skipped'],
    ],
  });
  run(state, 'GA-interrupted', {
    at: '2026-12-07T03:20:00Z',
    interrupted: 'SIGINT',
    gates: [
      ['build', 'cancelled'],
      ['unit', 'not-run'],
      ['browser', 'not-run'],
    ],
  });
  run(state, 'GA-clean', {
    at: '2026-12-07T03:30:00Z',
    file: 'clean-env.json',
    gates: [
      ['build', 'passed'],
      ['unit', 'passed'],
      ['browser', 'passed'],
    ],
  });
  mkdirSync(join(state, 'gates-at', 'GA-broken'));
  writeFileSync(join(state, 'gates-at', 'GA-broken', 'result.json'), '{not json');
  mkdirSync(join(state, 'gates-at', 'clean-env-cache'));

  const result = baseGatesResult(state, SHA);
  assert.ok(result);
  assert.equal(result.runId, 'GA-latest');
  assert.equal(result.logPath, latest);
  assert.deepEqual(
    result.gates.map((g) => [g.id, g.status]),
    [
      ['build', 'passed'],
      ['unit', 'passed'],
      ['browser', 'failed'],
    ],
  );
  assert.equal(result.gates[2]!.logPath, join(latest, 'artifacts', 'browser.log'));
});

test('alpha.87 B1: строка «gates красные на базе» называет красные gates и журнал прогона; зелёная база — без строки', () => {
  const state = stateDir();
  assert.equal(redAtBase(state, SHA), undefined, 'нет прогона — нет строки');
  run(state, 'GA-green', {
    sha: OTHER,
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['covered', 'skipped-covered'],
    ],
  });
  assert.equal(redAtBase(state, OTHER), undefined, 'все зелёные — нет строки');
  const logs = run(state, 'GA-red', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'failed'],
      ['browser', 'failed'],
    ],
  });
  const red = redAtBase(state, SHA);
  assert.deepEqual(red, { gates: ['unit', 'browser'], log: logs });
  assert.equal(redAtBaseLine(red!), `gates красные на базе: unit, browser (${logs})`);
  const note = redAtBasePrompt(red!);
  assert.ok(note.startsWith(`Note: gates red at base: unit, browser (${logs}).`));
  assert.match(note, /still needs every gate green/);
});
