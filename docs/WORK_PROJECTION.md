# Work Projection operations guide

## Outcome

Work Projection is the joined operational record for one canonical GitHub
Issue. It removes the need to correlate a ticket, Steward task, pull request, QA
attempt, Buzz thread, and Forge card manually. It is deliberately rebuildable:
deleting its cached Ledger state does not delete or mutate any authority record.

## Authority model

| Concern | Authority |
| --- | --- |
| Work identity and lifecycle labels | GitHub Issues |
| Execution, approval gates, and audit | Steward control |
| Delivery evidence | GitHub PRs/checks and QA task |
| Verified human conversation | Buzz |
| Board presentation and controlled proposals | Forge |
| Joined search/status | Ledger Work Projection |

The stable key is `ticket:owner/repository#number`. The item carries a SHA-256
`projectionVersion`; every mutation must present the version the caller reviewed.
Conflicts return `stale_projection` without changing authority state.

## Interfaces

Ledger read bearer:

```text
GET  /api/work/items
GET  /api/work/items/:ticket-or-task-ref
GET  /api/work/status
POST /mcp  (work_list, work_get, work_reconcile_status)
```

The item list accepts `active=true|false` in addition to its project, phase,
attention, limit, and cursor filters. The Workspace Tasks page requests
`active=true`, so terminal `closed` history does not crowd current work. A
closed issue with live execution remains visible as `cancel_pending`; complete
history is still available with `active=false` or an explicit `phase=closed`.

Steward control/action bearer:

```text
POST /integrations/steward/v1/work-actions
GET  /integrations/steward/v1/work-actions/:action-id
POST /integrations/steward/mcp
```

Structured actions are `submit`, `deny`, `cancel`, `approve`, and `steer`.
Approval and steering still require the separate approval credential, and
machine-sourced approval still requires a verified allowlisted Buzz identity.
The Workspace BFF exposes submit/deny/cancel only; it never receives the
approval token.
Ledger supplies the currently eligible action/task pairs; both the Workspace and
Steward enforce them. A current projection version alone is insufficient: GitHub
and Steward sources must be fresh, the lifecycle transition must be valid, and a
second submit is refused until Ledger observes the first task.

## Derived phases and Forge lanes

| Phase | Forge lane |
| --- | --- |
| `triage` | `triage` |
| `ready` | `todo` |
| `executing`, `awaiting_approval`, `reviewing`, `cancel_pending` | `blocked` |
| `verified`, `closed` | `done` |
| `blocked`, `drifted` | `blocked` |

Forge defaults to `FORGE_PROJECTION_MODE=observe`. Observe records intended
updates and CI recovery candidates without PATCHing cards, commenting, or closing
issues. Dispatch writes the authoritative lane and a
`work-item:<key> version:<digest>` marker. A manual move cannot close GitHub
unless the joined phase is already `verified` or `closed`.

The lifecycle registry explicitly determines which repositories require a joined
projection. A missing projection for an enrolled repository blocks reconciliation.
Other tracked repositories mirror authoritative GitHub closure and exact CI
recovery without being enrolled into the autonomous work loop. Observe remains
read-only for those mirrors; dispatch applies the changes. Both paths retain the
global Ledger freshness preflight.

CI autofix recovery verifies the newest run of the source workflow and branch.
Only a newer completed success permits recovery closure; pending, failed, and
cancelled runs remain open. A deleted non-default branch can instead close as
obsolete (`not_planned`) when a same-repository PR merged it into the default
branch and commit ancestry proves that PR contains the failed source commit.
For an active workflow, the latest default-branch run must succeed on its current
commit. A disabled or deleted source workflow is recorded as retired, without
claiming that its failed run recovered. Deleted unmerged branches, ambiguous
evidence, and native cards with active work remain open.
Successful later attempts of the original run also qualify: GitHub preserves
the run ID and creation time on rerun, so the attempt/update evidence is recorded.
For enrolled repositories, the projection must
also be fresh and unambiguous with no active implementation, QA, cancellation,
or pending approval. Observe persists the candidate and source/run provenance.
Dispatch posts the evidence and closes GitHub, then waits for a fresh Ledger
projection to move Forge to Done. Recovery provenance survives later closed-issue
passes, and a fresh GitHub read prevents repeated recovery comments/closures.

