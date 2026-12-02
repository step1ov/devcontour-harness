// Поддельный `harness review-release`, который запускает сам `lead drive`
// (alpha.82; не модель): первый аргумент — исход (`approved`, `findings`,
// `none`), дальше — команда и её аргументы, как их передаёт `detachRun`.
// Ставит метку идущего ревью, дописывает строку в `<state>/fake-review-launches`,
// через 300 мс пишет раунд ревью выпуска на текущую принятую цель (`none` —
// без раунда: отказ gates) и снимает метку.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_OWNER, digestOf, type CodeReviewRecord } from '../../../src/contracts/index.ts';
import { markReleaseReview } from '../../../src/control/detach.ts';
import { releaseReviewState } from '../../../src/control/release-review-state.ts';
import { SqliteExecutionStore } from '../../../src/storage/sqlite.ts';

const [mode, command, ...args] = process.argv.slice(2);
const state = args[args.indexOf('--state') + 1]!;
const unmark = markReleaseReview(state);
appendFileSync(join(state, 'fake-review-launches'), `${command} ${args.join(' ')}\n`);
process.stdout.write(`fake release review started (${mode})\n`);
await new Promise((r) => setTimeout(r, 300));
if (mode === 'none') {
  process.stdout.write('fake release review: NOT_READY gates refused on the target\n');
  unmark();
  process.exit(3);
}
const store = new SqliteExecutionStore(join(state, 'state.sqlite'), 'fake-review');
try {
  const now = new Date().toISOString();
  const repo = store.read((view) => releaseReviewState(view, {}).repositories[0]!);
  const round =
    store.read(
      (view) =>
        view
          .locals('code-reviews', WORKSPACE_OWNER)
          .filter((r) => r.value.kind === 'release' && r.value.repositoryId === repo.repositoryId)
          .length,
    ) + 1;
  const approved = mode === 'approved';
  const head = repo.target!;
  const base = repo.base ?? head;
  const record: CodeReviewRecord = {
    id: `CR-release-${round}`,
    kind: 'release',
    acceptance: false,
    subject: digestOf('release-' + repo.repositoryId),
    repositoryId: repo.repositoryId,
    role: 'reviewer',
    refs: { base, head },
    base,
    head,
    mergeBase: base,
    files: [],
    filesTotal: 0,
    commits: 1,
    diffDigest: digestOf('diff'),
    round,
    at: now,
    approved,
    summary: approved ? 'выпуск годен' : 'есть блокирующая находка',
    authorRuntime: 'claude',
    reviewerRuntime: 'codex',
    sameVendor: false,
    reviewerBinding: digestOf('binding'),
    findings: approved
      ? []
      : [
          {
            id: digestOf('finding-' + round),
            severity: 'blocking',
            message: 'нет проверки пустого ввода',
            status: 'open',
            openedIn: round,
            changedIn: round,
          },
        ],
    artifact: `reviews/release-${round}.json`,
  };
  store.transact('findings.recorded', (tx) =>
    tx.putLocal('code-reviews', WORKSPACE_OWNER, record.id, record),
  );
  process.stdout.write(
    `fake release review: round ${round} ${approved ? 'approved' : 'not approved'}\n`,
  );
} finally {
  store.close();
  unmark();
}
process.exit(mode === 'approved' ? 0 : 3);
