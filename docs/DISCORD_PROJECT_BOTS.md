# Optional: connect your own Discord project bots

Discord integration is optional and may be disabled by the Compose configuration. Configure your own application, guild, and credentials to use these commands; repository synchronization and task reconciliation do not require Discord. See [Buzz control](BUZZ_CONTROL.md) for the separate approval path.

## Model Routing

- Planner: `STEWARD_MODEL_LARGE` (falls back to `STEWARD_MODEL`)
- Executor: `STEWARD_MODEL`
- Utility: `STEWARD_MODEL_SMALL` (falls back to `STEWARD_MODEL`)

## Discord Setup

Create your own controller bot at https://discord.com/developers/applications:

1. Open the Discord Developer Portal.
2. Create or open your application.
3. Copy the bot token.
4. Invite the bot to the server with permissions to manage channels/webhooks and read/send messages.
5. Enable `MESSAGE CONTENT INTENT` only if Discord text commands are needed.

Keep the token private. The controller creates/reuses channels under the configured category.
Channel and webhook provisioning works without Message Content Intent. Text commands such as `!issues` need it.

Channel reuse works by ID first and then by name. If `project-state.json` still points to an existing channel, the controller uses that channel. If the state entry is missing but a channel named `hermes-<project-folder>` already exists, the controller reuses that channel and recreates/reuses the webhook. If the channel was deleted, it creates a new one. If your bot is removed from the Discord server, it cannot reuse or create channels until it is invited again with the required permissions.

## GitHub Setup

Use a fine-grained personal access token for the mapped repos.

Required permissions:

- Repository contents: read
- Issues: read (write only for deliberate issue mutations)
- Metadata: read

Pull requests can be added later with read/write Pull requests permission.

## Environment

Add this to `.env`:

```env
GITHUB_TOKEN=github_pat_...
DISCORD_BOT_TOKEN=...
DISCORD_GUILD_ID=<guild-id>
DISCORD_CATEGORY_NAME=HERMES
DISCORD_ENABLE_MESSAGE_CONTENT=false
STEWARD_MODEL=openai-compatible/your-model
# Optional: STEWARD_MODEL_SMALL and STEWARD_MODEL_LARGE
```

## Project Registry

### Project Manager UI

Open the workspace UI and go to the **Projects** page in the sidebar:

```text
http://127.0.0.1:8791/
```

(The project-manager service itself is API-only — its legacy built-in UI was removed; the forge Projects page talks to it through the workspace-ui proxy.) Sign in with the Hermes password. The page lists GitHub repositories available to `GITHUB_TOKEN`, suggests folders grouped by GitHub owner and repo naming patterns, lets you pick only the repos you want to track, and writes the registry below. The Discord controller notices new projects on its next poll and creates/reuses the matching project channel.

Repo folder labels are inferred from the selected project folder name when possible. For example, with project folder `your-project`, `your-project-frontend` becomes `frontend` and `your-project-backend` becomes `backend`. When the repo name does not clearly start with the project name, the UI keeps the fuller repo slug as the label so generic names like `dashboard` do not hide which repo is which. Labels are editable before saving.

Tracked repos are cloned only when `!sync` runs. They are stored in the shared project volume under:

```text
/workspace/projects/repos/<project-folder>/<repo-label>
```

The terminal starts in the Hermes home directory, so `ls` there will not show project repos. Use `ls /workspace/projects/repos` or `cd /workspace/projects/repos` to inspect synced project folders.

Removing a project folder in the Project Manager removes it from Hermes tracking, deletes its local cloned repo folder under `/workspace/projects/repos`, and prunes the matching local project state. The delete happens inside the Docker volume directly; it does not move files into the Recycle Bin. Discord channels and webhooks are not deleted automatically.

### Discord Cleanup

To clean old project channels from Discord, run a dry run first:

```bash
docker compose run --rm project-bots npm run cleanup:channels
```

By default, this lists channels under `DISCORD_CATEGORY_NAME` or `HERMES`. To delete the listed channels:

```bash
docker compose run --rm project-bots npm run cleanup:channels -- --confirm-delete
```

To also delete the now-empty category:

```bash
docker compose run --rm project-bots npm run cleanup:channels -- --confirm-delete --delete-category
```

For older channels outside the category, use prefix mode:

```bash
docker compose run --rm project-bots npm run cleanup:channels -- --mode prefix --prefix hermes-
```

### Manual Registry

The live registry is stored in the `project_bots_data` Docker volume at:

```text
/workspace/projects/projects.json
```

Only projects listed here are tracked. Adding a project to this file triggers the controller to create/reuse the Discord channel and webhook.
The controller also clones or fast-forwards each mapped GitHub repository into an owner-aware folder when `organization` is present:

