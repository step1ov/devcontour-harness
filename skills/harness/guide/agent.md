<!-- harness guide agent: Agent flow: one agent session writes a single-brief release, the harness reviews it in rounds -->

### Agent flow in one page (`harness agent drive`, alpha.85)

The default for a release built from **one brief in one repository**. One
plain agent session writes the whole release in its own branch; the
harness only reviews it. There are no works, attempts, handover gates, lead
or task-source tasks. Pair and solo stay for releases of several works.

**Before the first drive** the repository must be set up as usual
(`setup`, policy with one repository, a `test` gate and a writer role whose
runtime is `codex` or `claude`, `doctor` clean). Then:

```bash
$H agent drive --brief brief.md [--owner-answers answers.md] [--base <ref>] \
  [--agent '<writer command>'] [--continue-round] [--answer '<text>']
```

- **Workspace.** Branch `harness/agent-<id>` in a worktree under
  `<state>/agent/<id>/worktree`, from `--base` (default: the repository's
  target ref). The id comes from the repository and the brief text, so the
  same brief continues the same loop; an edited brief starts a new one. The
  agent commits itself; anything left uncommitted is committed by the
  harness before the review («harness: commit the agent's uncommitted
  changes»). Nothing is pushed.
- **First prompt:** the brief, the owner's answers, a frame section (the
  flow's rules, the release frame rule and the frame conditions extracted
  from the brief: its «не трогать», «Ограничения», «Готово, когда» items
  and «как раньше» lines), the gates with their commands, and the rules:
  commit when the brief is done, do not change areas the brief forbids, ask
  the owner with a `harness-question` block only for a product decision.
- **Rounds.** After each turn the harness runs `review-release` on
  `base..HEAD` of the branch (full gates in parallel with the review passes;
  the contract comes from the `--brief` and `--owner-answers` files, their
  sha256 recorded in the round). Blocking findings, red gates included, go
  back to **the same agent session** (resume) as one message with the same
  frame section (plus whatever the brief's frame sections add to the
  extracted conditions; the owner's answer message carries it too). Notes
  stay in the round record only.
- **Stops for the owner (exit 20):** the round cap (`release.maxRounds`,
  default **3** in this flow) is reached with blocking findings; a round
  brought more new blocking findings than it closed; the agent asked a
  question; the target ref moved so the branch no longer fast-forwards.
  `--continue-round` grants one more fix round; `--answer '<text>'` or an
  edit of the `--owner-answers` file answers a question and resumes the same
  session.
- **Release done is automatic:** when a round is approved the harness
  fast-forwards the target ref to the branch HEAD (compare-and-swap), tears
  down the docker stacks of this state directory (the same teardown as
  `release done`; the agent's worktree lies under the state directory),
  removes the worktree and keeps the branch. Exit 0. Every drive exit runs
  the same teardown.
- **Other exits:** 21 no progress (a turn without commits, the same HEAD as
  the previous round, or a refused review — rerun to retry), 23 agent error
  (the agent CLI failed; the turn log is under `<state>/agent/<id>/turns/N`;
  rerun repeats the turn), 16 aborted. A lost session is replaced once by a
  fresh one with a summary of the release so far.
- **Visibility.** `status` prints «Цикл agent …» and the operator view
  (revision 12) has an `agent` section: the state (agent writing, round N
  review, waiting for the owner, done), round and cap, blocking findings of
  the last round, the agent's question. The command's data has `timings`:
  minutes per turn and per round (review and gates), owner waits, wall time
  and token usage of the agent and the reviewer.
- **The agent runs without a sandbox** (codex `danger-full-access`, claude
  `bypassPermissions`) in its worktree and without `HARNESS_*` variables;
  run it only where you would run that agent yourself.
