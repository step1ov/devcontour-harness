/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return --
 * Тест правит сырой JSON политики до разбора схемой.
 */
/**
 * 0.1.0-alpha.73: тонкий режим и вмешательства — разбор ведущего (с
 * alpha.75, R4) продолжает ту же сессию с его текстом, сброс даёт новую
 * сессию со сводкой, `--start-over` начинает работу заново от цели; уборка деревьев
 * не трогает дерево работы между сдачами; два сбоя среды разных gates в
 * одной сдаче; сессия codex записана и при отказе; приёмка после падения
 * между update-ref и записью убирает дерево работы.
 */
import './temp-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cliAdapter } from '../src/agents/cli-adapter.ts';
import { repairPolicy, type RuntimeName } from '../src/contracts/index.ts';
import { Runner } from '../src/engine/runner.ts';
import { thinFlow } from '../src/thin/flow.ts';
import type { ThinKit } from '../src/thin/kit.ts';
import { approve, bin, greet as greetOk, implement, runAll, setup } from './runner-fixture.ts';

const wrong = "exports.greet = (name) => 'Hi ' + name;\n";
const rec = <T extends object>(step: T) => ({ ...step, recordPrompt: true });

function thin(
  writer: unknown,
  options: {
    policy?: (p: Record<string, any>) => void;
    runtime?: RuntimeName;
    now?: () => number;
    gates?: string[];
    writeScope?: string[];
    files?: Record<string, string>;
  } = {},
) {
  const ctx = setup({
    writer: options.runtime ?? 'claude',
    ...(options.runtime === 'codex' ? { reviewer: 'claude' as const } : {}),
    scenario: { writer, reviewer: approve() },
    policy: (p) => {
      p.harnessMode = 'thin';
      p.maxAttempts = 3;
      options.policy?.(p);
    },
    ...(options.now ? { now: options.now } : {}),
    ...(options.files ? { files: options.files } : {}),
    graph: (g: Record<string, any>) => {
      if (options.gates) g.orders[0].gates = options.gates;
      if (options.writeScope) g.orders[0].writeScope = options.writeScope;
    },
    runner: {
      adapters: {
        claude: cliAdapter('claude', { executable: bin('fake-claude'), sessionContinue: true }),
        codex: cliAdapter('codex', { executable: bin('fake-codex'), sessionContinue: true }),
      },
    },
  });
  const work = ctx.graph.orders[0]!.id;
  const attempts = () => ctx.engine.read((v) => v.attempts(work));
  const prompt = (i: number) => readFileSync(`${ctx.scenarioPath}.writer.${i}.prompt`, 'utf8');
  const again = async () => {
    ctx.engine.resume();
    await ctx.runner.drain();
  };
  return { ...ctx, work, attempts, prompt, again };
}

// alpha.75 (R4): прежде разбор давал новую сессию со сводкой; теперь та же
// сессия продолжается с текстом разбора и хвостом провала.
test('R4: разбор ведущего после отказа — та же сессия продолжена с разбором и хвостом провала', async () => {
  const ctx = thin([rec(implement({ 'src/greet.js': wrong })), rec(implement())]);
  await runAll(ctx);
  const [first] = ctx.attempts();
  assert.equal(first!.failureKind, 'gate');
  ctx.engine.diagnose(ctx.work, {
    cause: 'approach',
    hypothesis: 'нужна другая строка приветствия',
  });
  ctx.engine.retry(ctx.work, undefined, 'lead');
  await ctx.again();
  const [, second] = ctx.attempts();
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(second!.writerSession?.mode, 'resumed');
  assert.equal(second!.writerSession?.id, first!.writerSession?.id);
  const resume = ctx.prompt(1);
  assert.doesNotMatch(resume, /Handover summary/);
  assert.doesNotMatch(resume, /Thin mode: this is the one writer session/);
  assert.match(resume, /Lead diagnosis .*cause approach/);
  assert.match(resume, /нужна другая строка приветствия/, 'разбор в продолжении');
  assert.match(resume, /got Hi Ada/, 'хвост провала gate в продолжении');
  assert.match(resume, /rerun your gates in this worktree until they pass/);
});