The Workspace adapter reopens completed cards through native `triage` before
moving them to `blocked`. This records upstream reopen/dependency events and
keeps imported cards non-dispatchable. Already-completed cards still accept
updated source evidence without repeating the completion transition. A failed
board update retains the latest observed GitHub state and the reconciliation
error, rather than preserving an outdated closed-issue snapshot.

`REGISTRY_RECONCILER_MODE=dispatch` enables add-only project and lifecycle label
repair for the canonical registry. `observe` reports planned additions without
writing them. Labels provide routing; adding `loop:triage` does not start work.

Forge's native `running` state is an execution claim and can only be entered by
its dispatcher; it has no native `review` state. Imported cards therefore use
`blocked` for every Steward-owned active phase. This keeps Forge passive and
non-dispatchable while the joined Work view shows the exact phase and approval
state. Project Bots must never claim a Forge card merely to mirror Steward work.

## Failure behavior

- Multiple loop labels, duplicate active implementation/QA tasks, missing claim
  targets, stale sources, unavailable sources, and lane mismatches stay visible
  as drift.
- Open issues with zero or multiple `loop:*` labels cannot be submitted.
- Duplicate roles expose no arbitrarily selected task. Missing or misplaced
  Forge cards are read from the real nested project-state mapping and reported.
- A closed issue with active work becomes `cancel_pending` until linked work is
  terminal.
- A source outage retains the last-good source slice, marks it stale/unavailable,
  and disables dependent actions. Ledger failure stops Forge reconciliation
  before mutation; even projection `off` never restores card-done closure.
- Forge checks every represented global Ledger source status before reading pages, so an empty or
  retained stale projection cannot mass-move cards. A failed GitHub comment
  fetch retains prior task links and marks the whole GitHub slice unavailable.
- Buzz-origin actions bind the signed event to an allowlisted signer and the
  exact command, task, detail, and thread before receiving Buzz provenance.
- Identical action replay returns one durable receipt. Different content under
  one action ID returns `idempotency_conflict`.
- Crash-left `requested` receipts recover only where authority state proves the
  transition. Uncertain submit/steer operations require inspection.

## Rollout

1. Keep `WORK_LOOP_MODE=off`, `POLICY_LANE_MODE=observe`, and
   `FORGE_PROJECTION_MODE=observe`.
2. Verify `/healthz` source availability and `/api/work/status` attention/drift.
   Status also reports oldest active/pending-approval work, rollout modes, and
   requested/applied/failed structured-action counts.
3. Sample triage, active, approval, review, blocked, verified, closed, missing
   Forge, and unavailable-source records in the joined Tasks page.
4. Populate the root-only hosted-agent secret `ledger_read_token`, reinstall
   agent configs, and confirm `work_list` succeeds while mutation tools remain
   absent.
5. Promote only `FORGE_PROJECTION_MODE=dispatch`; sample again before changing
   any independent work-loop or autonomy mode.

Rollback is `FORGE_PROJECTION_MODE=off` plus recreation of project-bots. The
legacy Kanban remains below the joined Work panel throughout rollout. Removing
Workspace Ledger/action credentials disables the panel fail-closed. Never
delete `steward_control_data` to rebuild Ledger: that volume owns tasks and action
receipts, not disposable projection state.

## Verification commands

```bash
npm test --prefix ledger
npm test --prefix steward-control
npm test --prefix project-bots
npm test --prefix automation-runner
npm test --prefix workspace-ui
node --test tests/work-projection-system.test.mjs
docker compose config --no-interpolate --quiet
```

Production promotion additionally requires real-credential health queries and
shadow samples. Local tests intentionally use fake GitHub, Ledger, Steward, Buzz,
and Forge adapters and do not deploy or mutate production.
