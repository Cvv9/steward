# Project Intelligence

Project Intelligence is the provenance-backed knowledge layer for the project portfolio. It is not a replacement for GitHub, BookStack, Incident Hub, or cloud control planes. It indexes each source, records exactly when and where a fact was observed, and exposes one REST/MCP contract to Steward's Work Manager and other authorized agents.

## Where it runs

The service runs alongside Steward in Docker Compose. Its `project_intelligence_data` volume is mounted at `/data`. Colocation lets the indexer compare a task's exact base commit and uncommitted overlay without copying worktrees to another host.

AWS Lightsail and GCP remain source systems. Small read-only collectors publish sanitized snapshots to the canonical API. Moving the canonical service to Lightsail would add latency and a new trust boundary for Steward worktrees without eliminating the need for cross-cloud collectors.

```mermaid
flowchart LR
  GH["GitHub push webhook"] --> KB["Project Intelligence on Steward VM"]
  BS["BookStack connector"] --> KB
  WD["Incident Hub connector"] --> KB
  AWS["AWS inventory + runtime collectors"] --> KB
  AZ["Azure inventory + runtime collector"] --> KB
  GCP["GCP inventory + runtime collector"] --> KB
  DC["Source-controlled deployment catalog"] --> KB
  KB --> MCP["Authenticated REST and MCP"]
  MCP --> SWM["Steward's Work Manager"]
  MCP --> AG["authorized agents and tools"]
```

## Freshness model

Git knowledge is commit-addressed. A GitHub push queues the changed repository, reconciliation fetches the remote, and a generation is published for the exact commit SHA. A Steward task calls `ensure-fresh` for its base SHA before execution, receives bounded relevant context, and stores a context hash. Approval rechecks that same code generation and scans the task worktree for deterministic documentation drift.

Non-Git sources are independently versioned snapshots. Every snapshot has a source ID, producer, capture and expiry timestamps, checksum, source reference, and fact/document counts. The server rejects secret-shaped fields, future-dated captures, overlong expiry claims, and incomplete inventories for readiness purposes.

| Source | Producer | Target cadence | TTL |
|---|---|---:|---:|
| `bookstack` | BookStack API | 3 hours by default | 6 hours |
| `github-operations` | GitHub REST API | 1 hour | 1 hour |
| `incident-hub` | Incident Hub control API | 1 minute | 5 minutes |
| `deployment-catalog` | container-bundled manifest | 6 hours | 24 hours |
| `runtime-*` | host-local Docker collector | 10 minutes | 15 minutes |
| `aws-cloud`, `azure-cloud` | read-only cloud collectors | 10 minutes | 1 hour |
| `gcp-cloud` | read-only GCP service account | 30 minutes | 1 hour |

Normal source advancement does not block approval: the approval audit records `advanced: true` and requires the replacement snapshot to be fresh. Code remains strict because a task must execute and approve against its exact base SHA.

The Azure collector stores paginated, sanitized inventory in private temporary
files and uploads the completed payload from a file. Inventory size therefore
does not depend on the OS shell argument limit. A failed page prevents publication;
the previous snapshot expires normally rather than presenting partial data as fresh.
The regression suite exercises a 3,000-resource inventory and pagination failure.

Optional library, map, and BookStack publishers should run with read-only source access and dedicated ingest credentials. Optional sources do not block readiness by default. Add source IDs to `PROJECT_INTELLIGENCE_REQUIRED_SOURCES` only after configuring their publishers; listed sources require independently fresh snapshots even when process health is good. See [integration setup](INTEGRATIONS.md).

### Scoped retrieval and RAG

Explicit project filters in `project-intelligence/retrieval.mjs` resolve a
registered project ID before matching display names, using the same case and
separator normalization as other project selection. Registered IDs disambiguate projects that share a display name. If no ID matches, a display name must identify exactly one
project; unknown filters, duplicate normalized IDs, and ambiguous display names
remain ambiguous. Exact-commit isolation evaluation uses this same resolver.
Authorization checks visibility of the resolved project ID, so access to a
different project's colliding display name cannot authorize canonical retrieval.
Metadata-free source documents and facts must mention an alias owned by only
one registered project; shared aliases do not establish ownership. Explicit
source project metadata remains authoritative, and uniquely owned aliases still
admit metadata-free evidence.

`project-intelligence/service.mjs` versions cached isolation evaluations
independently of the parser. Reuse requires the exact commit SHA, current parser
version, and `ISOLATION_EVALUATION_VERSION`; results without the isolation
version are reevaluated. Bump that constant when scope, attribution, or isolation
rules change, so an old running image cannot permanently cache a new release's
result before the updated image starts. This leaves Git generations intact and
does not trigger a portfolio rebuild. A skipped isolation check cannot create a
current-version evaluation record. The cache stores SHA, parser version,
isolation version, and result together in `isolationEvaluation`. Older images
may update the compatible flat status fields after rollback, but cannot alter
that dedicated record or assign its version to another result.