// alpha.79: новая постановка той же работы больше не даёт новую сессию —
// та же сессия продолжается с разницей постановок (так ответ владельца,
// пришедший новой редакцией, доходит до той же сессии).
test('alpha.79: разбор, затем новая постановка — та же сессия продолжена с разницей постановок и разбором', async () => {
  const ctx = thin([rec(implement({ 'src/greet.js': wrong })), rec(implement())]);
  await runAll(ctx);
  const [first] = ctx.attempts();
  assert.equal(first!.failureKind, 'gate');
  ctx.engine.diagnose(ctx.work, { cause: 'approach', hypothesis: 'другая строка' });
  // Постановка, записанная сессией, — уже не согласованная (как после
  // перепланирования), и в ней новый критерий.
  const { thinFlow: flow } = await import('../src/thin/flow.ts');
  const original = flow.handover;
  flow.handover = (kit, h) =>
    original(kit, {
      ...h,
      work: {
        ...h.work,
        approvedDigest: '0'.repeat(64),
        order: {
          ...h.work.order,
          title: 'Add a greeting function v2',
          acceptance: [...h.work.order.acceptance, 'greet() without a name returns Hello, guest!'],
        },
      },
    });
  try {
    ctx.engine.retry(ctx.work, undefined, 'lead');
    await ctx.again();
  } finally {
    flow.handover = original;
  }
  const [, second] = ctx.attempts();
  assert.equal(
    second!.writerSession?.mode,
    'resumed',
    JSON.stringify([second?.status, second?.error]),
  );
  assert.equal(second!.writerSession?.id, first!.writerSession?.id);
  const resume = ctx.prompt(1);
  assert.doesNotMatch(resume, /Handover summary/);
  assert.match(resume, /The work order changed since your last turn/);
  assert.match(resume, /Title: "Add a greeting function" → "Add a greeting function v2"/);
  assert.match(
    resume,
    /Acceptance criteria added:\n1\. greet\(\) without a name returns Hello, guest!/,
  );
  assert.doesNotMatch(resume, /Acceptance criteria removed/);
  assert.match(resume, /другая строка/, 'разбор — в продолжении');
  assert.match(resume, /got Hi Ada/, 'хвост провала gate в продолжении');
});

for (const startOver of [false, true])
  test(`${startOver ? 'retry --start-over — дерево, ветка и сессия заново от цели' : 'сброс попыток — новая сессия со сводкой, дерево и ветка сохранены'}`, async () => {
    const ctx = thin([
      rec(implement({ 'src/greet.js': wrong, 'src/extra.js': '//x\n' })),
      rec(implement()),
    ]);
    await runAll(ctx);
    const [first] = ctx.attempts();
    assert.equal(first!.failureKind, 'gate');
    ctx.engine.retry(ctx.work, {
      reason: 'начать заново',
      ...(startOver ? { startOver: true as const } : {}),
    });
    await ctx.again();
    const [, second] = ctx.attempts();
    assert.equal(second!.status, 'succeeded', second!.error);
    assert.equal(second!.writerSession?.mode, 'fresh');
    assert.notEqual(second!.writerSession?.id, first!.writerSession?.id);
    const extra = () => ctx.repo.git('show', `${second!.integrationSha}:src/extra.js`);
    if (startOver) {
      assert.match(second!.writerSession?.reason ?? '', /start-over/);
      // Правки прошлой сдачи не дошли до цели: дерево начато заново.
      assert.throws(extra);
    } else {
      assert.match(second!.writerSession?.reason ?? '', /сброс попыток/);
      assert.match(ctx.prompt(1), /Handover summary/);
      assert.equal(extra(), '//x', 'правки прошлой сдачи в дереве сохранены');
    }
  });

test('уборка деревьев между сдачами не трогает дерево работы и его коммиты', async () => {
  const ctx = thin([rec(implement({ 'src/greet.js': wrong })), rec(implement())], {
    policy: (p) => (p.maxAttempts = 1),
  });
  await runAll(ctx);
  const [first] = ctx.attempts();
  assert.equal(first!.failureKind, 'gate');
  const swept = await ctx.runner.cleanupWorktrees();
  assert.equal(existsSync(first!.worktree!), true, 'дерево работы осталось');
  const entry = swept.worktrees.find((e) => e.path.endsWith(`work-${ctx.work}`));
  assert.equal(entry?.action, 'refused');
  assert.equal(await ctx.runner.finishCleanup(first!.id).then((r) => r.status !== undefined), true);
  assert.equal(existsSync(first!.worktree!), true, 'cleanup --run его тоже не убирает');
  assert.equal(
    ctx.repo.git('rev-parse', `refs/heads/harness/work-${ctx.work}`),
    first!.candidateSha,
    'коммиты сдачи целы',
  );
});

