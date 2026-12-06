#!/usr/bin/env node
// FIXTURE ONLY. Подставной агент потока agent (alpha.85): говорит по протоколу
// CLI codex (`exec … [resume <id>]`, события --json) или claude (`--session-id`,
// `--resume`, stream-json), но правки, коммиты и последнее сообщение берёт из
// сценария (AGENT_SCENARIO), а не из модели. Каждый вызов записывает argv,
// продолжение, prompt, cwd и имена переменных HARNESS_* окружения.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const scenarioPath = process.env.AGENT_SCENARIO;
if (!scenarioPath) {
  console.error('fixture: AGENT_SCENARIO is not set');
  process.exit(2);
}
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
const codex = args.includes('exec');
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const exec = args.indexOf('exec');
const resumed = codex
  ? args[exec + 1] === 'resume'
    ? args[exec + 2]
    : undefined
  : arg('--resume');
const sessions = `${scenarioPath}.sessions`;
mkdirSync(sessions, { recursive: true });
if (resumed && !existsSync(join(sessions, resumed))) {
  console.error(
    codex
      ? `Error: thread/resume failed: session not found: ${resumed}`
      : `No conversation found with session ID: ${resumed}`,
  );
  process.exit(1);
}
const session = resumed ?? arg('--session-id') ?? `thread-${randomUUID()}`;
// Вызовов в этой сессии (с этим): продолжение codex сообщает накопленный
// расход сессии, как codex `exec resume` (alpha.86, A5); claude — расход вызова.
const sessionFile = join(sessions, session);
const inSession =
  (existsSync(sessionFile) ? Number(readFileSync(sessionFile, 'utf8') || '0') : 0) + 1;
writeFileSync(sessionFile, String(inSession));
const counter = `${scenarioPath}.count`;
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(n + 1));
const steps = scenario.steps;
const step = steps[Math.min(n, steps.length - 1)];
const prompt = readFileSync(0, 'utf8');
writeFileSync(
  `${scenarioPath}.call.${n}.json`,
  JSON.stringify({
    argv: args,
    resumed: resumed ?? null,
    session,
    prompt,
    cwd: process.cwd(),
    harnessEnv: Object.keys(process.env).filter((k) => k.startsWith('HARNESS_')),
    compose: process.env.COMPOSE_PROJECT_NAME ?? null,
  }),
);
if (step.exit) {
  if (step.stderr) console.error(step.stderr);
  process.exit(step.exit);
}
for (const [path, text] of Object.entries(step.files ?? {})) {
  mkdirSync(dirname(join(process.cwd(), path)), { recursive: true });
  writeFileSync(join(process.cwd(), path), text);
}
if (step.commit !== false && Object.keys(step.files ?? {}).length) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'agent',
    GIT_AUTHOR_EMAIL: 'agent@example.invalid',
    GIT_COMMITTER_NAME: 'agent',
    GIT_COMMITTER_EMAIL: 'agent@example.invalid',
  };
  execFileSync('git', ['add', '-A'], { env });
  execFileSync('git', ['commit', '-qm', `agent step ${n}`], { env });
}
// Сбой git после хода: метка индекса дерева (git add harness упадёт).
if (step.lockIndex) {
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
    encoding: 'utf8',
  }).trim();
  writeFileSync(join(gitDir, 'index.lock'), '');
}
const text = step.message ?? 'Done: the brief is implemented and committed.';
const out = (event) => process.stdout.write(JSON.stringify(event) + '\n');
if (codex) {
  out({ type: 'thread.started', thread_id: session });
  out({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text } });
  out({
    type: 'turn.completed',
    usage: {
      input_tokens: 1000 * inSession,
      cached_input_tokens: 400 * inSession,
      output_tokens: 200 * inSession,
    },
  });
} else {
  out({ type: 'system', subtype: 'init', session_id: session, model: 'fixture-model' });
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: session,
    // Claude: расход одного вызова, не накопленный итог сессии (ревью a86
    // S2) — controller не должен вычитать прежний ход.
    usage: {
      input_tokens: 1000,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 0,
      output_tokens: 200,
    },
    total_cost_usd: 0.05,
  });
}
