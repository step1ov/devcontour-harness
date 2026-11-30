/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument --
 * Тест правит сырой JSON политики и графа до разбора схемой и собирает вид состояния вручную.
 */
/**
 * 0.1.0-alpha.79, ревью потока solo: нить занята, пока сворачивается
 * попытка отменённого владельца (M1); владелец — по взятию нити, а не по
 * началу попытки (L1); результат и выпуск без ревью сдачи (M2, M3); уборка
 * нити отменённого владельца (`cleanup --run`); смена runtime в нити;
 * оставшееся своё дерево работы не держит её ветку (L2).
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  executionPolicySchema,
  policyIssues,
  WORKSPACE_OWNER,
  type AttemptState,
  type WorkState,
} from '../src/contracts/index.ts';
import { releaseReviewRequired } from '../src/control/release-review-state.ts';
import { runResult } from '../src/engine/result.ts';
import { chooseTree, threadAttempts, threadTree } from '../src/thin/thread.ts';
import { resultProblems } from '../src/verification/acceptance.ts';
import { example } from './fixtures.ts';
import { hsetup } from './harness-fixture.ts';
import { approve, greet, implement } from './runner-fixture.ts';

const rec = <T extends object>(step: T) => ({ ...step, recordPrompt: true });
const wrong = "exports.greet = (name) => 'Hi ' + name;\n";
const bye = "exports.bye = (name) => 'Bye, ' + name + '!';\n";

const policy = (edit: (p: Record<string, any>) => void) => {
  const raw = structuredClone(example('policy')) as Record<string, any>;
  edit(raw);
  return executionPolicySchema.parse(raw);
};
const soloPolicy = policy((p) => {
  p.harnessMode = 'thin';
  p.thinFlow = 'solo';
});

/** Вид состояния из списков: попытки, работы, запись нити. */
function stubKit(input: {
  attempts: Partial<AttemptState>[];
  works: Record<string, WorkState['status']>;
  record?: { workId: string; attemptId: string; at: string; since: string };
  jobs?: string[];
}) {
  const checkout = (repo: string, kind: string, ...rest: string[]) =>
    join('/checkouts', repo, kind, ...rest);
  const attempts = input.attempts as AttemptState[];
  const view = {
    attempts: (workId?: string) => attempts.filter((a) => !workId || a.workId === workId),
    work: (id: string) => (input.works[id] ? { id, status: input.works[id] } : undefined),
    local: (ns: string, owner: string, key: string) =>
      ns === 'solo-thread' && owner === WORKSPACE_OWNER && key === 'app' ? input.record : undefined,
  };
  return {
    checkout,
    policy: soloPolicy,
    engine: { read: (fn: (v: any) => unknown) => fn(view) } as any,
    activeJob: (id: string) => (input.jobs ?? []).includes(id),
  };
}
const dir = join('/checkouts', 'app', 'worktrees', 'solo.app');
const attempt = (id: string, workId: string, status: AttemptState['status'], startedAt: string) =>
  ({ id, workId, repositoryId: 'app', worktree: dir, status, startedAt }) as AttemptState;
const work = (id: string) => ({ id, order: { repositoryId: 'app' } }) as WorkState;

test('M1: нить отменённого владельца занята, пока его попытка активна или её задание идёт; затем — сброс', () => {
  const owner = attempt('a1', 'W1', 'cancelled', '2026-11-30T10:00:00.000Z');
  const next = { id: 'b1', workId: 'W2', repositoryId: 'app' } as AttemptState;
  const record = { workId: 'W1', attemptId: 'a1', at: owner.startedAt, since: owner.startedAt };
  const unwinding = stubKit({
    attempts: [owner],
    works: { W1: 'cancelled', W2: 'ready' },
    record,
    jobs: ['a1'],
  });
  const busy = chooseTree(unwinding, next, work('W2'));
  assert.equal(busy.tree.thread, false, 'задание отменённой попытки идёт — своё дерево');
  assert.equal(basename(busy.tree.dir), 'work-W2');
  assert.equal(busy.reset, false);
  const active = stubKit({
    attempts: [{ ...owner, status: 'active' }],
    works: { W1: 'cancelled' },
    record,
  });
  assert.equal(chooseTree(active, next, work('W2')).tree.thread, false, 'активная попытка');
  const finished = stubKit({ attempts: [owner], works: { W1: 'cancelled' }, record });
  const taken = chooseTree(finished, next, work('W2'));
  assert.equal(taken.tree.thread, true);
  assert.equal(taken.reset, true, 'отменённый владелец — нить заново');
});