test('два gate со сбоем среды в одной сдаче — по повтору на каждый', async () => {
  const hang = `
const fs = require('fs');
const mark = process.env.HANG_MARK + '.' + process.argv[2];
if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); setInterval(() => {}, 1000); }
else require('./run.js');
`;
  const ctx = thin(rec(implement()), {
    gates: ['unit', 'second'],
    policy: (p) => {
      const unit = p.repositories[0].gates[0];
      p.repositories[0].gates = ['unit', 'second'].map((id) => ({
        ...unit,
        id,
        command: [process.execPath, 'test/hang.js', id],
        timeoutMs: 1500,
      }));
      p.environment.values.HANG_MARK = p.environment.values.FIXTURE_SCENARIO + '.hang';
    },
  });
  ctx.repo.git('rev-parse', 'HEAD');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(ctx.repo.dir, 'test/hang.js'), hang);
  ctx.repo.git('add', '-A');
  ctx.repo.git('commit', '-qm', 'hang');
  ctx.repo.git('update-ref', ctx.policy.repositories[0]!.targetRef, 'HEAD');
  await runAll(ctx);
  const [a] = ctx.attempts();
  assert.equal(a!.status, 'succeeded', a!.error);
  for (const gate of ['unit', 'second'])
    assert.deepEqual(
      a!.evidence.filter((e) => e.kind === 'test' && e.gate === gate).map((e) => e.passed),
      [false, true],
      gate,
    );
});

test('codex: сессия записана и при отказе вызова — следующая сдача её продолжает', async () => {
  const ctx = thin([{ exit: 1 }, rec(implement())], { runtime: 'codex' });
  await runAll(ctx);
  const [first] = ctx.attempts();
  assert.notEqual(first!.status, 'succeeded');
  assert.ok(first!.writerSession?.id, 'сессия записана при отказе');
  ctx.engine.retry(ctx.work, undefined, 'lead');
  await ctx.again();
  const [, second] = ctx.attempts();
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(second!.writerSession?.mode, 'resumed');
  assert.equal(second!.writerSession?.id, first!.writerSession?.id);
});

// P12-3: провайдер рвёт поток, codex между эпизодами молчания пишет только
// строку переподключения; при `stallSweep.action: report` попытка прежде
// только сообщала о зависании, пока вызов не кончится (в пилоте — час).
test(
  'P12-3: вызов writer, трижды зависший при action report, остановлен как stalled; повтор продолжает сессию',
  { timeout: 120_000 },
  async () => {
    const ctx = thin([{ reconnectPulses: { everyMs: 3000, forMs: 40_000 } }, rec(implement())], {
      runtime: 'codex',
      policy: (p) => {
        p.stallSweep = { intervalMs: 1000, quietMs: 1000, stalledMs: 1500, action: 'report' };
      },
    });
    const started = Date.now();
    await runAll(ctx);
    const [first] = ctx.attempts();
    // Остановка вызова writer — простой провайдера (P14a-4): отказ окружения
    // с причиной stalled, не засчитан.
    assert.equal(first!.failureKind, 'environment', first!.error);
    // Под нагрузкой обход может прийти поздно: окно замера покрывает молчание,
    // и правило первого эпизода (простой без процессора) срабатывает раньше —
    // это тоже верная остановка; иначе — предел эпизодов.
    assert.match(
      first!.error!,
      /codex implement в одном вызове 3 раза молчал|остановил вызов на первом эпизоде/,
    );
    assert.equal(first!.liveness?.action, 'stop');
    assert.ok(Date.now() - started < 35_000, 'остановлен до конца вызова');
    assert.ok(first!.writerSession?.id, 'сессия зависшего вызова записана');
    // Однократный повтор восстановления (repairPolicy.environment), как его назначает `harness run`.
    assert.equal(repairPolicy.environment.action, 'retry');
    ctx.engine.retry(ctx.work, undefined, 'recovery');
    await ctx.again();
    const [, second] = ctx.attempts();
    assert.equal(second!.status, 'succeeded', second!.error);
    assert.equal(second!.writerSession?.mode, 'resumed');
    assert.equal(second!.writerSession?.id, first!.writerSession?.id);
    assert.match(ctx.prompt(1), /Your previous handover did not complete/);
  },
);

