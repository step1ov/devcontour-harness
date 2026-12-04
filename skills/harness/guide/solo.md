<!-- harness guide solo: Solo thin flow: one work and one writer session per repository for the release, review once at release -->

### Solo flow in one page

A separate thin flow (alpha.79) for a release built like one developer
would: one work per repository, one writer session with real services,
fast checks at every handover, the full gates and the independent review
once at release. Only with `harnessMode: thin`; `doctor` names the flow.
The default flow (`works`, no field) is unchanged.

- **One work per repository.** `plan-request` asks for the whole release in
  a repository as one coherent work; `plan-check` advises
  `THIN_SOLO_PLAN_SIZE` when a repository has more than one work.
- **Product questions first.** When the outline or the setup raised product
  questions that can change a work, record each in the task source (it holds
  only the works it names, `guide recovery`), dispatch the rest, then
  `lead end --waiting owner`; the answer arrives as `goals-changed`, and you
  register the work after it. An answer that arrives later reaches the same
  session as an order diff.
- **Fast gates on the order:** types, lint, build, unit and the work's own
  fast acceptance file. No `regressionGates` (validate refuses them for every solo work, sensitive ones included: the heavy suites are the writer's before handover and the full gates run at release). The
  writer is told it owns the release, has real services and must run the
  heavy suites its change touches before handing over.
- **A handover** is the thin handover without the review: own gates on a
  clean checkout of the merge, consumers, requirements, then the CAS.
  **Sensitive works are reviewed at handover** (alpha.81): a work labelled
  with one of `review.passes.sensitiveLabels` (default `security`,
  `payments`, `auth`) gets the per-handover independent review as in the
  works flow, its second pass per `review.passes.sensitive` (default
  `always`). Label a work sensitive only when it itself changes
  authentication, authorization, security or payment code paths — not every
  work of a product that has accounts. A **release fix** (a work first
  registered after a release review round of its repository in this
  release) has no handover review whatever its labels: the next release
  round reviews it; do not copy the labels of the work it fixes. A gate
  outside the order whose definition the work changed (its runner config,
  `--config` file or `package.json` script) runs there too, after the own
  gates (stage `integration-gate-config-changed:<gate>`).
- **One thread per repository.** The tree (`worktrees/solo.<repo>`) and the
  sessions stay after acceptance. The next work of that repository in the
  release (your release-fixes work, a rework) switches the tree to its own
  branch at the current target and **resumes the same session** with the
  full new order. `release done`, cancelling its last work and
  `retry --start-over` discard the thread.
- **"Accepted" means the mechanical handover checks passed**, not
  "reviewed": a plain solo work is reviewed only by the approved release
  review of its repository. Until then `status` shows it as
  «принято (ревью — на выпуске)» / "accepted (review at release)"; a newer
  accepted target makes the approval stale and the line returns until the
  next round approves. Do not report the release as reviewed before
  `review-release` approves it.
- **Release, as usual:** `review-release` (the full gates and the release
  review with its second pass). Findings → one fixes work per repository per
  round; it continues the same writer session by itself. Then
  `review-release` again, then `release done`.

### Pair flow (`thinFlow: pair`, alpha.84)

The solo thread without the coordination around it; opt-in. With
`$H lead drive --brief <file>` on a set-up repository (one repository, a
test gate, doctor clean, no works yet) the driver registers the release
order from the brief itself and starts the run: no lead session, no plan
review. Smoke with the writer probe runs alongside; its failure stops the
run and wakes you with the result (fix the environment, then
`run --detach`). Handovers have no gates and no review, sensitive labels
included. Release review findings go back to the same writer session as a
fixes order the driver builds itself; the next round checks them. You are
woken for writer questions, failures, budget, the approved release
(`release done`), a round where a gate failed for environment or tool
reasons (`controller-gate:*` saying so: your repair, not the writer's) and
the round-cap stop (`release.maxRounds`, default 4, or
a round with more new blocking findings than it closed: the driver exits
`owner`; the owner continues with `$H lead drive … --continue-round`, one
more fixes order for that round). The release review second pass is always
strict in pair. First-time setup is yours as in solo.
