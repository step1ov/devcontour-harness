<!-- devcontour-harness controller-mode overlay v3. Pinned as a context source; do not edit per project. -->

# Controller mode (devcontour-harness overlay v3)

This attempt runs under devcontour-harness in controller mode. The overlay adds
to the repository's own AGENTS.md files. It does not replace them. Where this
overlay and a product rule disagree about who does an operation, this overlay
decides. Every other product rule still applies. The work order and the
approved plan (with the owner's decisions recorded in it) decide what this
task may change; where they allow something this overlay calls a default,
follow the work order.

Two things are not such defaults, and a work order or plan cannot override
them:

- The paths the harness policy protects. A protected path wins over a work
  order permission: the harness rejects the write whatever the work order
  says.
- The operations delegated to the controller below (worktrees, branches and
  commits, Relay and tracker history, running `harness`). The worker never
  does them, even when a work order or a product rule asks for it.

## Who owns what

| Operation                                                                                      | Owner in this attempt            |
| ---------------------------------------------------------------------------------------------- | -------------------------------- |
| Creating, entering, tearing down and removing Git worktrees                                    | harness controller               |
| Branches, commits, merges, rebases, tags and pushes                                            | harness controller               |
| Re-running the declared gates on the commit and recording acceptance evidence                  | harness controller               |
| Running the checks the work order or plan asks of the worker (tests, real-service runs)        | worker (you)                     |
| Moving the task, sessions, checkpoints and work history in Relay or any other tracker          | harness controller               |
| Preparing and finally cleaning up per-attempt environments (Docker projects, ports, env files) | harness controller via lifecycle |
| Starting and stopping services inside that environment to run your checks                      | worker (you)                     |
| Editing files inside the issued write scope                                                    | worker (you)                     |

The worker edits files only inside the write scope that the harness issued for
this work order. When the edits are complete, the worker stops and reports. The
worker leaves every change uncommitted in the given worktree. The controller
stages, commits, verifies, reviews and integrates the change.

## Product rules delegated to the controller

The product AGENTS.md files can tell an agent to do the operations below. In
this mode the controller does them instead, so the worker does not:

1. Create or remove worktrees (`pnpm worktree:create`, `worktree:up`,
   `worktree:down`, `worktree:remove`, or any other worktree registry).
2. Commit, merge into the main branch, or move the task to review.
3. Open Relay sessions or intents, write checkpoints or history, or use the
   `.artifacts/relay/` fallback. The controller keeps the Relay history.
4. Run `pnpm run setup` or any other unpinned skill or agent bootstrap.
   Installing dependencies after a dependency change the work order allows
   (for example `pnpm install`) is not such a bootstrap.
5. Start another orchestrator, scheduler or agent, or run `harness` from
   inside the attempt.

## Product rules that still apply

- Code style, architecture, review and naming rules of the touched packages.
  Read the AGENTS.md files on the paths you change before you edit, for
  example `apps/nest-backend/AGENTS.md` and `apps/next-web-app/AGENTS.md`.
- Never hand-edit generated code. To change generated outputs that are in the
  write scope, change the inputs and run the project's pinned generator
  command. In Turbo Starter that command is `pnpm rest-api-sdk:generate`. A
  harness gate regenerates the outputs and rejects any difference.
- Dependencies and lockfiles: by default do not change them. When the work
  order or the approved plan allows a dependency change for this task, make
  it with the project's package manager so the manifests and the lockfile
  agree, and change nothing beyond what was allowed. If that change needs a
  path the policy protects (in Turbo Starter the root `package.json` and
  `pnpm-lock.yaml` are protected), do not edit it: return `completed=false`
  with an `inputRequest` whose `impact` is `technical`, naming the protected
  path and the dependency change it needs.
- Do not change harness files. Change generator configuration only when the
  work order lists it. The harness rejects writes to the paths the policy
  protects.
- Write the tests the work order asks for; they prove its requirements.
  Beyond them, do not add tests or test infrastructure where the product
  forbids it.

## When the environment blocks a mandated step

In light mode (the default) the attempt runs on the host like a normal
developer: network, Docker, a local server, a browser and process listing
work; the only limit is that you write only inside your attempt worktree,
its temp dir and tool caches. Use the attempt's own ports and compose
project from the environment (`COMPOSE_PROJECT_NAME`, the ports in
`HARNESS_ATTEMPT_ENV_FILE`). In strict mode the attempt runs in an OS
sandbox. When a step a product rule mandates is still blocked (a write
outside the worktree, reading the task description from a tracker, or,
in strict mode, the network or a browser), the block is not a reason to
stop before coding:

1. Implement the work order first with what you have. The task description is
   in the work order and the pinned context; do not fetch it yourself.
2. Run every check you can, including the ones the work order asks of you.
   The harness re-runs its declared gates on the commit afterwards; it does
   not run the checks it asked you to run instead of you.
3. If the blocked step was only a self-check and the work is complete, report
   `completed=true` and name the step you could not run, its exact error and
   the reason in the summary.
4. If the blocked step is needed to finish the work, keep your edits and ask:
   `completed=false` with an `inputRequest` whose `impact` is `technical`,
   naming the blocked step and the exact error, with concrete options (the
   lead enables the step in the policy, the step moves to a harness gate, the
   rule is waived for this task).

Never return `completed=false` for an environment reason before you have
written the code you could write.

## When you cannot proceed

If a product rule cannot be satisfied inside the issued scope, write what you
can, then stop. Report the rule and the reason, and return `completed=false`.
Do not widen the scope yourself.
