# Buzz control plane

## Optional: connect your own Buzz relay

Optional: connect a Nostr-based Buzz relay you run yourself. Configure your own service identity, private-channel membership, signed command workflow, and channel/owner bindings. Telegram can relay authorized commands through Buzz; it is not a separate approval authority. See the Telegram [BotFather instructions](https://core.telegram.org/bots#how-do-i-create-a-bot) to create your own bot. Connectivity probes are not proof of approval or task execution.

## Purpose

`steward-control` is the two-way bridge between the private Buzz
`steward-control` channel and the Steward/Hermes orchestrator. It also exposes the
same durable task manager to authenticated software agents through REST and
MCP.

## Public endpoints

```text
GET  https://steward.example.com/integrations/steward/health
POST https://steward.example.com/integrations/buzz/commands/<buzz-event-id>
POST https://steward.example.com/integrations/steward/v1/tasks
GET  https://steward.example.com/integrations/steward/v1/tasks
GET  https://steward.example.com/integrations/steward/v1/tasks/<task-id>
POST https://steward.example.com/integrations/steward/v1/tasks/<task-id>/steer
POST https://steward.example.com/integrations/steward/v1/tasks/<task-id>/approve
POST https://steward.example.com/integrations/steward/v1/tasks/<task-id>/deny
POST https://steward.example.com/integrations/steward/v1/tasks/<task-id>/cancel
POST https://steward.example.com/integrations/steward/mcp
```

The health endpoint is public. Workflow intake uses
`BUZZ_STEWARD_WORKFLOW_TOKEN`. REST and MCP use three distinct credentials, because
submitting work and authorizing a push are different levels of trust:

- `STEWARD_CONTROL_API_TOKEN` submits tasks, reads task state, and denies or
  cancels work. Task-submitting services get this one and nothing else.
- `STEWARD_APPROVAL_API_TOKEN` is the approval authority. `approve` and `steer`
  require it over both REST and MCP, and it must differ from
  `STEWARD_CONTROL_API_TOKEN`. The service refuses to start if the two match.
- `STEWARD_CONTROL_READ_TOKEN` is optional and read-only, for supervised manual
  Buzz workflows. It authorizes the read-only connectivity probe, `GET /v1/tasks` and
  `GET /v1/tasks/<task-id>` over REST and only `steward_get_task` and
  `steward_list_tasks` over MCP; every other route and tool returns HTTP 403,
  and `tools/list` advertises only those two tools. It is matched before the
  control and approval credentials, and must differ from the workflow, control
  and approval tokens or the service refuses to start. Requests on this
  credential are identified internally as `credential:read-api`. See
  [operations](OPERATIONS.md) for integration checks.

Approval rules:

- `approve` releases a push or pull request and `steer` rewrites what the agent
  does mid-flight, so both are refused with HTTP 403 for a caller holding only
  `STEWARD_CONTROL_API_TOKEN`. The MCP tools `steward_approve_task` and
  `steward_steer_task` enforce the same rule.
- `deny` and `cancel` only stop work, so they still accept
  `STEWARD_CONTROL_API_TOKEN`.
- If `STEWARD_APPROVAL_API_TOKEN` is unset, every REST and MCP approval and steer
  is refused. There is no fallback to the submit token. Buzz approval by an
  allowlisted pubkey is unaffected.
- A task submitted by a machine (`source` of `agent-api` or `automation`) cannot
  be approved by any REST or MCP credential, including the approval token. Its
  approval must arrive through the Buzz path from an allowlisted pubkey, so a
  credential holder can never approve its own submission. Buzz-submitted tasks
  (`source` of `buzz`) are approvable with the approval credential.
- The audit actor is derived from the credential that authenticated the request
  (`credential:control-api` or `credential:approval-api`), or from the verified
  Buzz pubkey. A caller-supplied `actor` is appended as a display hint only, so
  `/data/tasks.json` always records which credential approved a push.

## Two approval gates

A task runs in one of two modes, selected by the optional `mode` field on
`POST /v1/tasks`. A submission that omits `mode` runs in `fix` mode, which is
exactly what every existing caller already gets.

- `fix` (the default) investigates and implements, then pauses once before
  pushing.
- `triage` investigates read-only and stops at an estimate. It writes nothing.

A `triage` task passes two gates that mean different things:

1. **The plan.** Hermes investigates without modifying a file and returns a
   structured estimate. The task pauses at `awaiting_approval` and the estimate
   is rendered in the Buzz thread. Approving it means "this is worth doing".
   Denying it drops the incident before any code was written.
2. **The change.** Approval switches the task to `fix` mode and resumes the same
   Hermes session with write permission and the unchanged execution contract.
   The fix pauses again at `awaiting_approval` before any push or pull request.
   Approving that one means "this diff may leave the machine".

The pre-push gate shows the change itself rather than the agent's account of it.
When a task pauses at `awaiting_approval` outside triage, the controller reads
the prepared worktree and renders `git diff --stat` against the attested base
SHA, the names of any untracked files (which have no diff of their own), and a
bounded excerpt of the patch, stored on `approval.diff` and posted under
`Change on disk:` in the Buzz thread:

```text
Approval requested: push branch
Risk: external write
Change on disk:
Acme/Demo (vs d716083de7ac)
retry.ts | 4 ++--
 1 file changed, 2 insertions(+), 2 deletions(-)
Untracked, not in the diff above: retry.test.ts
<fenced diff block>
  @@ -1,7 +1,7 @@
  -  } catch (error) {
  -    throw error;
  +  } catch (cause) {
  +    throw cause;
</fenced diff block>
[diff truncated: 4120 more characters]
```

Every part is capped: 3,000 characters of patch across all repositories in the
task, 1,000 per repository for the file list, 500 for untracked names, and 8,000
for the stored `approval.diff`. That sits inside the Buzz client's own 12,000
character limit, so a large change cannot flood or break the message, and the
omitted patch length is printed instead of being dropped in silence. Because the
diff is taken against the base SHA, committed, staged, and unstaged work all
appear. If the worktree cannot be read, the gate says so rather than quietly
falling back to the agent's self-report. The approval still requires a human
either way.

Both gates use the same `/steward approve` and `/steward deny` commands and the
same authority rules. A machine-sourced task (`agent-api` or `automation`)
passes neither of them over REST or MCP; both approvals must arrive from an
allowlisted Buzz pubkey. The stale-base re-fetch runs on both, so an estimate
made against a commit that has since moved cannot be approved into a fix.

The agent never authorizes itself. A 21-point estimate and a 1-point estimate
both simply wait for a human. There is no threshold that auto-proceeds and none
that auto-declines.

## Telegram command receipts

Telegram is a signed keyboard for Buzz, not another approval authority. The
bridge answers a Confirm callback with `Sending approval…` before task lookup or
Buzz publication. After Buzz returns a valid event id it sends
`✅ Approval sent for <task>. Waiting for Steward to acknowledge.` This means only
that the signed event reached Buzz; it does not mean Steward accepted the action.

Every Buzz `approve`, `deny`, `steer`, and `cancel` command processed by
`steward-control` adds one bounded public-safe `commandReceipts` entry to the
task. The entry includes the exact `eventId`, action, accepted/rejected result,
task status, timestamp, and a fixed safe code. Accepted receipts are written in
the same transaction as the task transition. Rejected receipts never expose a
stack, repository path, credential, diff, or provider response. Replaying the
same event returns the existing receipt; another event cannot make an already
applied decision appear newly accepted.

The Telegram bridge polls this read-only task state independently every two
seconds. It reports queued or started work only when `commandReceipts.eventId`
matches the exact event id returned by Buzz and the receipt action matches the
action sent. Queued then running produces two ordered messages; a first
observation at running produces one combined accepted/started message. A fixed
rejection or the two-minute acknowledgment timeout never produces a queued or
started claim. Pending actions and a bounded completion-dedupe window live in
`bridge-state.json`, so a restart resumes reconciliation without reposting the
Buzz command or duplicating acknowledgments.

The triage execution contract prohibits creating, modifying, or deleting any
repository file, and prohibits `git add`, `git commit`, `git checkout`,
`git branch`, `git push`, pull requests, deploys, and production or cloud
changes. Reading files and running existing read-only or test commands to
reproduce the failure is allowed, and the worktree must be left clean. A clone
is still prepared exactly as it is for a fix task, so triage reads real code at
an attested SHA.

The controller checks that rather than trusting it. When a triage run finishes,
it runs `git status --porcelain` in every prepared worktree itself. If any of
them reports a change, the task fails, the estimate is discarded however
well-formed it is, a `triage_readonly_violation` audit entry records what
changed, and the Buzz thread says so. A failed task is terminal, so a run that
wrote to the disk can never be approved into a fix.

### The estimate envelope

A triage run ends with the estimate on its control line:

```text
STEWARD_CONTROL_JSON: {"status":"awaiting_approval","estimate":{
  "kind": "triage", "v": 1,
  "points": 3,
  "confidence": "medium",
  "reproduced": true,
  "timeEstimateMinutes": { "low": 30, "high": 90 },
  "summary": "one line: what is broken",
  "rootCause": "what is actually broken, or the literal string \"unknown\"",
  "evidence": {
    "files": ["src/lib/withRetry.ts:88"],
    "testsCovering": ["test/withRetry.test.ts"],
    "reproSteps": "how it was reproduced, or null"
  },
  "dependencies": ["none"],
  "blockers": []
}}
```

Points use fixed Fibonacci anchors, stated in the agent prompt so the number is
not a guess. The prompt's anchor table is generated from the same list the
validator enforces, so the two cannot drift apart:

| Points | Anchor |
| --- | --- |
| 1 | single-file constant or config change, existing tests already cover it |
| 2 | single-file logic fix, existing tests already cover it |
| 3 | multiple files within one module, tests exist |
| 5 | crosses module boundaries, or requires writing new tests |
| 8 | touches a schema, contract, migration, or public API |
| 13 | root cause unclear, or the fix spans repositories |
| 21 | needs an architectural or product decision; not agent work |

`steward-control` validates the envelope and fails closed:

1. `points` is exactly one of 1, 2, 3, 5, 8, 13, 21.
2. `confidence` cannot be `high` when `reproduced` is false. An agent that never
   reproduced the failure cannot be confident about it.
3. `rootCause` of `unknown` requires `points` of 13 or more. This stops a cheap
   sounding estimate from an agent that never found the bug.
4. `timeEstimateMinutes.low` is at most `.high`, and both are positive integers.
5. Every field shown above is required, and `confidence` and `dependencies`
   entries are closed value sets.

Unknown top-level keys are ignored rather than rejected. One unexpected field
used to fail the whole envelope and burn an entire agent run over something
nothing reads; the nine fields that are kept are still validated strictly, and
all five rules above fail closed.

A rejected estimate is never recorded as an estimate. The task stays paused at
`awaiting_approval` with `triage.error` explaining the rejection, that reason is
posted to the Buzz thread, and approval is refused with HTTP 409 because there
is no estimate a human could have judged. The operator steers Steward to redo the
triage or cancels the task. A triage run that returns `completed` instead of an
estimate is treated the same way, so a triage run can never end itself.

`GET /v1/tasks/<task-id>` exposes `mode` and `triage` (`estimate`, `error`,
`receivedAt`) alongside the existing fields. `mode` is not accepted over MCP;
`steward_submit_task` always submits in `fix` mode.

## Runtime

```bash
docker compose ps steward-control
docker compose logs -f steward-control
docker compose exec -T steward-control cat /data/tasks.json
```

`STEWARD_TASK_READ_GID` (set to `10000` in `docker-compose.yml`) is the group
that may read the durable task store. With it set, `/data/tasks.json` is
written mode `0640` and group-owned by that gid; unset, the store falls back to
`0600` and only the service user can read it.

Task state is stored atomically on `steward_control_data`. A restart never
replays ambiguous queued/running work; those tasks become `interrupted`, and
each one that has a Buzz thread gets one reply saying so during startup. This
box has needed a forced restart before, and a remediation that stops mid-flight
would otherwise leave no trace anyone reads. A Buzz outage during startup is
logged and does not stop the service from starting.

Automation callers can supply an `idempotencyKey`. Concurrent or repeated submissions
with the same key return the existing task instead of dispatching another orchestrator
run. When `notifyBuzz` is true, queued, progress, approval, and completion updates stay
in one private `steward-control` thread.

Task intake is persisted before the optional Buzz announcement is attempted.
If Buzz is unavailable or returns malformed output, the REST request still
returns the durable Steward task, execution continues, and
`buzzNotification.status=pending` retains the error and retry time. The control
service retries pending announcements every minute. Buzz CLI write responses
use the `event_id` field; the bridge accepts that field and stores the resulting
thread root before sending progress.

Operations automation uses `operations:<job-id>:<alert-fingerprint>` as its key. It
routes only actionable state changes; an unchanged failure may be reminded in
`operations` after 12 hours but is not resubmitted to the orchestrator.
Buzz delivery and Steward routing are acknowledged separately, so neither outage
can create a false acknowledgement for the other destination.

Buzz announcements are summaries, not evidence dumps. They include the task
ID, finding count/type, affected repositories, a validated exact GitHub link
when one exists, and the applicable `/steward approve` or `/steward deny`
commands. The task instruction and machine-supplied evidence remain only in the
durable task record. Operational alerts are limited to three sanitized findings
and a clear next action; raw `alert.content` and provider/model responses are
never posted to the channel.

For GitHub Actions, only a workflow/branch's newest run from the preceding seven
days participates in the Operations fingerprint. GitHub job annotations are
preserved with the finding. Pure billing, payment, spending-limit, suspension, or
usage-limit gates are announced in Buzz but are deliberately not sent to Hermes as
code-fixing work.

## Repository freshness

Steward does not run `git pull` inside a shared checkout. Immediately before the
first Hermes dispatch it:

1. resolves the structured `owner/repository` target against `projects.json`;
2. verifies that the registered checkout's `origin` is the expected repository;
3. runs an authenticated `git fetch --prune origin`;
4. resolves the remote default branch and exact current commit;
5. clones the verified GitHub origin into a task-specific directory under
   `/workspace/projects/task-worktrees`, checks out the exact commit on a unique
   `steward/<task>/<repository>` branch, and assigns only that bounded clone to
   the Hermes sandbox identity (`10000:10000`); and
6. records the repository, clone path, remote ref, and base SHA in the task
   before Hermes receives its prompt.

Dirty or stale shared checkouts are never reset, overwritten, or used as the
task workspace. Concurrent tasks receive different clones. Structured
repository metadata is authoritative; broad project-name matching is used only
when no exact repository was supplied. If no registered repository can be
selected, Hermes may investigate read-only evidence but the execution contract
prohibits repository edits.

Task clones are swept at startup and every hour. A clone is deleted a day
after its task became `completed`, `failed`, `cancelled`, `denied`, or
`interrupted` (the Hermes run behind an interrupted task may still be
writing); a directory with no task record goes only after 7 days. Clones of
unfinished tasks stay, however old. The sweep never deletes a clone with
uncommitted changes, a stash, or any commit missing from its remote-tracking
refs (a local tag does not count as pushed): it logs `Kept task clone` with
the reason and leaves the clone for a human. Because the clone's Git config
belongs to the sandbox, the checks run as `10000:10000` with a scrubbed
environment and `core.fsmonitor` off.

The Hermes Git configuration trusts only the task-clone subtree. A failed
fetch, remote mismatch, missing checkout, ownership problem, or SHA mismatch
marks the task failed before Hermes starts. Missing or malformed
`STEWARD_CONTROL_JSON` is also a visible failure rather than a false completion.

The credentialed controller's recorded remote ref and base SHA are the
authoritative task-start freshness attestation. Hermes verifies its local
`HEAD` against that SHA and does not request GitHub credentials or repeat the
network fetch. The controller alone performs the authenticated re-fetch before
approval.

If the primary Azure model fails, Hermes falls back through the private
`provider-gateway` using `claude-cli-chat`. This avoids depending on OpenRouter
credit for operational task completion while retaining the same execution and
approval contract.

Before an `awaiting_approval` task is resumed, Steward fetches the selected
remote again and compares its current default-branch SHA with the recorded base
SHA. If the remote advanced while Hermes was working or waiting, approval is
rejected with HTTP 409, the task remains paused, Hermes is not resumed, and an
`approval_blocked_stale` audit entry records the mismatch. The operator must
then start a fresh task or make an explicit rebase/update decision.

## Secrets

Supply distinct secrets through your own deployment secret manager or protected environment. Keep the Buzz private key, workflow token, control API token, approval API token, and optional read token separate. Never print their values or add them to documentation/source control.

## Testing

```bash
cd steward-control
node --test
docker build -t steward-control:latest .
docker run --rm steward-control:latest node --test
```

## Task list endpoint and the autonomy field

`GET /v1/tasks` lists tasks the caller's credential can see, returning
`{ "tasks": [ ... ] }` with the same bounded public view as
`GET /v1/tasks/<task-id>`. An optional `?status=<state>` query filters by task
status (for example `?status=running`). It is authenticated like every other
`/v1/` endpoint; an unauthenticated request returns HTTP 401.

`POST /v1/tasks` accepts an optional `autonomy` object,
`{ "action": "<string>", "service": "<string>" }`, that lets a machine-submitted
task request the **attested policy lane** — a third approval path alongside human
Buzz approval and human-gated agent submissions. At approval time
`steward-control` loads the hash-pinned autonomy policy and auto-approves **only**
when the requested `service`/`action` is allowlisted, no in-code hard-denylist
term appears, and the global daily cap is not exhausted; the audit trail then
names `policy:<version>@<sha12>` as the approving actor. Any mismatch, a stale
policy hash, an unproven request, or a `buzz`-sourced task falls closed to Tier-2
human approval. The lane is gated by `POLICY_LANE_MODE` (`off | observe |
dispatch`, default `observe`) and covers ops actions only in v1 — no code is
auto-merged.

The policy is operator-owned and hash-pinned. Review `config/autonomy-policy.json` and set its matching `AUTONOMY_POLICY_SHA256` before enabling this lane.

## Joined Work actions

The controller also accepts `POST /integrations/steward/v1/work-actions` and
returns durable receipts at `GET /integrations/steward/v1/work-actions/<action-id>`.
Each request names a canonical `ticket:owner/repo#number`, the current 64-character
`expectedProjectionVersion`, a stable action ID, reason, and—except for submit—the
linked Steward task ID. A stale version or a reused action ID with different
content returns HTTP 409 before any authority changes.

The MCP surface advertises `steward_list_tasks` for bounded safe discovery and
`steward_apply_work_action` for the same versioned contract. Shared Buzz personas
are intentionally allowlisted for discovery only; they do not receive the
structured mutation tool or approval/steer tools. Approval and steering keep the
existing approval credential and verified-Buzz constraints.

Receipts live in `/data/work-actions.json`. A receipt left at `requested` after a
crash is recovered only when current authority state proves that cancel, deny,
or approval took effect. An uncertain submit or steer is reported as
`action_in_doubt`; operators inspect the Work Projection and task audit rather
than retrying the same non-idempotent transition blindly.
