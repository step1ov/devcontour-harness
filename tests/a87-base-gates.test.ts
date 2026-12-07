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
import {
  baseGatesResult,
  failingCases,
  redGates,
  sameFailuresAsBase,
} from '../src/control/base-gates.ts';
import { gateDigest, type GatePolicy } from '../src/contracts/policy.ts';
import { redAtBase, redAtBaseLine, redAtBasePrompt } from '../src/control/base-gates-note.ts';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

/** Gate политики: определение — команда (digest всего объекта). */
const GATE = (id: string, command = ['npm', 'run', id]) =>
  ({ id, command, timeoutMs: 60_000 }) as unknown as GatePolicy;
const REPO = {
  id: 'app',
  gates: ['build', 'unit', 'browser', 'covered'].map((id) => GATE(id)),
};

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
    repositoryId?: string;
    /** Определение gate в прогоне (по умолчанию — как у `GATE(id)`). */
    definitions?: Record<string, string | null>;
    failedTests?: Record<string, string[]>;
  },
) {
  const logs = join(state, 'gates-at', id);
  mkdirSync(join(logs, 'artifacts'), { recursive: true });
  const data = {
    id,
    repositoryId: options.repositoryId ?? 'app',
    sha: options.sha ?? SHA,
    passed: options.gates.every(([, s]) => s === 'passed'),
    failFast: Boolean(options.failFast),
    ...(options.interrupted ? { interrupted: options.interrupted } : {}),
    durationMs: 1,
    gates: options.gates.map(([gate, status]) => ({
      gate,
      status,
      ...(options.definitions?.[gate] === null
        ? {}
        : { definition: options.definitions?.[gate] ?? gateDigest(GATE(gate)) }),
      ...(options.failedTests?.[gate]
        ? { failureSummary: { tests: options.failedTests[gate] } }
        : {}),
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
  assert.equal(redAtBase(state, SHA, REPO), undefined, 'нет прогона — нет строки');
  run(state, 'GA-green', {
    sha: OTHER,
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['covered', 'skipped-covered'],
    ],
  });
  assert.equal(redAtBase(state, OTHER, REPO), undefined, 'все зелёные — нет строки');
  const logs = run(state, 'GA-red', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'failed'],
      ['browser', 'failed'],
    ],
  });
  const red = redAtBase(state, SHA, REPO);
  assert.deepEqual(red, { gates: ['unit', 'browser'], log: logs });
  assert.equal(redAtBaseLine(red), `gates красные на базе: unit, browser (${logs})`);
  const note = redAtBasePrompt(red);
  assert.ok(note.startsWith(`Note: gates red at base: unit, browser (${logs}).`));
  assert.match(note, /still needs every gate green/);
});

test('alpha.87 B1: прогон другого репозитория на том же SHA — не итог базы этого', () => {
  const state = stateDir();
  run(state, 'GA-web', {
    repositoryId: 'web',
    at: '2026-12-07T02:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'failed'],
    ],
  });
  assert.equal(baseGatesResult(state, SHA, { repositoryId: 'app' }), null);
  assert.equal(redAtBase(state, SHA, REPO), undefined, 'красный unit чужого репозитория — не база');
  const own = run(state, 'GA-app', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'passed'],
      ['browser', 'failed'],
    ],
  });
  // Позже записанный прогон другого репозитория не вытесняет свой.
  const result = baseGatesResult(state, SHA, { repositoryId: 'app' });
  assert.equal(result?.runId, 'GA-app');
  assert.deepEqual(redAtBase(state, SHA, REPO), { gates: ['browser'], log: own });
});

test('alpha.87 B1: gate с другим определением, без записанного определения или без пары в политике — не красный на базе', () => {
  const state = stateDir();
  run(state, 'GA-red', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'failed'],
      ['unit', 'failed'],
      ['browser', 'failed'],
      ['legacy', 'failed'],
    ],
    definitions: { unit: gateDigest(GATE('unit', ['npm', 'run', 'unit:old'])), browser: null },
  });
  const result = baseGatesResult(state, SHA, { repositoryId: 'app' });
  assert.deepEqual(
    redGates(result, REPO.gates).map((g) => g.id),
    ['build'],
    'unit — другое определение, browser — без определения, legacy — нет в политике',
  );
  assert.deepEqual(redAtBase(state, SHA, REPO)?.gates, ['build']);
});

test('alpha.87 B1: gate, которого нет на базе (добавлен выпуском), не помечен; прочие помечены', () => {
  const state = stateDir();
  run(state, 'GA-red', {
    at: '2026-12-07T01:00:00Z',
    gates: [
      ['build', 'passed'],
      ['unit', 'failed'],
    ],
  });
  const result = baseGatesResult(state, SHA, { repositoryId: 'app' });
  assert.deepEqual(
    redGates(result, [...REPO.gates, GATE('e2e')]).map((g) => g.id),
    ['unit'],
  );
});

test('alpha.87 A2: упавшие на голове тесты — все среди упавших на базе только по полным отчётам JUnit обеих сторон; выжимка провала и разные коды выхода — нет', () => {
  const dir = stateDir();
  const report = (name: string, failed: string[], passed: string[] = []) => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(
      join(d, 'unit.xml'),
      `<testsuite>${failed.map((t) => `<testcase classname="app" name="${t}"><failure message="x"/></testcase>`).join('')}${passed.map((t) => `<testcase classname="app" name="${t}"/>`).join('')}</testsuite>`,
    );
    return join(d, 'unit.log');
  };
  const base = { id: 'unit', logPath: report('base', ['env', 'clock']) };
  assert.deepEqual([...(failingCases(base) ?? [])], ['app.env', 'app.clock']);
  assert.equal(
    sameFailuresAsBase({ id: 'unit', logPath: report('same', ['env'], ['list']) }, base),
    true,
  );
  assert.equal(
    sameFailuresAsBase({ id: 'unit', logPath: report('more', ['env', 'list']) }, base),
    false,
    'новый упавший тест — выпуска',
  );
  // Тот же упавший тест, но коды выхода разные: gate упал и по другой причине.
  assert.equal(
    sameFailuresAsBase(
      { id: 'unit', logPath: report('code', ['env']), exitCode: 2 },
      { ...base, exitCode: 1 },
    ),
    false,
  );
  // Без отчёта хоть с одной стороны сравнить нельзя.
  assert.equal(sameFailuresAsBase({ id: 'unit' }, base), false);
  assert.equal(
    sameFailuresAsBase({ id: 'unit', logPath: report('h', ['env']) }, { id: 'unit' }),
    false,
  );
  // Отчёт с безымянным упавшим testcase — не полный.
  const partial = join(dir, 'partial');
  mkdirSync(partial, { recursive: true });
  writeFileSync(
    join(partial, 'unit.xml'),
    '<testsuite><testcase classname="app" name="env"><failure message="x"/></testcase><testcase><failure message="x"/></testcase></testsuite>',
  );
  assert.equal(failingCases({ id: 'unit', logPath: join(partial, 'unit.log') }), undefined);
  // Выжимка провала в файле итога базы — не источник сравнения: в ней нет
  // непрозрачных провалов и ошибок загрузки набора.
  const state = stateDir();
  run(state, 'GA-red', {
    at: '2026-12-07T01:00:00Z',
    gates: [['unit', 'failed']],
    failedTests: { unit: ['app.env'] },
  });
  const recorded = baseGatesResult(state, SHA)!.gates[0]!;
  assert.equal(recorded.exitCode, 1);
  assert.equal(sameFailuresAsBase({ id: 'unit', logPath: report('s', ['env']) }, recorded), false);
});
