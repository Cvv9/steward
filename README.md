# Steward

A self-hosted AI back office for your GitHub repositories: scheduled triage, CI failure explainers, PR risk scouting, a daily digest, a news/trend radar, and a repository knowledge index with MCP. Humans approve changes; the default stack observes rather than writes.

You bring a model credential and a GitHub token. No cloud account, public domain, chat service, or wiki is required.

## Quickstart

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) on macOS or [Docker Engine and Compose v2](https://docs.docker.com/engine/install/) on Linux, plus Git, Bash, and OpenSSL. Start with 8 GB available Docker RAM and enough disk for the large upstream images; indexing large repositories needs more.

```sh
git clone https://github.com/Cvv9/steward.git
cd steward
./scripts/setup.sh
```

Choose **OpenRouter**, **OpenAI-compatible**, or **Azure OpenAI**. Supply your model, credentials, a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new), and repositories (`owner/name`, comma-separated). Start with read-only Contents, Issues, Pull requests, and Actions permissions for only those repositories. Metadata access is automatic. Write permissions are not needed to start.

Open **http://127.0.0.1:8791** and log in with `HERMES_PASSWORD` from your private `.env`. Setup generates passwords and internal credentials without printing them. The Hermes workspace is at **http://127.0.0.1:3000**; the agent dashboard uses username `admin` and the same password.

The first build downloads large images and CLI tools. Cloning/indexing can continue after container health checks pass. Run `./scripts/doctor.sh` to check provider readiness without billable inference.

### Non-interactive setup

Inject secrets from a secret manager rather than typing them in shell history:

```sh
export STEWARD_PROVIDER=openai-compatible
export OPENAI_COMPATIBLE_BASE_URL=https://your-provider.example/v1
# Set OPENAI_COMPATIBLE_API_KEY and GITHUB_TOKEN securely.
export STEWARD_MODEL=openai-compatible/your-model
export STEWARD_REPOS=your-org/your-repo
./scripts/setup.sh --non-interactive
```

`--no-start` generates and validates config without building/starting containers. `STEWARD_SETUP_TIMEOUT` controls the health wait in seconds (600 by default, after builds). Setup never replaces existing nonempty settings or an existing registry. Edit those explicitly to change them, then recreate containers. Values are single-line dotenv data, not shell code; setup does not accept embedded single quotes.

## Architecture

See the [interactive workspace request-path diagram](docs/architecture/steward.architecture.html) and its [editable source](docs/architecture/steward.architecture.json). It describes configured Compose paths, not a verified live deployment.

```mermaid
flowchart TD
    User[Operator] --> UI[workspace-ui]
    UI --> Workspace[Hermes Workspace]
    Workspace --> Agent[Hermes Agent]
    UI --> Control[steward-control: tasks and approvals]
    UI --> Manager[project-manager]
    UI --> Ledger[ledger: joined work view]
    UI --> Knowledge[project-intelligence: index and MCP]
    Agent --> Gateway[provider-gateway]
    Runner[automation-runner: schedules] --> Gateway
    Bots[project-bots: repo and issue sync] --> Gateway
    Gateway --> Models[OpenRouter / compatible API / Azure / subscription CLIs]
    Runner --> Control
    Control --> Agent
    Control --> Knowledge
    Bots --> GitHub[GitHub repos / issues / CI]
    Ledger --> GitHub
    Knowledge --> GitHub
    Control --> Approval[Human approval before publishing]
    Telegram[Optional Telegram] -. signed commands .-> Buzz[Optional Buzz relay]
    Buzz -.-> Control
    Public[Optional Caddy HTTPS] -.-> UI
```

Persistent state lives in Docker named volumes. The source registry is mounted read-only. The core stack does not mount the host Docker socket.

## Configuration

[`.env.example`](.env.example) lists every Compose variable, grouped by core credentials, provider, GitHub, repositories, optional integrations, and advanced settings.

| Setting | Purpose |
| --- | --- |
| `STEWARD_MODEL` | Shared `openrouter/<vendor/model>`, `openai-compatible/<model>`, or `azure-openai/<deployment>` ID |
| `STEWARD_MODEL_SMALL`, `STEWARD_MODEL_LARGE` | Optional utility/planner overrides; fall back to `STEWARD_MODEL` |
| `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODELS` | API root including `/v1`, credential, comma-separated model allowlist |
| `READINESS_PROVIDER` | Leave unset to use the configured provider/model |
| `STEWARD_UI_PORT`, `STEWARD_HERMES_PORT`, `STEWARD_API_PORT` | Loopback ports: 8791, 3000, 8792 |
| `STEWARD_REPOS` | Initial repository list; used only when creating the registry |
| `COOKIE_SECURE`, `TRUST_PROXY` | `0` for local HTTP; `1` behind trusted HTTPS ingress |

For a model running on the Docker host, use `host.docker.internal`, not `localhost`; the gateway has a Linux host-gateway mapping too. Compatible providers must support the OpenAI tools protocol for agent tool use. See [providers](docs/PROVIDERS.md) for provider and subscription-CLI details.