```text
/workspace/projects/repos/<github-owner>/<project-name>/<repo-label>
```

Older/manual entries without `organization` continue to use:

```text
/workspace/projects/repos/<project-name>/<repo-label>
```

Clones and pulls authenticate with a per-invocation `http.extraheader` git flag, so `GITHUB_TOKEN` never appears in the cloned repo's `.git/config` or `git remote -v` — the stored remote is always the public URL.

Set `PROJECT_AUTO_SYNC_REPOS=false` if you only want repo syncs to run from the Discord `!sync` command.
When enabled, the controller also fast-forwards cloned repos every 6 hours by default:

```env
PROJECT_REPO_SYNC_INTERVAL_MS=21600000
```

Open GitHub issues from tracked repos are imported into the workspace Tasks/Kanban board
every 5 minutes by default. Existing imports are tracked in `project-state.json` and use
the stable key `github:<owner>/<repo>#<number>`, so repeat syncs do not create duplicate
cards. Each sync first recovers lost mappings from existing cards whose managed
source line identifies a tracked repository and the exact issue URL. Duplicate
cards, conflicting mappings, and quoted source URLs are not adopted. This also
recovers cards for issues already closed and absent from the open-only listing.

Reconciliation uses `FORGE_PROJECTION_MODE`: `observe` records intended lifecycle
changes and CI recovery candidates; `dispatch` applies them. Repositories enrolled
in the lifecycle registry follow the joined Work Projection, so a closed issue
with live execution remains blocked until execution is terminal. A missing
projection for an enrolled repository fails closed. Other tracked repositories
mirror authoritative GitHub closure directly, without autonomous lifecycle
enrollment. A card moved manually to `done` cannot close an arbitrary GitHub issue;
only an already verified/closed joined projection permits that reverse bridge.

Release closure must be supported by current release and deployment evidence. A Done card by itself is not release evidence.
Incident Hub owns incident recovery and regression; Gatekeeper and the incident hub
poller require a fresh, matching Incident Hub resolved record before closing an
incident issue or cancelling its unfinished Steward task. Normal sync and
polling intervals can delay the corresponding board/task update.

CI autofix issues may also close after the newest run of the exact source workflow
and branch completes successfully. The source branch must still exist, and the
bot must record a recovery evidence comment before closure. For lifecycle-managed
work, fresh projection evidence must show no active or ambiguous execution;
Forge then waits for the next closed projection before moving to Done. All
projection-enabled syncs stop before reconciliation when Ledger sources are
unavailable or stale. `off` retains the legacy GitHub closure/CI mirror and does
not allow arbitrary card-done closure. The dashboard refresh button reloads board
data but does not run an immediate GitHub reconciliation.

The controller authenticates to the workspace BFF with `HERMES_PASSWORD`. The BFF keeps
the upstream Hermes dashboard cookie server-side and adapts the legacy
`/api/claude-tasks` contract to the current Kanban plugin API. Browser/dashboard cookies
are never stored in the bot state or exposed to callers.

```env
PROJECT_ISSUE_SYNC_ENABLED=true
PROJECT_ISSUE_SYNC_INTERVAL_MS=300000
PROJECT_ISSUE_SYNC_LIMIT_PER_REPO=25
```

```json
[
  {
    "name": "Sample project",
    "organizations": ["your-org"],
    "repos": {
      "monorepo": "your-org/your-repo",
      "marketing": "your-org/your-repo"
    }
  },
  {
    "name": "example-project",
    "organization": "your-org",
    "repos": {
      "frontend": "your-org/your-repo",
      "backend": "your-org/your-repo",
      "mobile": "your-org/your-repo",
      "infra": "your-org/your-repo"
    }
  }
]
```

## Commands

In the mapped Discord channel:

- `!help`: show commands.
- `!status`: show repo and model routing.
- `!repos`: list mapped repos.
- `!sync`: clone or pull mapped repos into the VM project folder immediately.
- `!issues`: list recent open GitHub issues.
- `!digest`: summarize recent open GitHub issues.
- `!plan <issue-number>`: create an actionable task plan from a GitHub issue.

## Deploy

```bash
cd /opt/steward
docker compose build project-bots
docker compose up -d project-bots
docker compose logs -f project-bots
```

This integration is optional and is not preconnected. Create your own application and bot through the [Discord developer portal](https://discord.com/developers/docs/intro), restrict its permissions, and supply only your own tokens. For GitHub access, see the [fine-grained token documentation](https://docs.github.com/en/authentication/keeping-your-account-secure/managing-your-personal-access-tokens).