// P13-5: writer 42 минуты без stdout; codex писал в stderr только «failed to
// refresh available models», и каждая строка возвращала попытку в active —
// остановка по эпизодам не наступала. Теперь stderr агента — не движение, а
// продолжающееся молчание — новый эпизод каждые stalledMs.
test(
  'P13-5: writer, который пишет только служебный stderr, остановлен как stalled по эпизодам; stderr сохранён в журнале',
  { timeout: 120_000 },
  async () => {
    const ctx = thin([{ stderrPulses: { everyMs: 400, forMs: 25_000 } }, rec(implement())], {
      runtime: 'codex',
      policy: (p) => {
        p.stallSweep = { intervalMs: 1000, quietMs: 1000, stalledMs: 1500, action: 'report' };
      },
    });
    const started = Date.now();
    await runAll(ctx);
    const [first] = ctx.attempts();
    // Порог 1,5 с при обходе раз в секунду: окно замера процессора короче
    // 90 % молчания — первый эпизод не судится, действует предел эпизодов
    // (P14a-4). Остановка — отказ окружения, не засчитана.
    assert.equal(first!.failureKind, 'environment', first!.error);
    assert.match(first!.error!, /codex implement в одном вызове 3 раза молчал/);
    assert.ok(Date.now() - started < 20_000, 'остановлен до конца вызова');
    const log = readFileSync(
      join(dirname(first!.liveness!.artifact!), 'implementation', 'runtime.log'),
      'utf8',
    );
    assert.match(log, /stderr\] ERROR codex_models_manager/, 'stderr записан');
  },
);

// P14a-4 (alpha.79): writer поработал, затем замолчал целиком — нет stdout,
// команды инструмента и расхода процессора (в stderr — только служебная
// строка). Прежде — три эпизода по stalledMs (в пилоте 30 мин) и засчитанная
// попытка; теперь — остановка на первом эпизоде, отказ окружения `stalled`
// без засчёта и без паузы очереди, повтор продолжает ту же сессию; второй
// такой же подряд останавливает работу (repairPolicy.environment).
test(
  'P14a-4: молчащий writer без процессора остановлен на первом эпизоде, не засчитан, очередь не на паузе; повтор — та же сессия',
  { timeout: 120_000 },
  async () => {
    // Порог 12 с при обходе раз в секунду: окно замера процессора покрывает
    // больше 90 % молчания, как при умолчаниях (обход 30 с, порог 600 с).
    const ctx = thin([{ stderrPulses: { everyMs: 3000, forMs: 90_000 } }, rec(implement())], {
      runtime: 'codex',
      policy: (p) => {
        p.stallSweep = { intervalMs: 1000, quietMs: 2000, stalledMs: 12_000, action: 'report' };
      },
    });
    await runAll(ctx);
    const [first] = ctx.attempts();
    assert.equal(first!.failureKind, 'environment', first!.error);
    assert.match(first!.error!, /на первом эпизоде/);
    assert.match(first!.error!, /попытка не засчитана/);
    // Снимок первого эпизода — и он последний: второго эпизода не было.
    assert.match(first!.liveness?.artifact ?? '', /stall-1\.json$/);
    assert.equal(existsSync(join(dirname(first!.liveness!.artifact!), 'stall-2.json')), false);
    const diagnosed = ctx.store
      .events()
      .filter((e) => e.type === 'attempt.diagnosed')
      .at(-1)?.payload as { cause?: string; counted?: boolean } | undefined;
    assert.deepEqual(
      { cause: diagnosed?.cause, counted: diagnosed?.counted },
      {
        cause: 'stalled',
        counted: false,
      },
    );
    const work = ctx.engine.read((v) => v.work(ctx.work)!);
    assert.equal(work.attempt, 0, 'попытка не засчитана');
    assert.equal(
      ctx.engine.read((v) => v.control().paused),
      false,
      'очередь не на паузе',
    );
    ctx.engine.retry(ctx.work, undefined, 'recovery');
    await ctx.again();
    const [, second] = ctx.attempts();
    assert.equal(second!.status, 'succeeded', second!.error);
    assert.equal(second!.writerSession?.mode, 'resumed');
    assert.equal(second!.writerSession?.id, first!.writerSession?.id);
  },
);

