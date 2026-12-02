<!-- harness guide thin: Thin mode: one writer session per work, handover checked on a clean checkout, the whole flow for the lead -->

### Thin mode in one page

Thin mode (`harnessMode: thin`, alpha.73) uses the light environment (the
writer and gates run on the host with Docker, network, browser and ports,
with a write guard). The writer is treated as honest but fallible. Quality
comes from a clean-checkout check of the order's gates and one independent
review against the brief.

- One **work tree** per work (`worktrees/work-<id>`, branch
  `harness/work-<id>`) and one **writer session** per work. A rejected
  handover goes back into the same session with the reason, gate tails and
  open finding ids.
  A rejection only for files outside the write scope names the paths to drop
  and says the gates need not be rerun.
- A **handover** is one attempt. The harness commits the work tree, merges
  it into the current target on a fresh checkout, runs the order's own
  `gates` there, then the consumers' checks and requirements, then one review
  of the whole merge, then the order's `regressionGates`, then a CAS of the
  target. Ignored and untracked files never reach the check. Regression
  gates run only after an approved review; a failure goes back to the writer
  with its tail, and the next handover runs own gates and a new review.
- The work tree is kept until the work is accepted or cancelled.
  Accepting it removes the tree, the branch and the sessions.

### Set up

1. `$H init --repository <repo> --harness-mode thin`. This writes
   `harnessMode: thin` and `review.passes: { code: off }` (one review per
   handover).
2. `$H doctor --policy .harness/policy.json` names the mode. It warns
   `THIN_NO_RESUME` when the writer CLI cannot resume a session (then every
   handover is a new session with a summary of the tree; update the CLI). It
   warns `THIN_REVIEW_PASSES` when a second review pass is on.

### Plan: 3–5 works

`$H plan-request` asks for 3–5 tasks in thin mode. Each work is one coherent
user scenario through every layer it needs (API, UI, data, tests). Split only by repository or into
truly independent parts. `gates` lists only the work's own checks, one
gate per suite it owns: the writer runs exactly these. Slow suites of other
works it must not break go to `regressionGates` (the writer does not run
them). `plan-check` advises `THIN_PLAN_SIZE` outside 3–5 works.

Works with no path between them in `dependsOn` run in parallel (policy
`concurrency`). Add `dependsOn` only for a real build or runtime interface:
a UI work needs the API or SDK contract, not another UI work. Shared test
infrastructure (browser config, fixtures, env helpers) belongs to the
earliest contract work or one small work of its own. A check across two
surfaces is the release's job. `plan-check` advises `THIN_CHAIN` (3+ works in
one chain with a `dependsOn` link sharing neither a write scope nor a
contract: check that dependency), `THIN_SCOPE_OVERLAP`
(parallel works own overlapping write scopes) and
`THIN_GATE_CONFIG` (a work writes a gate's config file, e.g.
`playwright.config.ts`, but lacks that gate). Give heavy gates timeout
headroom. Plan review: `guide review`.

**Product questions first.** When open product questions can change a work,
record each in the task source (it holds only the works it names, `guide
recovery`), dispatch the rest, then `lead end --waiting owner`; the answer
arrives as `goals-changed`. No provisional answers.

### Run and wait

Start the run detached so it outlives your turn:
`$H run --detach --log <file> --graph … --policy … --state … --author …`.
Then wait with `$H wait --state <state>` (a long timeout, not a `status`
loop). Under the lead driver (`HARNESS_LEAD_DRIVE=1`, `$H lead drive`, see
`guide run`), end your turn instead; the driver wakes you on events.

### What wakes you

- **The work ran out of handovers** (`maxAttempts`, default 3). A rejection
  does not stop the work: the same session gets it, even the same failure
  again. After the last handover, diagnose the failure (`guide recovery`: explain, `diagnose`,
  `retry --by lead`). After a lead diagnosis (`diagnose`, then `retry`
  without `--reset`), the next handover **resumes the same session** with
  your diagnosis, the failure reason and the gate tails. A changed order
  (e.g. with owner answers) also **resumes the same session**, with the
  order diff. A changed runtime gives a **new session** with a tree summary. `retry --reset` (after the
  handovers or the neutral limit run out) resets the budget and keeps the
  tree and the branch; the next handover is a new session with the summary.
  Only `retry --start-over` (implies the reset) starts the work over from the
  target: the tree, the branch and the session are discarded, once.
- **`gate-environment`** (needs-lead, not counted, no queue pause). A
  handover check failed on the environment twice (an environment-class gate
  failure, a gate timeout with no failing test, a setup failure), each after
  one automatic rerun. On a tree from
  earlier handovers a setup failure does not stop
  the handover: the writer gets its output and fixes the files. Read the gate
  output in the failure, fix the environment or the gate command, then run
  `retry --by lead`.
- **`merge-conflict`** (needs-lead, not counted). The first conflict at
  verification is retried without you: the harness merges the target into
  the work branch, and the writer resolves the conflicted files (it edits
  them only; the harness concludes the merge). You get it only when the
  conflict repeats: `retry --by lead` does the same again, or change the
  order of the works.
- **Questions** from the writer: technical ones are yours (`input-answer
--actor lead --reason …`), product ones go to the owner (`guide recovery`).
  Rated 10, yours when every named area is `internal` or `migration`;
  `contract`, `api`, `product`, `acceptance`, no area or a critical path go
  to the owner. Before answering a migration question, check it is additive or reversible:
  one that deletes, truncates or irreversibly rewrites user data, or has no
  rollback, is the owner's — do not answer it, pass it on. User data means
  data at the release base: a table absent at
  `git show <release base>:<path>` has no production rows — yours
  (technical). The answer reaches the same session.
- **Release ready**: all works accepted.

A target move between the review and the CAS is not your event: the
harness re-checks the candidate without the writer, not counted.

### Release

As in `guide release`: `$H review-release --detach --log <f> --state <state>` runs the full
gates on a clean checkout of the target head and the release review against
the brief, the owner's answers and the failure paths. The review lists every
blocker in one round and checks the documentation against the target
(blocking with `release.docs: required`, a note with the default `advisory`).
Findings become one fixes work that goes through the same thin flow. When
the release has a docs step, that fixes work updates the docs too and you
name it the docs work (`--docs-work <fix-id>`, the label alone is not
enough); no separate docs work for the roots of its repository. Then
`release done`.

Solo flow (`thinFlow: solo`): `$H guide solo`.

### What thin mode does NOT have

- No candidate phase and no candidate→integration reuse (B2), no derived gate
  applicability (B1; explicit `when` still applies), no infrastructure holds
  of other works (C1), no fresh-tree rule (C3), no "same defect twice" stop.
  The writer's own runs inside its session are not attempts.
- No second review pass on handovers (`review.passes.code: off`).
- No adversarial hardening against the writer. Use `harnessMode: strict` for
  untrusted code or production secrets (the owner's decision).

### Reading the state

`$H status` and `$H explain` read the light-mode records (phase
`integration`). In `$H view --work <id>` each attempt shows `writerSession`:
`fresh` (new), `resumed` or `fallback` (a new session
after context overflow or a lost session, in the same attempt, at most once).