test('ревью alpha.79 N2: задание принятой попытки, которое лишь дописывает итог, нить не держит', () => {
  const owner = attempt('a1', 'W1', 'succeeded', '2026-11-30T10:00:00.000Z');
  const record = { workId: 'W1', attemptId: 'a1', at: owner.startedAt, since: owner.startedAt };
  const kit = stubKit({
    attempts: [owner],
    works: { W1: 'done', W2: 'ready' },
    record,
    jobs: ['a1'],
  });
  const taken = chooseTree(
    kit,
    { id: 'b1', workId: 'W2', repositoryId: 'app' } as AttemptState,
    work('W2'),
  );
  assert.equal(taken.tree.thread, true, 'следующая работа берёт нить, а не своё дерево навсегда');
  assert.equal(taken.reset, false);
});

test('L1: владелец нити — попытка, взявшая её последней, а не начатая последней', () => {
  // b1 начата раньше, но взяла нить позже a1 (ждала замок выбора дерева).
  const b1 = attempt('b1', 'W2', 'succeeded', '2026-11-30T10:00:00.000Z');
  const a1 = attempt('a1', 'W1', 'failed', '2026-11-30T10:00:05.000Z');
  const record = {
    workId: 'W2',
    attemptId: 'b1',
    at: '2026-11-30T10:00:09.000Z',
    since: b1.startedAt,
  };
  const kit = stubKit({ attempts: [b1, a1], works: { W1: 'failed', W2: 'done' }, record });
  const view = { attempts: () => [b1, a1], work: () => undefined, local: () => record } as any;
  assert.deepEqual(
    threadAttempts(view, 'app', dir).map((a) => a.id),
    ['a1', 'b1'],
  );
  // Владелец W2 принят — третья работа берёт нить без сброса.
  const c = chooseTree(
    kit,
    { id: 'c1', workId: 'W3', repositoryId: 'app' } as AttemptState,
    work('W3'),
  );
  assert.equal(c.tree.thread, true);
  assert.equal(c.reset, false);
  assert.equal(threadTree(kit, 'app').dir, dir);
});

test('M3: solo — ревью выпуска обязательно; release.review: advisory отклоняется', () => {
  assert.equal(releaseReviewRequired(soloPolicy), true);
  const advisory = policy((p) => {
    p.harnessMode = 'thin';
    p.thinFlow = 'solo';
    p.release = { review: 'advisory' };
  });
  assert.equal(releaseReviewRequired(advisory), true, 'solo — всегда обязательно');
  assert.ok(
    policyIssues(advisory).some(
      (i) => i.code === 'INVALID_INPUT' && i.path.join('.') === 'release.review',
    ),
  );
  const works = policy((p) => {
    p.harnessMode = 'thin';
    p.release = { review: 'advisory' };
  });
  assert.equal(releaseReviewRequired(works), false);
  assert.deepEqual(
    policyIssues(works).filter((i) => i.path.join('.') === 'release.review'),
    [],
  );
});

function solo(options: Parameters<typeof hsetup>[0] & { maxAttempts?: number }) {
  const ctx = hsetup({
    ...options,
    policy: (p) => {
      p.harnessMode = 'thin';
      p.thinFlow = 'solo';
      p.maxAttempts = options.maxAttempts ?? 3;
      options.policy?.(p);
    },
    graph: (g: Record<string, any>) => {
      const first = g.orders[0];
      g.orders.push({
        ...structuredClone(first),
        id: 'add-farewell',
        source: { ...first.source, ref: 'add-farewell' },
        title: 'Add a farewell function',
        goal: "Add bye(name) to src/bye.js returning 'Bye, <name>!'.",
        acceptance: ["bye('Ada') returns 'Bye, Ada!'"],
        dependsOn: [first.id],
      });
      options.graph?.(g);
    },
  });
  let h: ReturnType<typeof ctx.open> | undefined;
  const run = async () => {
    h?.close();
    h = ctx.open();
    return h.run({ graph: ctx.graph, author: 'claude' });
  };
  const attempts = (w: string) => h!.engine.read((v) => v.attempts(w));
  return { ...ctx, run, attempts, h: () => h! };
}

