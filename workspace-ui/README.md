# Steward Workspace — Redesign UI

A themed front-end for the Steward Workspace (Hermes) agent workspace, implemented
from the Claude Design handoff. No build step — React 18 + Babel-standalone over a
small static server, matching the rest of this repo's vanilla approach.

## Run it

```powershell
# from the repo root
node workspace-ui/server.mjs
# open http://localhost:8791
```

Optional — wire the **Projects** page to live GitHub data by also running the
project-manager service (it must have a `GITHUB_TOKEN`):

```powershell
$env:PORT="8790"; node project-manager/server.mjs   # in another terminal
```

`workspace-ui/server.mjs` proxies `/api/session`, `/api/repos`, `/api/news*`, and `/api/projects*`
to `PROJECT_MANAGER_URL` (default `http://127.0.0.1:8790`). Dedicated handlers
serve Work, Project Intelligence, Kanban compatibility and other routes; remaining
`/api/*` and `/v1/*` requests go to the Hermes workspace BFF (`HERMES_BFF_URL`).
`/dash/*` is an auth-gated proxy to the Hermes Agent dashboard. If project-manager isn't reachable, the Projects
page shows a load error with a Refresh action.

The Projects page can also show a read-only Incident Hub health summary. Configure
`INCIDENT_HUB_API_URL`, `INCIDENT_HUB_API_TOKEN`, and optionally
`INCIDENT_HUB_DASHBOARD_URL`. The workspace server fetches and reduces Incident Hub's
`/v1/overview` response; the bearer never enters browser JavaScript or JSON.
Projects are matched by an explicit `incidentHubProjectId` or, for initial setup,
by a unique GitHub `owner/repo` match. Explicitly unlinked or missing saved
sources never silently fall back to another source. Loading and connector errors
have separate health labels.

Project edits submit the existing ID and preserve saved automation settings.
Legacy duplicates are consolidated only when their normalized names and full
repository sets match and their explicit health sources do not conflict. The
oldest record keeps its ID, repository labels, clone location, and settings; its
health link is retained from the duplicate when absent. Different repository
sets or conflicting health sources remain separate for review.

To persist a legacy cleanup, run `node reconcile-projects.mjs` in the
project-manager image for a dry-run. Stop the project-manager service before
running `docker compose run --rm --no-deps project-manager node
reconcile-projects.mjs --apply`, then start it again. Apply saves a timestamped
backup beside `projects.json` before an atomic replacement. It does not delete
clone folders or automation state.

## What's here

- **Shell** — collapsing sidebar with two sections: **Workspace** (Today, Tasks,
  Projects, Chat) and **Tools & agents** (Missions, Project Intelligence, Agent
  team, More tools). Every other page stays reachable through **More tools**
  (the Advanced hub), grouped Workspace / Knowledge / System / Admin. Top bar
  with ⌘K search, toasts. Preferences (theme, accent, density, motion, last
  route) persist to `localStorage`.
- **Pages** — sidebar: Today, Tasks, Projects, Chat, Missions, Project
  Intelligence, Agent team. Via **More tools** — Workspace: Usage & health,
  News, Files, Terminal, Jobs, Conductor, Swarm, Playground; Knowledge: Memory,
  Skills, MCP, Profiles; System: Gateway, Models, Configuration; Admin: System
  (status), Logs, Channels, Webhooks, Keys & Env, Pairing. Plus a multi-section
  Settings page.
- **Themes** — Eclipse (default), Obsidian (true black + lime), Carbon, Daylight,
  plus an accent picker, density and motion toggles (Settings → Display /
  Appearance). Add a theme to `app/page-settings.jsx` `window.THEMES` and it
  appears in the gallery automatically.

## Wired vs. preview

### Protected Steward evidence — reviewed 10 October 2026

At source `7feba0e74a49555fd8548580850fd7470e0d388c`, the Work proxy also serves
`GET /work/evidence/<task-id>` after the existing workspace session check. It
fetches the task with a server-held Steward credential and returns plain text:
current decision and permission boundary, bounded prepared-patch preview,
complete Git-tree digest, verification, linked retry and retained conversation
references. Responses are private/no-store, nosniff and protected by a
restrictive content-security policy. The route cannot approve or execute work;
the user acts in the task's Buzz thread using its current decision ID.

`work-projection-client.test.mjs` covers denied anonymous access and the protected
plain-text response. Task approval authority and Telegram confirmation belong
to the controller and bridge, respectively; this browser view does not replace
their checks or Project Intelligence's exact-commit deployment verification.

- **Wired to real APIs:** the **Projects** page (repo picker, folder labels,
  save/edit/remove) → project-manager `/api/repos` and `/api/projects`; its
  operational badges come from the server-side Incident Hub connector. **Kanban**
  reads `/api/claude-tasks` and shows an explicit unavailable state on failure.
  **News** reads `/api/news` and `/api/news/topics`, which `server.mjs` proxies
  to project-manager, and **Project Intelligence** is served through the
  server-side `project-intelligence-client.mjs`.
- **Live and fallback data:** Chat, Operations, and other Hermes-backed screens
  use their APIs when available; individual screens can display preview data
  when an upstream is unavailable. A preview badge identifies those fallbacks.
  Availability and supported actions depend on the connected backend.

## File map

```
public/
  index.html              entry; loads React + Babel, sets saved theme pre-paint
  app/
    styles.css            themes, components, animations
    data.js               sample/domain data (window.DATA)
    tweaks.js             localStorage-backed useTweaks (prefs persistence)
    icons.jsx ui.jsx      icon set + shared primitives/hooks
    hermes.js             shared Hermes BFF fetch helpers
    styles-ext.css        extended/extra component styles
    page-*.jsx            one file per screen group
    app.jsx               shell: sidebar, topbar, router, theme application
server.mjs                static server + /api proxy to project-manager
```
