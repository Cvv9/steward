# Scheduled automation

External delivery is optional. To connect Buzz, use a Nostr-based Buzz relay you run yourself; supply your own channel, bot identity, workflow, and credentials. Incident-hub and Discord delivery also require your own independently configured services.


## Integration configuration

The core `automation-runner` service runs bounded scheduled work through the provider gateway. Configure your own repository allowlist and credentials before enabling dispatch. Buzz and incident-hub delivery are optional integrations; no external service is preconnected.

## What It Runs

On first boot, the runner creates `/workspace/projects/automation-jobs.json` with these built-in jobs:

| Job | Default Schedule | Purpose |
| --- | --- | --- |
| `morning-project-digest` | `30 9 * * 1-5` | Daily command-center digest across tracked projects |
| `nightly-issue-triage` | `0 20 * * *` | Stale/new GitHub issue triage and next actions |
| `pr-review-scout` | `0 */4 * * 1-5` | Pull request risk scan |
| `ci-failure-explainer` | `0 */6 * * *` | Failed CI/status check diagnosis (report only) |
| `ci-autofix` | `0 */6 * * *` | Diagnoses failed CI and creates/deduplicates a triage issue. Code changes and PRs go through Steward approval. |
| `error-triage` | `0 2,14 * * *` | Twice-daily observability sweep that creates/deduplicates team issues. Dormant until Sentry is wired. |
| `news-digest` | `0 */8 * * *` | Engagement-ranked dashboard feed plus one synthesized Trend Radar briefing in Buzz |
| `incident-dispatch` | `*/10 * * * *` | Polls Incident Hub's `incident:dispatchable` issues and submits one bounded Steward triage task per incident. Off by default. |
| `audit-intake` | `*/10 * * * *` | Ingests `findings.json` drop-offs into marked, project-labeled GitHub issues. Files only; never dispatches work. Observe by default. |
| `gatekeeper` | `*/30 * * * *` | Verifies `loop:triage` tickets are legit and closes stale/invalid/duplicate with an evidence comment. Closing is its only write. Observe by default. |
| `jev-triage` | `0 */4 * * *` | Observe-only. Asks TypeSafe Jev typed questions (actionable? category? blast radius? injection? resolved?) about open `loop:triage` / `incident:dispatchable` issues and digests the answers. Never writes to GitHub. Off by default. |
| `work-loop` | `*/10 * * * *` | Drives `loop:ready` tickets through implementation, independent QA verification, and verified/blocked transitions. Off by default. |
| `risk-classifier` | `*/10 * * * *` | Moves Gatekeeper-confirmed tickets to `loop:ready` as Tier 2; code work stays human-gated. Observe by default. |
| `documentation-drift` | `*/30 * * * *` | Reads fresh high-confidence Project Intelligence drift and, in dispatch mode, submits at most one documentation-only Steward task for Buzz approval. Observe-only by default. |
| `ops-health-check` | `*/15 * * * *` | CloudWatch-style health probes for the Hermes stack |
| `knowledge-sync` | `15 */6 * * *` | Scans cloned repos for new/changed files and folds them into the knowledge base |
| `knowledge-compact` | `0 3 * * 0` | Consolidates oversized knowledge files (Sunday 3am) |

Schedules use standard five-field cron syntax and `AUTOMATION_TIMEZONE`, which defaults to `UTC`.

## Documentation drift remediation

### Controller publication and reporting contract

Reporting is separate from publication authority. Configure the control credential for task submission only; publication still requires the current scoped approval.

## Auto-fix: CI/CD failures and observability errors

Two jobs start the loop from failure → verified work item. **The scheduled
runner never pushes or opens a PR.** It may create/deduplicate a GitHub issue,
then the actionable Operations fingerprint is routed to Steward. Steward prepares
changes in a latest-SHA isolated task clone and pauses for explicit approval
before pushing or opening a PR.