test('M2: результат принятой solo-работы проходит проверку получателя без ревью сдачи; поток works требует ревью', async () => {
  const ctx = solo({
    scenario: {
      writer: [rec(implement()), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  await ctx.run();
  const { result, order } = ctx.h().engine.read((v) => {
    const a = v.attempts('add-greeting')[0]!;
    return {
      result: runResult(a, '0.1.0-test'),
      order: v.work('add-greeting')!.order,
    };
  });
  assert.equal(result.outcome, 'accepted');
  const context = {
    order,
    graphId: ctx.graph.id,
    contracts: [],
    policy: ctx.policy,
    contextDigest: null,
  };
  const review = (p: string[]) => p.filter((x) => /independent-review/.test(x));
  assert.deepEqual(review(resultProblems(result, context)), []);
  const works = { ...ctx.policy, thinFlow: undefined };
  assert.ok(
    review(resultProblems(result, { ...context, policy: works })).length > 0,
    'поток works без записи ревью — отказ',
  );
});

test('cleanup --run: нить отменённой последней работы убрана с сессиями и веткой', async () => {
  const ctx = solo({
    maxAttempts: 1,
    scenario: { writer: rec(implement({ 'src/greet.js': wrong })), reviewer: approve() },
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.failureKind, 'gate');
  const tree = a!.worktree!;
  const sessions = join(dirname(dirname(tree)), 'sessions', 'solo.app');
  assert.ok(existsSync(tree) && existsSync(sessions));
  const kept = await ctx.h().cleanupWorktrees({ dryRun: true });
  assert.equal(kept.worktrees.find((w) => w.path.endsWith('solo.app'))?.reason, 'recoverable');
  ctx.h().engine.cancel('add-greeting', 'не нужна', 'operator');
  ctx.h().engine.cancel('add-farewell', 'не нужна', 'operator');
  const swept = await ctx.h().cleanupWorktrees();
  const entry = swept.worktrees.find((w) => w.path.endsWith('solo.app'));
  assert.equal(entry?.action, 'removed', JSON.stringify(entry));
  assert.equal(existsSync(tree), false);
  assert.equal(existsSync(sessions), false, 'сессии нити убраны');
  assert.throws(
    () => ctx.repo.git('rev-parse', '--verify', '-q', 'refs/heads/harness/work-add-greeting'),
    'ветка нити убрана (прочитана до удаления дерева)',
  );
});

test('смена runtime в нити: следующая работа — новая сессия в sessions/solo.<repo>/<runtime>', async () => {
  const ctx = solo({
    vendor: 'same-vendor-allowed',
    policy: (p: Record<string, any>) => {
      p.roles.mobile = { writer: { runtime: 'codex' } };
    },
    graph: (g: Record<string, any>) => {
      g.orders[1].role = 'mobile';
    },
    scenario: {
      'claude-writer': rec(implement()),
      'codex-writer': rec(implement({ 'src/bye.js': bye })),
      reviewer: approve(),
    } as any,
  });
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  const [b] = ctx.attempts('add-farewell');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(b!.status, 'succeeded', b!.error);
  assert.equal(b!.worktree, a!.worktree, 'та же нить');
  assert.equal(a!.writerSession?.runtime, 'claude');
  assert.equal(b!.writerSession?.runtime, 'codex');
  assert.equal(b!.writerSession?.mode, 'fresh');
  assert.match(b!.writerSession?.reason ?? '', /runtime сменился: claude → codex/);
  const sessions = join(dirname(dirname(a!.worktree!)), 'sessions', 'solo.app');
  assert.ok(existsSync(join(sessions, 'claude')) && existsSync(join(sessions, 'codex')));
});

test('L2: своё дерево работы, оставшееся от упавшей до записи фазы попытки, не мешает нити взять ветку', async () => {
  const ctx = solo({
    maxAttempts: 1,
    scenario: {
      writer: [rec(implement({ 'src/greet.js': greet })), rec(implement({ 'src/bye.js': bye }))],
      reviewer: approve(),
    },
  });
  // Ветка работы занята деревом `work-add-greeting` (как после падения до записи фазы).
  const h = ctx.open();
  const own = (h.runner as any).checkout('app', 'worktrees', 'work-add-greeting') as string;
  h.close();
  mkdirSync(dirname(own), { recursive: true });
  ctx.repo.git('worktree', 'add', '-q', '-b', 'harness/work-add-greeting', own, 'HEAD');
  await ctx.run();
  const [a] = ctx.attempts('add-greeting');
  assert.equal(a!.status, 'succeeded', a!.error);
  assert.equal(basename(a!.worktree!), 'solo.app');
  assert.equal(existsSync(own), false, 'оставшееся дерево убрано');
  assert.ok(readFileSync(join(a!.worktree!, 'src/greet.js'), 'utf8').includes('Hello'));
});

test('ревью alpha.79 L4: переключение нити посреди слияния — разрешённые правки конфликта сохранены коммитом слияния в прежней ветке, а не выброшены merge --abort', async () => {
  const { repo, write } = await import('./git-fixture.ts');
  const { ensureThreadTree, workBranch } = await import('../src/thin/tree.ts');
  const r = repo({ 'a.txt': 'base\n' });
  const base = r.head();
  const dir = join(dirname(r.dir), basename(r.dir) + '-thread');
  r.git('worktree', 'add', '-q', '-b', workBranch('W1'), dir, base);
  const inTree = (...args: string[]) => r.git('-C', dir, ...args);
  write(dir, { 'a.txt': 'mine\n' });
  inTree('commit', '-q', '-am', 'mine');
  write(r.dir, { 'a.txt': 'target\n' });
  r.git('commit', '-q', '-am', 'target');
  const target = r.head();
  assert.throws(() => inTree('merge', '-q', '--no-edit', target), 'конфликт');
  // Исполнитель разрешил конфликт правкой файла; слияние завершает harness.
  write(dir, { 'a.txt': 'resolved\n' });
  const switched = await ensureThreadTree(r.dir, dir, 'W2', target);
  assert.equal(switched.switched, workBranch('W1'));
  assert.equal(inTree('symbolic-ref', '--short', 'HEAD'), workBranch('W2'));
  const tip = workBranch('W1');
  assert.equal(r.git('show', `${tip}:a.txt`), 'resolved', 'разрешение сохранено');
  assert.equal(
    r.git('rev-list', '--parents', '-n', '1', tip).split(' ').length,
    3,
    'коммит слияния',
  );
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'target\n', 'новая ветка — от цели');
  r.git('worktree', 'remove', '--force', dir);
  assert.equal(existsSync(dir), false);
});

test('ревью alpha.80 M1: переключение нити посреди неразрешённого слияния (маркеры) — merge --abort, маркеры не коммитятся', async () => {
  const { repo, write } = await import('./git-fixture.ts');
  const { ensureThreadTree, hasConflictMarkers, workBranch } = await import('../src/thin/tree.ts');
  assert.equal(hasConflictMarkers('a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> t\n'), true);
  assert.equal(
    hasConflictMarkers('Title\n=======\n'),
    false,
    'подчёркивание заголовка — не маркер',
  );
  assert.equal(hasConflictMarkers('<<<<<<<< eight\n>>>>>>>> eight\n'), false);
  const r = repo({ 'a.txt': 'base\n' });
  const base = r.head();
  const dir = join(dirname(r.dir), basename(r.dir) + '-thread');
  r.git('worktree', 'add', '-q', '-b', workBranch('W1'), dir, base);
  const inTree = (...args: string[]) => r.git('-C', dir, ...args);
  write(dir, { 'a.txt': 'mine\n' });
  inTree('commit', '-q', '-am', 'mine');
  const mine = inTree('rev-parse', 'HEAD');
  write(r.dir, { 'a.txt': 'target\n' });
  r.git('commit', '-q', '-am', 'target');
  const target = r.head();
  assert.throws(() => inTree('merge', '-q', '--no-edit', target), 'конфликт');
  await ensureThreadTree(r.dir, dir, 'W2', target);
  assert.equal(inTree('symbolic-ref', '--short', 'HEAD'), workBranch('W2'));
  assert.equal(r.git('rev-parse', workBranch('W1')), mine, 'маркеры не закоммичены');
  r.git('worktree', 'remove', '--force', dir);
});