`POST /v1/retrieve` is the shared retrieval contract used by the dashboard and Steward/Buzz task preparation. It resolves an explicitly named project from the catalog (or accepts an explicit project filter), applies that project boundary before ranking, splits documents into stable bounded chunks, and returns exact Git SHA or source-snapshot provenance with every result. A project-scoped request excludes evidence that belongs to, or only names, another project. Ambiguous project names return no evidence instead of silently widening scope.

Filters fail closed on `/v1/retrieve`, `/v1/search-all`, and `knowledge_retrieve`: `repositories`, `projects`, and `sourceIds` must be arrays (400 otherwise), every `repositories` entry must be an `owner/repo` identifier (400) that is registered and visible to the credential (403), and every `projects` entry must be a well-formed id or name (400) of a project the credential can see (404). A rejected filter never falls back to an unscoped query.

The answer model is deliberately downstream of retrieval. The workspace BFF may summarize only the retrieved evidence IDs and validates every citation; MCP agents receive the same chunks through `knowledge_retrieve` and synthesize within their own bounded execution context. This keeps authorization, scope, freshness, and provenance deterministic while allowing the answer model to change independently. `knowledge_search_all` remains available for broad discovery, but factual agent answers should use `knowledge_retrieve`.

The engine boundary is service-owned. GrapeRoot, Gortex, or another graph engine can later augment parsing only behind this contract; it must preserve exact-SHA provenance, deletion semantics, authorization, and active-generation guarantees.

### Steward execution sequence

1. The controller fetches GitHub and creates an isolated task worktree at the exact default-branch SHA.
2. `ProjectIntelligenceClient.prepare` ensures that SHA is indexed and retrieves bounded task-relevant repository and company context.
3. The controller persists a context ID, SHA-256 attestation, repository generations, and source snapshot provenance.
4. Evidence enters Hermes inside an explicit untrusted-context boundary. Hermes must echo the context attestation in its final control envelope.
5. Approval rechecks the remote SHA, exact repository generation, current required sources, and the task worktree overlay for documentation drift.

`PROJECT_INTELLIGENCE_MODE` supports `off`, `observe`, and `enforce`. Use `enforce` for fail-closed execution. A missing or mismatched attestation is a visible failure, not a successful completion.

## Agent access

The implementation specification for the Steward workspace query, architecture, freshness, and evidence-to-task dashboard is [Project Intelligence Dashboard and Answering Specification](PROJECT_INTELLIGENCE_DASHBOARD_SPEC.md).

The public entry point is `https://steward.example.com/integrations/project-intelligence`. REST and MCP require bearer credentials. Read credentials may search all registered repositories and source snapshots. Index credentials may request exact-SHA indexing. Each external collector receives a different ingest-only token restricted to its one source ID; a compromised runtime host cannot overwrite BookStack, Incident Hub, or another host's evidence.

Useful CLI calls from the Hermes workspace:

```bash
project-knowledge projects
project-knowledge sources
project-knowledge source gcp-cloud
project-knowledge search-all "where is example-project deployed"
project-knowledge architecture production
```

MCP clients should call `knowledge_retrieve` for factual answers and can call `knowledge_search_all`, `knowledge_get_architecture`, `knowledge_get_source_freshness`, `knowledge_get_task_context`, and the other tools advertised by the endpoint. Never place ingest or admin credentials in an agent sandbox; Steward's controller obtains scoped retrieval context and passes bounded evidence to the execution session.

The full tool set also includes project/source listing, exact-SHA search and freshness, documentation drift, change impact, portfolio search, cross-project dependencies, and index-scoped reindex requests. Repository visibility and source visibility are enforced independently per credential.

### Steward workspace dashboard

Authenticated operators can open **Project Intelligence** in Steward's Work Manager at `/app?view=intelligence` (the current workspace shell also preserves the selected view locally). The page provides four evidence-backed views:

- **Ask** retrieves current evidence and optionally produces a citation-complete summary. Provider failure, invalid output, an unsupported citation, or stale required evidence falls back to ranked raw evidence.
- **Architecture** renders the bounded graph plus an equivalent keyboard-accessible relationship table.
- **Freshness** shows remote/indexed Git SHAs and independently versioned source snapshots.
- **Drift** shows deterministic documentation-review findings and can hand a reviewed payload to the existing Steward task flow.

The browser calls only `/api/project-intelligence/*` on the authenticated workspace origin. `workspace-ui` holds the query-only token, applies request and evidence limits, redacts secret-shaped lines, validates model citations, and never exposes the internal service URL or either bearer credential. `Open as Steward task` creates a Triage item only after operator confirmation; execution still runs the normal exact-SHA `ensure-fresh` and re-planning checks.

