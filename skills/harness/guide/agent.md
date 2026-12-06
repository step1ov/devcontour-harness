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
  `<state>/agent/<id>/hx-agent-<id>`, from `--base` (default: the
  repository's target ref, or the repository's current branch while the
  target ref does not exist yet; the choice is logged). The id comes from the repository and the brief
  text, so the same brief continues the same loop; an edited brief starts a
  new one. The agent's environment has no `HARNESS_*` variables and sets
  `COMPOSE_PROJECT_NAME=hx-agent-<id>-<state hash>`, so a stack the agent
  starts never shares a project name with another one. The agent commits
  itself; anything left uncommitted is committed by the harness before the
  review («harness: commit the agent's uncommitted changes»; no signing, no
  hooks, gate outputs left out). The turn and the session are recorded
  before these git steps; if they fail, or the worktree is no longer on the
  loop branch, the exit is an agent error and a rerun resumes the same
  session. Nothing is pushed. One driver per loop: the lock is created
  atomically, a dead driver's lock is taken over, and a driver removes only
  its own lock.
- **First prompt:** the brief, the owner's answers, a frame section (the
  flow's rules, the release frame rule and the frame conditions extracted
  from the brief: its «не трогать», «Ограничения», «Готово, когда» items
  and «как раньше» lines), the gates with their commands, and the rules:
  commit when the brief is done, do not change areas the brief forbids, ask
  the owner with a `harness-question` block only for a product decision.
  The frame section also lists the policy's protected paths (the harness
  configuration under `.harness/` included): neither a turn nor a fix edits
  them; if a setting would need such a place, the release works without it
  or makes it optional with a safe default, and the agent says so in its
  final message. A safe default is the existing configuration (a setting
  the project already has) or the feature switched off with a clear error
  when the setting is missing; it is never a fallback to a default host,
  port or service.
- **Rounds.** After each turn the harness runs `review-release` on
  `base..HEAD` of the branch (full gates in parallel with the review passes;
  the contract comes from the `--brief` and `--owner-answers` files, their
  sha256 recorded in the round). Blocking findings, red gates included, go
  back to **the same agent session** (resume) as one message with the same
  frame section (plus whatever the brief's frame sections add to the
  extracted conditions; the owner's answer message carries it too). Notes
  stay in the round record only. When the `--owner-answers` file changed,
  its new text goes to the same session with the next message.
- **Round mechanics.** A failed lifecycle `setup`/`ready` step of the
  round's gates run is retried once after 15 s (`docker compose build` one
  service at a time with `COMPOSE_PARALLEL_LIMIT=1`; recorded in
  `gatesRun.setupRetries`). If the setup still fails after the reviewer
  passes finished, their results are kept and a rerun on the same HEAD
  reuses them instead of calling the reviewer again (`passesFrom`). The
  clean-environment pass runs in parallel with the full gates only where
  that is safe: light mode with per-run host ports (`attemptEnv.ports`), no
  `-p` in lifecycle steps, no `container_name`, top-level `name:` or fixed
  host ports in the compose files, and no leased resources on the gates;
  its setup starts after the full run's environment is up. Otherwise it
  runs after the full run, as in alpha.85. These round
  mechanics and the grouping below are this flow's only; pair and lead
  rounds work as in alpha.85.
- **One root cause.** Blocking findings that are new in the same round and
  name the same setting the release introduces (a key the release adds to
  an environment example or a compose file, absent from the merge-base
  tree) share a `rootCause`: they reach the agent as one finding and count
  as one in the round balance. Other `UPPER_SNAKE` names (constants, enum
  values, error codes) are not grouped. A new finding never hides in an
  older group: it counts as added even when an open finding of an earlier
  round names the same setting, so the «added > closed» stop still works.
  A group counts as closed only when no open blocking finding names its
  setting; an open member of a group keeps its `rootCause`.
- **Settings in protected places (every flow).** A setting the harness
  configuration (`.harness/`) or another protected path lacks is reported
  once per key as «Protected configuration does not provide X» at the
  release file that reads it, never as a place to edit. When the full gates
  pass on that head (run by this review or already recorded), the finding
  is a non-blocking note that asks to confirm the setting is optional.
- **Stops for the owner (exit 20):** the round cap (`release.maxRounds`,
  default **3** in this flow) is reached with blocking findings, or a new
  review is needed after the rounds are used up; a round brought more new
  blocking findings than it closed; the agent asked a question; the target
  ref (`target-moved`) moved sideways so the branch no longer
  fast-forwards, was moved during the finish (the compare-and-swap failed),
  or is checked out in a worktree of the repository. `--continue-round`
  grants one more fix round (one more review after an approved round);
  `--answer '<text>'` or an edit of the `--owner-answers` file answers a
  question and resumes the same session. A rerun after `target-moved` with
  the same branch HEAD repeats only the finish, with no new round; a new
  HEAD gets a new review. When the target already contains the branch HEAD
  (the owner merged the release and moved on), the finish records the
  release as done and leaves the target alone.
- **Release done is automatic:** when a round is approved the harness
  fast-forwards the target ref to the branch HEAD (compare-and-swap; a
  missing target is only created if it is still missing), tears down the
  docker stacks of this state directory (the same teardown as `release
done`; the agent's worktree lies under the state directory), removes the
  worktree and only then records the release as done; the branch stays.
  Exit 0. Every drive exit runs the same teardown, and the command's data
  names the teardown of that exit. The teardown leaves running attempts,
  worktrees of loops whose driver runs and the policy's repository
  directories alone; a project whose name is not unique to the harness
  loses only its own containers. When a repository is the state directory
  itself, only stacks started from attempt worktrees and `<state>/agent`
  are torn down. The teardown also removes the images of this state's check
  runs (gates, clean-environment pass, smoke) by reference, never another
  state's tag; the drive sweeps this state's controller temp roots at start
  and at exit.
- **Other exits:** 21 no progress (a turn without commits, the same HEAD as
  the previous round, a refused review, or a `NOT_READY` round whose every
  failed gate is an environment or tool failure the agent cannot fix —
  rerun to retry; such a refused round does not count towards
  `release.maxRounds`), 23 agent error
  (the agent CLI failed; the turn log is under `<state>/agent/<id>/turns/N`;
  rerun repeats the turn), 16 aborted. A lost session is replaced once by a
  fresh one with a summary of the release so far.
- **Visibility.** `status` prints «Цикл agent …» and the operator view
  (revision 12) has an `agent` section: the state (agent writing, round N
  review, waiting for the owner, done), round and cap, blocking findings of
  the last round, the agent's question. The command's data has `timings`:
  minutes per turn and per round (review and gates), owner waits, wall time
  and token usage of the agent (the sum of per-turn increments of resumed
  sessions) and the reviewer (refused reviews included, named in
  `tokens.reviewerRefused` and `loop.refused`); each turn records its
  model.
- **The agent runs without a sandbox** (codex `danger-full-access`, claude
  `bypassPermissions`) in its worktree and without `HARNESS_*` variables;
  run it only where you would run that agent yourself.
