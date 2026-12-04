/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment --
 * Фикстура правит сырой JSON политики.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  controllerCheckOf,
  controllerChecksWriterText,
} from '../src/verification/controller-checks.ts';
import { executionPolicySchema } from '../src/contracts/index.ts';
import { example } from './fixtures.ts';
import { approve, implement, runAll, setup } from './runner-fixture.ts';
import { nodeGate } from './git-fixture.ts';

test('alpha.84: gates, которые сверяют с коммитом или требуют чистого дерева, — проверки controller; прочие git и обычные команды — нет', () => {
  const yes: [string[], 'head-diff' | 'clean-tree'][] = [
    [
      ['git', 'diff', '--exit-code', 'HEAD', '--', 'apps/api/openapi', 'sdk/src/generated'],
      'head-diff',
    ],
    [['git', 'diff', '--quiet'], 'head-diff'],
    [['git', 'diff', '--exit-code', '--', 'sdk'], 'head-diff'],
    [['git', '-C', 'packages/sdk', 'diff', '--exit-code', 'HEAD~0'], 'head-diff'],
    [['git', 'diff-index', '--quiet', 'HEAD', '--'], 'head-diff'],
    [['git', 'diff-files', '--quiet'], 'head-diff'],
    [['sh', '-c', 'npm run gen && git diff --exit-code HEAD -- sdk'], 'head-diff'],
    [['bash', '-c', 'test -z "$(git status --porcelain)"'], 'clean-tree'],
    [['sh', '-c', '[ -z "`git status --short`" ]'], 'clean-tree'],
    [['git', 'status', '--porcelain=v1'], 'clean-tree'],
    [['env', 'CI=1', 'git', 'diff', '--exit-code', 'HEAD'], 'head-diff'],
  ];
  for (const [command, kind] of yes)
    assert.equal(controllerCheckOf(command)?.kind, kind, command.join(' '));
  const no: string[][] = [
    ['git', 'diff', 'HEAD', '--', 'sdk'],
    ['git', 'diff', '--exit-code', 'HEAD~1..HEAD'],
    ['git', 'diff', '--exit-code', 'main', 'HEAD'],
    ['git', 'diff', '--cached', '--exit-code'],
    ['git', 'diff', '--no-index', '--exit-code', 'a.txt', 'b.txt'],
    ['git', 'status'],
    ['git', 'log', '--oneline'],
    ['npm', 'run', 'sdk:check'],
    nodeGate('process.exit(0)'),
    ['node', 'scripts/check-diff.mjs', '--exit-code', 'HEAD'],
  ];
  for (const command of no) assert.equal(controllerCheckOf(command), undefined, command.join(' '));
  // Нет таких gates — нет и текста исполнителю.
  assert.equal(controllerChecksWriterText([{ id: 'unit', command: ['npm', 'test'] }]), undefined);
  const text = controllerChecksWriterText([
    { id: 'unit', command: ['npm', 'test'] },
    { id: 'sdk-consistency', command: ['git', 'diff', '--exit-code', 'HEAD', '--', 'sdk'] },
  ])!;
  assert.match(
    text,
    /^Controller checks \(runs after the controller commit\): sdk-consistency \(git diff --exit-code HEAD -- sdk\)\./,
  );
  assert.ok(!text.includes('unit ('), 'обычный gate не назван');
  assert.match(text, /do not run them as written/);
  assert.match(text, /do not ask about them/);
  assert.match(text, /runs these gates as written after it commits your change/);
});

test('alpha.84: заказ исполнителя называет проверку controller и чем её заменить в самопроверке; без такой проверки текста нет', async () => {
  const ctx = setup({
    scenario: { writer: { ...implement(), recordPrompt: true }, reviewer: approve() },
    graph: (g: any) => (g.orders[0].gates = ['unit', 'sdk-consistency']),
    policy: (p: any) => {
      p.harnessMode = 'light';
      p.repositories[0].gates.push({
        id: 'sdk-consistency',
        kind: 'check',
        command: ['git', 'diff', '--exit-code', 'HEAD', '--', 'sdk'],
      });
    },
  });
  await runAll(ctx);
  const prompt = readFileSync(`${ctx.scenarioPath}.writer.0.prompt`, 'utf8');
  const head = prompt.slice(0, prompt.indexOf('\n---ARGS---'));
  assert.ok(
    head.includes(
      controllerChecksWriterText([
        { id: 'sdk-consistency', command: ['git', 'diff', '--exit-code', 'HEAD', '--', 'sdk'] },
      ])!,
    ),
    'текст о проверке controller в заказе',
  );
  ctx.store.close();
  const plain = setup({
    scenario: { writer: { ...implement(), recordPrompt: true }, reviewer: approve() },
  });
  await runAll(plain);
  const other = readFileSync(`${plain.scenarioPath}.writer.0.prompt`, 'utf8');
  assert.ok(!other.includes('Controller checks'), 'без таких gates текста нет');
  plain.store.close();
});

test('alpha.84: doctor называет проверки controller (GATE_CONTROLLER_CHECK)', async () => {
  const { doctor, controllerCheckNotes } = await import('../src/control/doctor.ts');
  const raw = structuredClone(example('policy')) as any;
  raw.repositories[0].gates.push({
    id: 'sdk-consistency',
    kind: 'check',
    command: ['git', 'diff', '--exit-code', 'HEAD', '--', 'sdk'],
  });
  const policy = executionPolicySchema.parse(raw);
  const notes = controllerCheckNotes(policy);
  assert.equal(notes.length, 1);
  assert.match(
    notes[0]!,
    /^GATE_CONTROLLER_CHECK app \(sdk-consistency: git diff --exit-code HEAD -- sdk\): /,
  );
  const report = await doctor(policy, {}, undefined, undefined, undefined, {
    resourceDatabase: false,
  });
  assert.ok(report.notes?.some((n) => n.startsWith('GATE_CONTROLLER_CHECK app (sdk-consistency')));
  assert.deepEqual(controllerCheckNotes(executionPolicySchema.parse(example('policy'))), []);
});