Setup follows [the registry example schema](config/project-registry.example.json). Intelligence reads this source registry directly; project-bots seeds its runtime project list from it on first boot. Later UI project edits update the runtime list: keep the source registry in sync for the knowledge index. Back up config and named volumes before upgrades. See [knowledge and MCP](docs/PROJECT_INTELLIGENCE.md) for authenticated API routes; do not expose internal services directly.

## Safety model

- **Least privilege:** start with a repository-scoped read-only GitHub token. Commit-status publishing needs extra permission, but indexing does not.
- **Observe-only defaults:** reconcilers observe; autofix, work-loop dispatch, policy auto-approval, and registry cleanup are not enabled by setup. Review [automation modes](docs/AUTOMATION.md) before enabling writes.
- **Separate approval authority:** task submitters get the control token, not `STEWARD_APPROVAL_API_TOKEN`. REST/MCP approve and steer require the separate operator credential. Keep it out of bots and model context. The UI submit token cannot approve. When Buzz is unconfigured, the separate operator credential can approve the current decision through REST/MCP; caller-supplied identity fields cannot grant that authority. Buzz/Telegram approval requires verified allowlisted identities when configured. See [local approvals](docs/OPERATIONS.md#local-approvals).
- **Human review:** machine-origin tasks can require approval before tool-capable investigation and before publication. Review diffs and verification results. Repository content, issues, logs, and model output are untrusted evidence, not authority. Nothing is automatically merged by default.
- **Loopback ingress:** every published port binds to `127.0.0.1`, even with optional profiles. Authentication stays on. Docker host administrators can still read credentials and volumes; this is not a multi-tenant security boundary.

AI output can be wrong and model usage costs money. You are responsible for review, backups, credential scope, and provider terms.

## Optional integrations

All are **off/not configured** until configured; missing credentials do not block core startup or health.

| Integration | Documentation |
| --- | --- |
| Buzz signed commands, approval threads, private delivery | [Buzz control](docs/BUZZ_CONTROL.md) |
| Telegram allowlisted Buzz companion; profile `telegram` | [Integration setup](docs/INTEGRATIONS.md#telegram) |
| Discord legacy project chat (not required for issue sync) | [Discord bots](docs/DISCORD_PROJECT_BOTS.md) |
| BookStack read-only wiki ingestion | [Integration setup](docs/INTEGRATIONS.md#bookstack) |
| Incident hub monitoring and recovery evidence | [Integration setup](docs/INTEGRATIONS.md#incident-hub) |
| Azure/GCP registry cleanup with allowlists and approval | [Integration setup](docs/INTEGRATIONS.md#registry-cleanup), [GCP cleanup](docs/GCP_REGISTRY_CLEANUP.md) |
| AWS/Azure/GCP host-run knowledge collectors | [Integration setup](docs/INTEGRATIONS.md#cloud-knowledge-collectors) |

## Deploying to a server

Set `STEWARD_DOMAIN` to your DNS hostname, `COOKIE_SECURE=1`, and `TRUST_PROXY=1` in `.env`:

```sh
docker compose --profile public up -d --build
```

Caddy routes HTTPS to the UI, control, intelligence, ledger, and provider readiness. **Caddy ports remain loopback-only too.** Explicitly arrange host firewall/NAT forwarding or trusted TCP ingress from public 80/443 to its loopback listeners (`STEWARD_HTTP_PORT` / `STEWARD_HTTPS_PORT`). ACME challenges must reach Caddy: DNS alone is insufficient. Alternatively use a managed HTTPS tunnel with its TLS configuration. Never publish the internal API/UI directly. See [server operations](docs/OPERATIONS.md).

## Troubleshooting and development

```sh
./scripts/doctor.sh
docker compose ps --all
docker compose logs --tail=100 provider-gateway
```

Doctor reports health, integration configuration, readiness, and common fixes without credentials. Local login loops usually mean secure cookies on HTTP; host-model connection failures often mean using `localhost` inside Docker. For empty knowledge, wait for first indexing and check GitHub permissions. Logs can contain repository data: review before sharing. Never share `.env` or interpolated Compose configuration.

`docker compose down` preserves data. **`docker compose down -v` deletes named volumes.** Rebuild after updates with `docker compose up -d --build`.

Node services use Node 22+ and `node --test`. Install with `npm ci --ignore-scripts` where locked; project-bots uses `npm install --no-save --ignore-scripts`. Python: install `pytest pyyaml`, then `python3 -m pytest -q hermes-agent`. Image-dependent tests skip unless explicitly enabled. See [contributing](CONTRIBUTING.md) and [security](SECURITY.md).

## License and NOTICE

Steward is [MIT licensed](LICENSE). Copyright (c) 2026 Steward contributors.

**Hermes Agent** (`docker.io/nousresearch/hermes-agent`, [upstream](https://github.com/NousResearch/hermes-agent)) and **Hermes Workspace** (`ghcr.io/outsourc-e/hermes-workspace`, [upstream](https://github.com/outsourc-e/hermes-workspace)) are separate upstream projects under their own licenses. These image URLs come from [docker-compose.yml](docker-compose.yml). Steward's MIT license does not relicense those projects, bundled CLI tools, dependencies, or model services. Review upstream licenses and provider terms. See [upstream tracking](docs/HERMES_UPSTREAM.md).