// Ревью alpha.77 M1: здоровый writer ждёт e2e в Docker — процессор расходуют
// контейнеры вне его дерева, клиент compose молчит. Эпизоды с живой командой
// инструмента у агента не считаются; `writerStallEpisodes: 0` — выключено.
test(
  'ревью alpha.77 M1: writer с живой командой инструмента не останавливается по эпизодам; writerStallEpisodes 0 — тоже',
  { timeout: 120_000 },
  async () => {
    for (const [toolChild, writerStallEpisodes] of [
      [true, undefined],
      [false, 0],
    ] as const) {
      const ctx = thin(
        [{ reconnectPulses: { everyMs: 2000, forMs: 12_000, toolChild } }, rec(implement())],
        {
          runtime: 'codex',
          policy: (p) => {
            p.stallSweep = {
              intervalMs: 1000,
              quietMs: 1000,
              stalledMs: 1500,
              action: 'report',
              ...(writerStallEpisodes === undefined ? {} : { writerStallEpisodes }),
            };
          },
        },
      );
      await runAll(ctx);
      const [first] = ctx.attempts();
      assert.notEqual(first!.failureKind, 'stalled', `${toolChild}: ${first!.error}`);
      assert.doesNotMatch(first!.error ?? '', /в одном вызове \d+ раза молчал/);
    }
  },
);

test('падение между update-ref и приёмкой: recovery принимает и убирает дерево работы', async () => {
  const clock = { now: Date.now() };
  const ctx = thin(rec(implement()), { now: () => clock.now });
  const original = thinFlow.handover;
  let moved!: () => void;
  let crash!: (e: Error) => void;
  const published = new Promise<void>((r) => (moved = r));
  thinFlow.handover = (kit, input) => {
    const promote: ThinKit['promote'] = async (_a, _w, repo, sha, base) => {
      ctx.repo.git('update-ref', repo.targetRef, sha, base);
      moved();
      // процесс «упал» до записи приёмки; в конце теста зависший вызов отпускается, чтобы heartbeat
      // старого runner не держал процесс теста
      await new Promise<void>((_, reject) => (crash = reject));
    };
    return original({ ...kit, promote }, input);
  };
  let first: Promise<unknown> = Promise.resolve();
  try {
    first = runAll(ctx).catch(() => undefined);
    await published;
  } finally {
    thinFlow.handover = original;
  }
  try {
    const [a] = ctx.attempts();
    clock.now += ctx.policy.leaseMs * 10;
    ctx.runner.release();
    const restarted = new Runner({ ...ctx.runner.options, owner: 'runner-2' });
    await restarted.recover();
    const [after] = ctx.attempts();
    assert.equal(after!.status, 'succeeded', after!.error);
    assert.equal(existsSync(a!.worktree!), false, 'дерево работы убрано');
    assert.equal(existsSync(join(dirname(a!.worktree!), '..', 'sessions', ctx.work)), false);
  } finally {
    crash?.(new Error('тест окончен'));
    await first;
  }
});

test('цель дважды сдвинулась мимо замка — незасчитанный повтор следующей сдачей без writer', async () => {
  const ctx = thin(rec(implement()));
  const original = thinFlow.handover;
  let races = 2;
  thinFlow.handover = (kit, input) => {
    const promote: ThinKit['promote'] = async (attempt, work, repo, sha, base) => {
      if (races-- > 0)
        ctx.repo.git(
          'update-ref',
          repo.targetRef,
          ctx.repo.git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'race'),
        );
      return kit.promote(attempt, work, repo, sha, base);
    };
    return original({ ...kit, promote }, input);
  };
  try {
    await runAll(ctx);
    const [first] = ctx.attempts();
    assert.equal(first!.failureKind, 'stale-base', first!.error);
    assert.equal(
      ctx.engine.read((v) => v.work(ctx.work)!.attempt),
      0,
      'не засчитано',
    );
    ctx.engine.retry(ctx.work, undefined, 'lead');
    await ctx.again();
  } finally {
    thinFlow.handover = original;
  }
  const [first, second] = ctx.attempts();
  assert.equal(second!.status, 'succeeded', second!.error);
  assert.equal(second!.candidateSha, first!.candidateSha, 'тот же кандидат');
  assert.equal(
    Number(readFileSync(`${ctx.scenarioPath}.claude.writer.count`, 'utf8')),
    1,
    'writer не вызывался второй раз',
  );
});