**`ci-autofix`** (every 6h) scans failed GitHub Actions runs across the target
repos. It dedupes by `(repo, workflow, branch, head SHA)`, skips its own
`autofix/` branches, and ignores failures older than
`AUTOMATION_AUTOFIX_MAX_AGE_DAYS` (default 7 — so a
first run doesn't churn on months-old history). For each new failure it runs a
two-phase model pass (identify the files to read → produce a minimal fix), then
triages by size:

The scan evaluates the actual latest run for each workflow/branch. A newer
success, queued run, or in-progress rerun supersedes an older failure, so
resolved historical runs cannot create stale tickets. The scan also excludes
run history for workflows that are currently deleted or
disabled. GitHub retains that history after retirement, but it is not a current
CI/CD signal. If the diagnosis model
provider is temporarily unavailable or returns an invalid response, the runner
makes one constrained JSON-repair attempt. If structured output is still
invalid, the run is deferred for the next schedule instead of filing an
engineering issue or routing a false repository incident.

- **all actionable diagnoses** → create or reuse a `needs-triage` issue.
- **code changes** → handled by the separately tracked Steward task; opening a
  PR remains an approval-gated action.

**`error-triage`** (twice daily, 2am & 2pm) does the same fix fork sourced from
an observability platform. It ships with a **Sentry** adapter and stays dormant
until you set `SENTRY_AUTH_TOKEN` and `AUTOMATION_OBSERVABILITY_JSON`. Configure the adapter for your own Sentry projects and repository mappings.

### Auto-fix config

```env
AUTOMATION_AUTOFIX_MODE=off           # default; issue requires write permissions
STEWARD_MODEL=openai-compatible/your-model  # shared API model used for diagnosis
AUTOMATION_AUTOFIX_BUDGET_USD=1.0
AUTOMATION_AUTOFIX_MAX_PER_RUN=3      # cap on failures handled per run
AUTOMATION_AUTOFIX_MAX_FILES=15       # cap on files a single patch may touch
AUTOMATION_AUTOFIX_MAX_AGE_DAYS=7     # ignore failures older than this (0 = no limit)
AUTOMATION_AUTOFIX_MIN_CONFIDENCE=0.55
AUTOMATION_AUTOFIX_REPOS=             # comma-list of owner/repo; empty = all tracked repos
# Observability (error-triage):
SENTRY_AUTH_TOKEN=
AUTOMATION_OBSERVABILITY_JSON=[{"platform":"sentry","org":"YOUR_ORG","project":"your-project","githubRepo":"your-org/your-repo","minEvents":10}]
```

Set `AUTOMATION_AUTOFIX_MODE=off` to run the full diagnosis and log what it would
do without any writes; `issue` files issues only. A legacy `pr` value is
deliberately treated as `issue`, so scheduled automation cannot bypass the
Steward approval gate. Point `AUTOMATION_AUTOFIX_REPOS`
at specific repos (including ones outside the tracked-project registry, e.g.
your-org/your-repo) to scope the sweep.

## Optional: connect your own incident hub

Incident Hub is an optional external observability integration you configure yourself. It opens one GitHub issue per
incident and, once its own policy passes, stamps that issue with the label
`incident:dispatchable`. The `incident-dispatch` job polls for those issues and
submits one bounded Steward task per incident.

**The job submits and cancels. It never approves and never steers.** The
`STEWARD_CONTROL_API_TOKEN` it carries is rejected for both (403), a
machine-submitted task requires verified Buzz approval when configured, or the
separate operator credential when Buzz is unconfigured (see [local approvals](OPERATIONS.md#local-approvals)),
and the client the job is given exposes no approve or steer call to begin with.
When configured, each incident is mirrored to Buzz as an actionable thread; otherwise inspect pending tasks in the UI/API. Human approval is still required.

The thread root is deliberately concise. It shows the incident type, number of
sanitized findings, affected repositories, the task ID, and one validated
primary GitHub URL when available. The issue body and original machine evidence
are retained in the automation run and task record; they are not copied into
Buzz. This keeps the approval surface readable without weakening the audit
trail.

How one poll works:

1. For each repository in the allowlist, list recent issues carrying the label
   to discover new incidents. Re-read every previously linked unfinished task
   by its exact GitHub issue number even if it fell off the recent page.
2. Read the incident id from the hidden `<!-- incident-hub-incident:<id> -->`
   marker in the issue body. A missing, empty, spaced, or ambiguous marker
   means the issue is skipped and logged. The id is never inferred.
3. Cancellation requires both a closed exact GitHub issue with the same
   incident marker and a fresh Incident Hub API response for that incident ID with
   `status=resolved` and `resolvedAt`. For a task shared by several incidents,
   every linked incident must satisfy both checks. An unavailable, unknown,
   active, regressed, or mismatched response leaves the task running. Gatekeeper
   uses the same Incident Hub proof before it closes a stale incident issue.
4. Open incidents that have not been dispatched yet are submitted with
   `idempotencyKey: incident:<incidentId>`, so a repeat poll returns the
   existing task instead of starting a second one.
5. Each dispatched incident gets exactly **one** comment on its own GitHub
   issue, naming the Steward task id and the Buzz thread it reports into. The
   task id otherwise lives only in a JSON file on one VM, so rebuilding that box
   would sever the link between an incident and the work done for it. It is one
   comment at submit time, with no progress chatter afterwards, and `observe`
   mode never comments. A failed comment is recorded as an error and does not
   undo the dispatch.

Every submission carries `mode: 'triage'`, single incidents and coalesced
storms alike. An incident is therefore assessed before it is worked on: Hermes
investigates read-only and posts a points estimate, a confidence level, a time
range, dependencies, and blockers to the Buzz thread, and the task waits there.
Approving the estimate is what starts the fix; the existing pre-push approval
still gates the diff afterwards. Nothing about that decision is automated, at
any estimate size. `docs/BUZZ_CONTROL.md` describes both gates and the envelope
the estimate must satisfy.

Repositories are always passed explicitly on the payload, derived from the
issue's own repository and checked against the allowlist. `repo-preflight.mjs`
in steward-control falls back to matching repository names inside the
instruction text only when both `repositories` and `alert.repositories` are
empty; this job never leaves them empty, so that fallback is never reached.

### Bounding

This job runs on the same VM as ~11 containers and three self-hosted CI
runners, on 2 vCPU and 8GB. Every path is capped:

```env
AUTOMATION_INCIDENT_HUB_MODE=off              # off | observe | dispatch
AUTOMATION_INCIDENT_HUB_REPOS=                # required owner/repo allowlist
AUTOMATION_INCIDENT_HUB_MAX_PER_RUN=2         # new incidents submitted per poll
AUTOMATION_INCIDENT_HUB_MAX_IN_FLIGHT=2       # skip the run at this many active+queued Steward tasks
AUTOMATION_INCIDENT_HUB_STORM_THRESHOLD=3     # above this, coalesce into ONE task
AUTOMATION_INCIDENT_HUB_STORM_MAX_REPOS=3     # worktrees prepared for a coalesced task
AUTOMATION_INCIDENT_HUB_MAX_ISSUES_PER_REPO=30
AUTOMATION_INCIDENT_HUB_MIN_FREE_DISK_PERCENT=15  # skip the run below this much free local disk
AUTOMATION_INCIDENT_HUB_DISK_PATH=/               # filesystem the floor is measured on
```

- **Mode** defaults to `off`, which returns before touching GitHub or Steward.
  `observe` does the full read and logs what it would submit and cancel,
  without writing anything. `dispatch` acts. Any unrecognized value is treated
  as `off` and logged. It never degrades to `dispatch`.
- **Allowlist** is positive and required. An empty `AUTOMATION_INCIDENT_HUB_REPOS`
  dispatches nothing, and an entry that does not parse as `owner/repo` is
  skipped rather than guessed at.
- **Storm coalescing**: ten services failing at once is one incident, not ten.
  When a single poll finds more eligible incidents than
  `AUTOMATION_INCIDENT_HUB_STORM_THRESHOLD`, the job submits one task that names
  every affected service and asks for a shared dependency to be investigated
  first: host disk or memory, network, a shared database, a common deploy, an
  expired credential. The full list is logged and travels in the instruction;
  only the first `AUTOMATION_INCIDENT_HUB_STORM_MAX_REPOS` repositories are
  prepared as worktrees, because each one requires a fresh clone and bounded disk space.
- **Local disk floor**: this poller runs on the Hermes host, and a dispatch puts
  a fresh clone plus an agent run on that same box. Before submitting anything
  it reads the free space of `AUTOMATION_INCIDENT_HUB_DISK_PATH` locally with
  `fs.statfs` and yields the whole run below
  `AUTOMATION_INCIDENT_HUB_MIN_FREE_DISK_PERCENT` (`bavail / blocks`, default 15%).
  An unreadable reading skips the run too. The dispatch policy already excludes
  incidents about `steward-work-manager` itself, so without this floor an
  incident on any *other* project would still land work on a box that is out of
  disk.
- **In-flight ceiling**: before submitting anything the job reads
  `GET /integrations/steward/health` (`{status, active, queued}`) and yields the
  whole run if `active + queued` has reached the ceiling. An unreachable or
  unreadable health response also skips the run. It fails closed, never open.
  The default of 2 matches `STEWARD_CONTROL_MAX_CONCURRENT`.

Dispatch bookkeeping lives in
`/workspace/projects/knowledge/incident-hub-dispatch-state.json` and maps each
incident id to its task. It exists to keep a long-running incident from
spending the per-run cap on every poll; steward-control's idempotency index is
the real guarantee if that file is ever lost. Entries are dropped after 30
days.

The fixed idempotency key has one consequence. An incident whose issue is
closed and later reopened cannot get a second task, because the key returns
the cancelled one. A reopened incident needs a new Incident Hub incident id.

## Ticket-loop jobs

Four jobs make up the ticket-loop pipeline (audit findings, incidents, and
manually filed issues become one lifecycle). Each has an independent `off | observe |
dispatch` mode and ships in its lowest-risk mode. Configure each mode explicitly for your own lifecycle.

### `audit-intake`

Turns audit `findings.json` drop-offs into marked, project-labeled GitHub issues with the
same discipline Incident Hub incidents get. It is **add-only** — it files or updates issues and
**never dispatches work** and never applies a `loop:` label beyond `loop:triage`.

```env
AUDIT_INTAKE_MODE=observe      # off | observe | dispatch
AUDIT_INTAKE_INBOX=/workspace/projects/findings-inbox
AUDIT_INTAKE_ARCHIVE=/workspace/projects/findings-archive
AUDIT_INTAKE_STATE=/workspace/projects/audit-intake-state.json
```

Idempotent by finding fingerprint: a re-run comments on the existing open issue instead of
duplicating. Processed files move to `findings-archive/`; a GitHub failure leaves the file
in the inbox for retry (outbox pattern).

### `gatekeeper`

Verifies `loop:triage` tickets are still real, non-duplicate, and relevant. Its invariant
is **close-only**: its single write capability is closing a stale/invalid/duplicate ticket
with a structured evidence comment (reversible by reopening); it fails closed to a
`needs-human` flag whenever uncertain.

```env
GATEKEEPER_MODE=observe        # off | observe | dispatch
GATEKEEPER_DIGEST_PATH=/workspace/projects/gatekeeper-digest.jsonl
INCIDENT_HUB_API_URL=https://steward.example.com
INCIDENT_HUB_API_TOKEN=<read token>
LEDGER_URL=http://ledger:8794
LEDGER_READ_TOKEN=<read token>
```

Incident closure requires current state from Incident Hub; age alone is never evidence of
recovery. Observe mode logs/digests its verdict and performs no GitHub write. Every auto-close is appended to the
shared digest (a daily digest to Buzz; Telegram only when `TELEGRAM_DIGEST_ENABLED=true`) so silent
misfires cannot accumulate.

### `risk-classifier`

Moves Gatekeeper-confirmed tickets from `loop:triage` to `loop:ready`. Code work is T2
in v1 and therefore remains human-gated; the Tier-1 lane is limited to attested ops actions.

```env
RISK_CLASSIFIER_MODE=observe   # off | observe | dispatch
```

### `jev-triage`

Observe-only judge. For every open `loop:triage` or `incident:dispatchable` issue it sends
the title, labels, and a bounded, marker-stripped body to TypeSafe's Jev model
(`jev-1.13.0`, pinned) and appends the typed answers to its own digest. Jev returns
probabilities, not text, so nothing in the response can be executed. The job has no
dispatch mode: its purpose is to gather verdicts next to the Gatekeeper's so thresholds
can be judged on real tickets before any decision is wired to them.

```env
JEV_TRIAGE_MODE=off            # off | observe
JEV_TRIAGE_MAX_ISSUES=30       # per run, oldest first
JEV_TRIAGE_DIGEST_PATH=/workspace/projects/jev-triage-digest.jsonl
TYPESAFE_API_KEY=<key from https://console.typesafe.ai/keys>
```

The questions and the provisional bands (`agent` / `review` / `human`) live in one place,
`automation-runner/jev-triage.mjs` (`QUESTIONS`, `THRESHOLDS`). Each digest line carries the
raw `answers`, `usage`, `latencyMs`, the `wouldBe` band, and any `flags`
(`possible_injection`, `claims_resolved`, `high_blast_radius`). Without a key the job logs
one skip line and does nothing.

### `work-loop`

Drives `loop:ready` tickets through implementation and independent QA. Its invariant is
**label-swap-only** plus bounded Steward submissions: it claims one task per ticket, spawns
a *separate* QA task with fresh context, and swaps exactly one `loop:*` label per
transition. It never merges and never approves — Tier-2 changes still require Buzz, Tier-1
ops go through the attested policy lane.

```env
WORK_LOOP_MODE=off             # off | observe | dispatch
WORK_LOOP_MAX_ATTEMPTS=3       # QA-fail retries before loop:blocked + escalation
WORK_LOOP_MAX_CONCURRENT=2
WORK_LOOP_STALL_TIMEOUT_MS=3600000
WORK_LOOP_QA_GITHUB_LOGINS=your-qa-bot
WORK_LOOP_STATE_PATH=/workspace/projects/work-loop-state.json
```

QA verdicts fail closed unless the separate QA task is complete and a fresh proof marker
is posted on the PR by a login in `WORK_LOOP_QA_GITHUB_LOGINS`.

The work loop and the Gatekeeper share one digest file (`gatekeeper-digest.jsonl`). The
work loop appends `event: verified` and `event: blocked` entries for review before changing autonomy policy.

## News Digest

The `news-digest` job runs the MIT-licensed [last30days](https://github.com/mvanhorn/last30days-skill)
research engine (vendored into the runner image at a pinned commit, with a
uv-provisioned Python 3.12) once per topic and writes an engagement-ranked feed
to `/workspace/projects/news.json`. The project-manager dashboard serves it at
`GET /api/news` and renders it in the News Feed panel. No model call and no API
keys are involved — the engine's free sources (Reddit, Hacker News, GitHub,
arXiv, Techmeme, Polymarket, Digg) are used as-is; optional sources (X, YouTube,
Bluesky, …) unlock if you pass their keys into the runner's environment.

The dashboard retains the full per-topic feed. Buzz deliberately does not. Once
the scrape completes, Trend Radar selects a bounded, deduplicated evidence set
and makes one model call to synthesize the genuinely important developments.
The Buzz briefing is a decision brief: a two-sentence executive pulse, one to
three actions for the next 14 days, and one or two signals to monitor. A tool
is included only as an action when it has a concrete workflow fit. The model
returns a bounded `tech-radar-v1` payload; the runner validates its fields and
source links, formats Buzz markdown, and sends it through steward-control’s signed
bot route to `tech-radar` when explicitly enabled. Chat delivery defaults off. This
prevents raw article dumps from crossing the integration boundary. The finished
brief has no per-topic sections, no exhaustive source list, at most six links,
and stays under 500 words. Uninteresting subscribed topics are omitted. An
unchanged evidence fingerprint is not posted twice. If the model or Buzz
delivery fails, the dashboard feed remains available and the runner posts no
raw-article fallback.

**Topics are managed from the forge News page** ("Manage topics") and stored in
`/workspace/projects/news-topics.json` via project-manager's
`GET/PUT /api/news/topics` (max 10 topics, 100 chars each). The runner watches
that file's mtime every scheduler tick and starts a fresh scrape within a
minute of a save — no restart, no waiting for the next scheduled slot.
`AUTOMATION_NEWS_TOPICS` seeds the file on first boot. Use a topic list relevant to your own projects; the following is only an example.

```env
AUTOMATION_NEWS_TOPICS=open source software, developer tools, AI engineering
AUTOMATION_NEWS_TIMEOUT_MS=300000               # per-topic engine timeout
AUTOMATION_NEWS_MAX_ITEMS=12                    # items kept per topic
AUTOMATION_TREND_RADAR_BUZZ_ENABLED=true
# Default signed bot delivery; never falls back to Operations.
AUTOMATION_BUZZ_DELIVERY=bot
BUZZ_STEWARD_TECH_RADAR_CHANNEL_ID=
# Legacy compat URL, used only with AUTOMATION_BUZZ_DELIVERY=webhook.
AUTOMATION_TREND_RADAR_BUZZ_WEBHOOK_URL=
STEWARD_MODEL=openai-compatible/your-model
AUTOMATION_TREND_RADAR_MAX_CANDIDATES=24
AUTOMATION_TREND_RADAR_MAX_OUTPUT_CHARS=5000
AUTOMATION_TREND_RADAR_BUDGET_USD=1.0
```

If a topic's fetch fails, the previous good results for that topic are kept in
`news.json` (marked stale) so the dashboard never loses its feed to a flaky
upstream source. These sources are scraped/unofficial — occasional per-topic
failures are expected and visible in the run history.

Choose topics that track deployable tools relevant to your projects, observability, or security. Trend Radar should recommend adoption only when the
evidence includes an official product page or repository and a concrete fit,
integration path, and validation step.

## Required Setup

Set Claude Code subscription auth:

```env
CLAUDE_CODE_OAUTH_TOKEN=...
ANTHROPIC_API_KEY=
```

Keep `ANTHROPIC_API_KEY` blank when you want Claude Code subscription billing instead of Anthropic API billing.

Generate a token with your locally installed Claude CLI (`claude setup-token`), then supply it through your secret manager.

For GitHub project context:

```env
GITHUB_TOKEN=...
```

For Buzz reports, opt into signed Steward bot delivery. Delivery defaults off. Operations alerts
and Trend Radar briefings use steward-control's existing `/v1/triage-posts` route
with the control-api credential (`STEWARD_CONTROL_API_TOKEN`), not an external application
compat bridge. Configure these optional channel IDs in steward-control:

```env
AUTOMATION_BUZZ_DELIVERY=bot
BUZZ_STEWARD_OPERATIONS_CHANNEL_ID=
BUZZ_STEWARD_TECH_RADAR_CHANNEL_ID=
```

Set each ID to its Buzz channel UUID and make the Steward bot a member of each
channel. In the Buzz app: **channel → Members → add the Steward bot**. Alternatively,
as a channel admin, run this for each channel:

```sh
buzz channels add-member --channel <channel-id> --pubkey <bot-pubkey> --role bot
```

The bot uses the existing `BUZZ_RELAY_URL` and `BUZZ_STEWARD_BOT_PRIVATE_KEY`.
`AUTOMATION_TRIAGE_BUZZ_ENABLED=true` must remain enabled. Missing channel
configuration skips delivery; Trend Radar fails closed rather than falling back
to Operations. Accepted and duplicate signed posts count as delivered.

For legacy webhook delivery only, explicitly opt in:

```env
AUTOMATION_BUZZ_DELIVERY=webhook
AUTOMATION_BUZZ_WEBHOOK_URL=https://steward.example.com/integrations/compat/<source-token>
AUTOMATION_TREND_RADAR_BUZZ_WEBHOOK_URL=https://steward.example.com/integrations/compat/<trend-radar-source-token>
```

These compat URLs are used **only** with `AUTOMATION_BUZZ_DELIVERY=webhook`.
Source tokens are per-application secrets issued by the operator of your relay;
store them in Azure Key Vault and never commit or log the full URLs. The dedicated
Trend Radar source targets `#tech-radar` and is not interchangeable with the
Operations webhook. A missing Trend Radar route never falls back to Operations.
Discord delivery is unchanged by the Buzz delivery mode.

Operations delivery is state-based. Healthy checks and unchanged failures are not
posted repeatedly. A newly actionable state is posted once, a changed state is posted
again, and an unchanged actionable state receives at most one reminder every 12 hours:

```env
AUTOMATION_OPERATIONS_REPEAT_MS=43200000
```

Each new actionable fingerprint is also submitted once to `steward-control` with an
idempotency key. The orchestrator may diagnose, edit scoped code, and run tests, but
must request approval before a push, pull request, deployment, production/cloud change,
credential rotation, spend, or destructive action. A 12-hour reminder does not create
a duplicate Steward task. Full run output remains in `automation-runs`.

The CI failure reducer treats only the newest run for each workflow/branch within
the last seven days as an active Operations incident. Older failures remain in
GitHub and the run archive but do not keep Operations red indefinitely. For recent
failures, the runner also reads GitHub check-run annotations. A billing, payment,
spending-limit, account-suspension, or usage-limit annotation is posted to Buzz for
the founder but is not dispatched to a code-fixing agent.

Buzz posting and Steward routing have independent acknowledgements. State records
advance `lastPostedAt` only after Buzz accepts the post, and advance
`lastRoutedFingerprint` only after Steward returns a real task ID. A failure on
one side cannot suppress the other; the unchanged fingerprint remains retryable.

Operational messages use the same presentation boundary. They include a
human-readable headline, no more than three sanitized findings, affected
repositories, a next action, and a validated exact GitHub URL when present.
`alert.content`, raw provider errors, model/token accounting, and untrusted
evidence blocks remain in `automation-runs` and are never rendered as the
channel message. Recovery notifications are one short state-change summary.

Discord delivery is optional and disabled unless explicitly configured. The legacy `postToDiscord` job flag remains
only as a backward-compatible name for external chat delivery.

## Action Modes

```env
AUTOMATION_ACTION_MODE=observe
```

Supported modes:

- `observe`: report only. This is the default.
- `assist`: report and create GitHub incident issues when `AUTOMATION_INCIDENT_REPO` is configured.
- `repair`: assist mode plus service restarts for failed health probes, but only when Docker repair is explicitly enabled.

To let assist mode open incident issues:

```env
AUTOMATION_ACTION_MODE=assist
AUTOMATION_INCIDENT_REPO=owner/repo
```

To allow repair mode, edit `docker-compose.yml`, uncomment the Docker socket mount under `automation-runner`, then set:

```env
AUTOMATION_ACTION_MODE=repair
AUTOMATION_DOCKER_REPAIR_ENABLED=true
```

The Docker socket is powerful. Leave it disabled unless you want the runner to restart unhealthy Compose services.

## Health Probes

Default probes:

- `provider-gateway`: `http://provider-gateway:8787/health`
- `hermes-agent`: `http://hermes-agent:8642/health`
- `project-manager`: `http://project-manager:8790/`

Override them with:

```env
AUTOMATION_HEALTH_ENDPOINTS_JSON=[{"name":"provider-gateway","url":"http://provider-gateway:8787/health","restartService":"provider-gateway"}]
```

`restartService` should match the Docker Compose service name and is used only in repair mode.

## Run History

Every run writes a JSON record to:

```text
/workspace/projects/automation-runs
```

On the VM:

```bash
cd /opt/steward
docker compose logs -f automation-runner
docker compose exec project-bots sh -lc 'ls -lt /workspace/projects/automation-runs | head'
```

## Knowledge Base

> This section describes the legacy operational-summary memory used by scheduled jobs. It is not the authoritative code/document intelligence index and must not be used to attest repository freshness. The exact-SHA system, agent MCP, and Steward task integration are documented in [PROJECT_INTELLIGENCE.md](PROJECT_INTELLIGENCE.md).

The runner maintains a self-building knowledge base so scheduled jobs build on prior
findings instead of starting cold each run. It lives under:

```env
AUTOMATION_KNOWLEDGE_PATH=/workspace/projects/knowledge
```

Layout:

| File | Purpose |
| --- | --- |
| `KNOWLEDGE.md` | Global index summarizing the workspace across all tracked projects |
| `projects/<project-id>.md` | Per-project knowledge notes (keyed by the registry `id`) |
| `runs-index.jsonl` | One line per job run: `{ts, job, kind, ok, summary}` (model-free summary) |
| `manifest.json` | File fingerprints (`size`, `mtimeMs`) used to detect new/changed/deleted repo files |
| `scheduler-state.json` | Persisted dedup state so the scheduler survives restarts without re-running a job already dispatched for the current minute |

Every job's context now includes a `knowledge` field (`{ global, projects, recentRuns }`)
built from `KNOWLEDGE.md`, the relevant `projects/<slug>.md` files, and the last 5
`runs-index.jsonl` entries of the same job kind. The prompt tells the model to build on
this accumulated knowledge — referencing prior findings and noting what changed — rather
than treating each run as independent.

### `knowledge-sync`

Walks each tracked repo's cloned working copy (same organization-aware path project-bots
uses to clone: `PROJECT_ROOT[/org]/project/label`). It skips `.git`, `node_modules`,
`dist`, `build`, `.next`, `vendor`, dotfile directories, files over 200KB, and anything
that isn't a recognized text-ish extension (or `Dockerfile`/`Makefile`/`README`).

It diffs the scan against `manifest.json`. If nothing changed, it records a "no changes"
run and skips the model call and Discord post entirely. If something changed, it sends
each affected project's new/changed file contents (capped at 6KB per file, batched at
~50KB / 20 files per model call — extra files are deferred to the next sync and called
out in the summary, never silently dropped) to the model along with the project's
current knowledge file, and asks for the full updated Markdown back. It then does one
more model call to fold per-project change summaries into the global `KNOWLEDGE.md`. If
a model reply is empty or under 50 characters, the existing knowledge file is kept
unchanged and a warning is logged.

### `knowledge-compact`

Runs weekly (Sunday 3am by default). Any knowledge file over 32KB gets one model call to
consolidate it — merging duplicates, dropping resolved items, keeping decisions and
constraints, targeting under half the current length. Skips the model entirely if
nothing exceeds the threshold. Same empty-reply guard as `knowledge-sync`.

### Model call timeout and per-job budget

```env
AUTOMATION_MODEL_TIMEOUT_MS=600000
```

`callModel` aborts and throws a clear error if the provider gateway doesn't respond in
time. Jobs may also set `maxBudgetUsd` in their JSON config (see below); `knowledge-sync`
and `knowledge-compact` default it to `1.00`. This is passed through to the provider
gateway as `max_budget_usd` and, for the `claude-cli` model, overrides
`CLAUDE_CLI_MAX_BUDGET_USD` for that one request (must be a number between 0 and 5,
otherwise it's ignored).

## Customizing Jobs

Edit `/workspace/projects/automation-jobs.json` on the VM. The runner merges entries by `id`, so you can override built-in schedules or disable jobs:

```json
[
  {
    "id": "ci-failure-explainer",
    "enabled": true,
    "schedule": "*/15 * * * *"
  },
  {
    "id": "nightly-issue-triage",
    "enabled": false
  },
  {
    "id": "knowledge-sync",
    "maxBudgetUsd": 2.0
  }
]
```

Any job can set `maxBudgetUsd` (a number, dollars) to cap what a single model call for
that job is allowed to spend; it's passed through to `callModel` and on to the provider
gateway.

## Joined Work Projection boundary

Automation continues to create canonical GitHub lifecycle evidence and route
actionable work through Steward. Ledger now joins that evidence with Steward task
state, PR/QA evidence, verified Buzz thread roots, and Forge mappings. It is a
rebuildable read model—not another task authority—and does not change
`WORK_LOOP_MODE`, `POLICY_LANE_MODE`, or automation action defaults.

Use `work_list`, `work_get`, or `/api/work/items` when a job or operator needs
current joined state. Do not infer completion from a Forge card alone. If Ledger
reports stale/unavailable GitHub or Steward sources, mutation paths fail closed
and the discrepancy remains visible as drift.

## Needs you / Handled for you (phase 1)

Steward makes its existing output visible in two private Buzz streams:

- **Needs you**: Jev's latest human verdicts (high-blast-radius items first), plus
  tasks awaiting your approval, evidence links, and exact approval command hints.
- **Handled for you**: Gatekeeper verdict counts and evidence links, Jev's
  agent-actionable observations, and the latest CI explanation. Everything is
  labelled **observe-only, no action taken**; no agent was started.

The `triage-digest` job runs at **09:30 IST weekdays**, on the same schedule as
`morning-project-digest`, covering the last 24 hours. After each non-skipped Jev
run, a new human verdict with `high_blast_radius` also sends an immediate
**Needs you now** alert, once per issue. Delivery keys persist across restarts;
alerts skipped because channels are not configured are retried on later runs.

This is observe-only: these delivery jobs only read existing digests, run files,
and approval tasks. They never write to GitHub, never invoke Octokit, and do not
change Jev or Gatekeeper behavior. Agents act only after phase 2 approval.

Configuration:

- `BUZZ_STEWARD_NEEDS_YOU_CHANNEL_ID` and `BUZZ_STEWARD_HANDLED_CHANNEL_ID`: optional
  destination channel UUIDs on steward-control (empty means delivery is skipped).
- `BUZZ_RELAY_URL` and `BUZZ_STEWARD_BOT_PRIVATE_KEY`: existing Steward bot identity.
- `AUTOMATION_TRIAGE_BUZZ_ENABLED=true`: automation-runner delivery switch.
- `STEWARD_CONTROL_URL` and `STEWARD_CONTROL_API_TOKEN`: existing control API
  connection; read-only and approval credentials cannot post to these streams.
- `TRIAGE_ALERT_STATE_PATH`: optional runner alert-state override, defaulting to
  `triage-alert-state.json` under `AUTOMATION_DATA_ROOT`. Control delivery state
  is `triage-deliveries.json` under `STEWARD_CONTROL_DATA_DIR`.

**OPERATOR STEPS**

1. Create the two channels:

   ```sh
   buzz channels create --name needs-you --type stream --visibility private --catalog-section "Command Center" --description "Steward: items that need a human decision"
   buzz channels create --name handled-for-you --type stream --visibility private --catalog-section "Command Center" --description "Steward: observe-only results, no action taken"
   ```

   Or create them in the Buzz app: **New channel -> Stream -> Private**.
2. Add the Steward bot to **each** channel:

   ```sh
   buzz channels add-member --channel <channel-uuid> --pubkey <steward-bot-pubkey-hex> --role bot
   ```

   The bot pubkey is the public key of `BUZZ_STEWARD_BOT_PRIVATE_KEY`: the same
   identity already in the Steward control channel.
3. Set `BUZZ_STEWARD_NEEDS_YOU_CHANNEL_ID` / `BUZZ_STEWARD_HANDLED_CHANNEL_ID` in
   Key Vault / `.env`, then redeploy.

The Buzz mobile app delivers these channel notifications to your phone.