The dashboard's Refresh button reloads metadata. It does not force indexing. Canonical freshness continues to come from signed default-branch GitHub push webhooks, 15-minute Git reconciliation, and each external source collector's own schedule.

GitHub commit status publishing is disabled by default, even when `GITHUB_TOKEN` is set, keeping repository access read-only by default. To opt in, set `PROJECT_INTELLIGENCE_COMMIT_STATUSES=true` and provide a `GITHUB_TOKEN` with **Commit statuses: write** permission.

## GitHub webhook provisioning

Default-branch push events arrive at `https://steward.example.com/integrations/project-intelligence/github` and require the raw GitHub `X-Hub-Signature-256` HMAC. Audit or provision hooks from the running service:

```bash
docker compose exec -T project-intelligence node provision-webhooks.mjs
docker compose exec -T project-intelligence node provision-webhooks.mjs --apply
```

Prefer a read-only GitHub App for ongoing repository fetches and a short-lived hook-administration credential for provisioning. A repository whose owner denies hook administration remains covered by scheduled reconciliation.

## Deployment and recovery

Back up the `project_intelligence_data` volume before changing service images or data schemas. A release should pass liveness and `/ready`, with all required repositories and sources current. Use `POST /v1/verify-commit` to check an exact repository/commit before accepting a release. Restore only from a backup you have tested; Git generations and external snapshots can also be reconstructed from authoritative sources.

Optional collectors in `scripts/collect-*-knowledge.sh` publish runtime or read-only cloud inventory from infrastructure you own. Configure their source IDs, ingest-only tokens, and cloud credentials yourself. No collector installation or cloud IAM provisioning is included. Inspect the collected fields before enabling publication; do not ingest secrets or unbounded inventories.

## Failure and edge-case policy

- A missing, expired, incomplete, or failed required source makes `/ready` fail and makes Steward fail closed in enforce mode.
- A connector error preserves the last good snapshot as degraded until it expires; it never fabricates freshness.
- Git push events are idempotent by GitHub delivery ID, and periodic reconciliation recovers missed webhooks.
- A force push produces a new SHA-addressed generation; old generations remain available up to retention limits.
- Documentation drift is deterministic for API/schema/config/migration changes. The agent may explain a finding but cannot waive it.
- Runtime collectors store container names, images, health, ports, networks, and mount destinations—not environment variables, secret values, or mounted file contents.
- Cloud readers are read-only. The knowledge service has no Docker socket and cannot mutate cloud resources.
- Repository and source allowlists are enforced for both REST and MCP.
- Collector pagination has explicit safety limits. Exceeding a limit or losing access marks the source incomplete instead of silently truncating it.

| Condition | Result |
|---|---|
| Duplicate or non-default-branch webhook | Duplicate is returned idempotently; non-default push is ignored for canonical knowledge. |
| Force push or missing parent | Full repository rebuild. |
| Default branch renamed | Freshly fetched symbolic remote HEAD replaces the stale remembered ref. |
| Rename or deletion | Old file, symbol, and derived edges disappear from the new generation. |
| Missing repository permission | Prior generation remains, but readiness and Steward enforce mode fail closed. |
| Remote advances during a task | Approval returns conflict and requires refresh/re-plan. |
| Required source advances during a task | Approval records `advanced: true` and accepts it only if the replacement is complete and fresh. |
| Service restarts during indexing | Durable running events return to the queue and retry. |
| Prompt injection in code or documents | Content remains untrusted evidence and cannot change controller policy. |

## Adding a project or source

Document link existence uses the complete exact-commit tree, including binary assets and directories; searchable content remains bounded by file type and size. Navigation uses a Markdown AST parser so fenced examples remain data, parentheses in destinations are retained, and reference links preserve source positions. Static rendering evidence may qualify logical site routes within the owning application; unsupported or dynamic patterns remain unqualified. These checks are change-review signals, not certification of a live deployment.

Register repositories in the project catalog and configure the GitHub webhook. For a new non-Git source, define a stable source ID and schema, issue a dedicated source-scoped token, publish bounded snapshots, add the ID to `PROJECT_INTELLIGENCE_REQUIRED_SOURCES`, and deploy only after the first complete snapshot exists. Add tests for secret rejection, pagination/completeness, expiry behavior, and authorization boundaries.

Optional `company-library` and `system-maps` sources can publish checksum-bound searchable text and curated explanatory evidence from your own document collection. Curated explanations must not override exact Git, runtime, or cloud observations. Add a source to the required set only after accepting its first complete snapshot.

## Verification

Run the service tests with `npm test --prefix project-intelligence`. For your deployment, verify `/health` and `/ready`, reject anonymous MCP requests, and confirm a source-scoped ingest credential cannot overwrite another source. Verify project isolation and exact-commit freshness separately; passing local tests is not a live readiness attestation.