test('конфликт в package.json на дереве прошлых сдач: подготовка падает, исполнитель получает её вывод и чинит', async () => {
  const pkg = (name: string) => JSON.stringify({ name }) + '\n';
  const move = (text: string) =>
    `T=$(git rev-parse refs/heads/harness/accepted); export GIT_INDEX_FILE="$PWD/../.idx-$$"; git read-tree $T; ` +
    `B=$(printf '${text}' | git hash-object -w --stdin); git update-index --add --cacheinfo 100644,$B,package.json; ` +
    `TREE=$(git write-tree); C=$(git -c user.name=x -c user.email=x@x commit-tree $TREE -p $T -m moved); ` +
    `git update-ref refs/heads/harness/accepted $C $T; rm -f "$GIT_INDEX_FILE"`;
  const ctx = thin(
    [
      // Сдача 1: своя правка package.json и провал gate; цель тем временем меняет тот же файл.
      {
        ...rec(implement({ 'src/greet.js': wrong, 'package.json': pkg('mine') })),
        shell: move('{"name":"theirs"}\\n'),
      },
      // Сдача 2: в дереве конфликт слияния цели — подготовка (JSON) падает до вызова.
      rec(implement({ 'src/greet.js': greetOk, 'package.json': pkg('merged') })),
    ],
    {
      writeScope: ['src', 'package.json'],
      files: { 'package.json': pkg('base') },
      policy: (p) => {
        p.repositories[0].prepare = [
          {
            id: 'manifest',
            command: [
              process.execPath,
              '-e',
              "JSON.parse(require('fs').readFileSync('package.json', 'utf8'))",
            ],
          },
        ];
      },
    },
  );
  await runAll(ctx);
  ctx.engine.retry(ctx.work, undefined, 'lead');
  await ctx.again();
  const all = ctx.attempts();
  const last = all.at(-1)!;
  assert.equal(last.status, 'succeeded', last.error);
  const p = ctx.prompt(1);
  assert.match(p, /merge has conflicts in: package\.json/);
  assert.match(p, /environment setup in this worktree .* failed before your turn/);
  assert.match(p, /ports, the compose project name, test secrets and HARNESS_ATTEMPT_ENV_FILE/);
  assert.equal(ctx.repo.git('show', `${last.integrationSha}:package.json`), pkg('merged').trim());
});

test('retry --start-over исполняется один раз; отменённая работа без дерева — ветка и сессии убраны', async () => {
  const ctx = thin([
    rec(implement({ 'src/greet.js': wrong })),
    // Сдача после --start-over оборвалась: правка осталась в дереве.
    { draftFiles: { 'src/extra2.js': '//y\n' }, exit: 1 },
    rec(implement()),
  ]);
  await runAll(ctx);
  ctx.engine.retry(ctx.work, { reason: 'заново', startOver: true });
  await ctx.again();
  const [, dead] = ctx.attempts();
  assert.notEqual(dead!.status, 'succeeded');
  ctx.engine.retry(ctx.work, undefined, 'lead');
  await ctx.again();
  const last = ctx.attempts().at(-1)!;
  assert.equal(last.status, 'succeeded', last.error);
  assert.equal(
    ctx.repo.git('show', `${last.integrationSha}:src/extra2.js`),
    '//y',
    'второго «заново» нет',
  );

  // Отменённая работа, дерево которой уже убрано: уборка снимает ветку и сессии.
  const other = thin([rec(implement({ 'src/greet.js': wrong }))], {
    policy: (p) => (p.maxAttempts = 1),
  });
  await runAll(other);
  const [a] = other.attempts();
  other.repo.git('worktree', 'remove', '--force', a!.worktree!);
  other.engine.cancel(other.work, 'не нужна', 'operator');
  await other.runner.cleanupWorktrees();
  assert.throws(() =>
    other.repo.git('rev-parse', '--verify', `refs/heads/harness/work-${other.work}`),
  );
  assert.equal(existsSync(join(dirname(a!.worktree!), '..', 'sessions', other.work)), false);
});
