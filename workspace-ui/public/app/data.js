// Mock data for Steward Workspace — AI agent orchestration workspace (Hermes gateway).
(function () {
  // ---- Agents ----
  const agents = [
    { id: "nova", name: "Nova", role: "Orchestrator", color: "#f0883e", status: "active", model: "claude-sonnet-4", desk: 0, tasks: 4, tokens: 184200, blurb: "Plans missions, routes work, keeps the team unblocked." },
    { id: "pixel", name: "Pixel", role: "Frontend", color: "#4d8bf5", status: "active", model: "configured-model", desk: 1, tasks: 3, tokens: 96400, blurb: "Builds UI, components, and design polish." },
    { id: "echo", name: "Echo", role: "Backend", color: "#a06cf0", status: "active", model: "configured-model", desk: 5, tasks: 2, tokens: 142800, blurb: "APIs, data models, and server logic." },
    { id: "rook", name: "Rook", role: "Infra / DevOps", color: "#2dd4a0", status: "idle", model: "codex-cli", desk: 2, tasks: 0, tokens: 38100, blurb: "Deploys, pipelines, and observability." },
    { id: "sage", name: "Sage", role: "Researcher", color: "#e0b341", status: "idle", model: "gemini-cli", desk: 3, tasks: 1, tokens: 51200, blurb: "Reads docs, gathers context, writes summaries." },
    { id: "vex", name: "Vex", role: "QA / Tests", color: "#f0617b", status: "break", model: "configured-utility-model", desk: 6, tasks: 0, tokens: 12700, blurb: "Writes tests, reproduces bugs, verifies fixes." },
  ];

  // ---- Sessions (chat histories) ----
  const sessions = [
    { id: "s1", title: "Refactor billing webhook", agent: "echo", messages: 42, updated: "8m ago", tokens: 28400, pinned: true },
    { id: "s2", title: "Landing page hero polish", agent: "pixel", messages: 17, updated: "1h ago", tokens: 9200 },
    { id: "s3", title: "Investigate flaky CI", agent: "vex", messages: 31, updated: "3h ago", tokens: 14100 },
    { id: "s4", title: "Postgres index strategy", agent: "echo", messages: 12, updated: "yesterday", tokens: 6700 },
    { id: "s5", title: "Brand voice guidelines", agent: "sage", updated: "2d ago", messages: 9, tokens: 4200 },
  ];

  // ---- Chat seed messages (Main Agent) ----
  const chatSeed = [
    { role: "assistant", agent: "nova", text: "Morning. I've got the team staffed and ready. We have 3 open tasks in **Ready** and CI is green. What do you want to tackle first?" },
    { role: "user", text: "Let's get the billing webhook refactor moving. Loop in Echo." },
    { role: "assistant", agent: "nova", text: "On it. Routing **#refactor-billing-webhook** to Echo (Backend). I'll have Vex draft tests in parallel and report back when there's a PR.", tools: ["assign_task", "spawn_subagent"] },
    { role: "assistant", agent: "echo", text: "Pulled the webhook handler. The retry logic double-fires on 5xx — I'll make it idempotent with an event ledger keyed on `event_id`. Drafting the patch now." },
  ];

  // ---- Skills ----
  const skills = [
    { id: "web-search", name: "Web Search", cat: "Research", uses: 312, enabled: true, desc: "Search the web and summarize sources." },
    { id: "code-exec", name: "Code Execution", cat: "Build", uses: 1840, enabled: true, desc: "Run code in a sandbox and capture output." },
    { id: "file-edit", name: "File Editor", cat: "Build", uses: 2210, enabled: true, desc: "Read, write, and patch files in the workspace." },
    { id: "pdf-read", name: "PDF Reader", cat: "Research", uses: 88, enabled: true, desc: "Extract text and tables from PDFs." },
    { id: "img-gen", name: "Image Gen", cat: "Creative", uses: 41, enabled: false, desc: "Generate images from prompts." },
    { id: "deploy", name: "Deploy", cat: "Infra", uses: 67, enabled: true, desc: "Ship to Azure via the deploy pipeline." },
    { id: "browser", name: "Headless Browser", cat: "Research", uses: 129, enabled: true, desc: "Navigate and scrape pages." },
    { id: "sql", name: "SQL Runner", cat: "Data", uses: 203, enabled: true, desc: "Query connected databases read-only." },
  ];

  // ---- MCP servers ----
  const mcpServers = [
    { id: "github", name: "github", transport: "stdio", status: "connected", tools: 24, detail: "acme org · 16 repos" },
    { id: "filesystem", name: "filesystem", transport: "stdio", status: "connected", tools: 8, detail: "/workspace mounted" },
    { id: "postgres", name: "postgres", transport: "sse", status: "connected", tools: 6, detail: "exampleapi-db · read-only" },
    { id: "slack", name: "slack", transport: "sse", status: "needs-auth", tools: 11, detail: "Token expired" },
    { id: "sentry", name: "sentry", transport: "http", status: "connected", tools: 5, detail: "2 projects" },
    { id: "puppeteer", name: "puppeteer", transport: "stdio", status: "disabled", tools: 7, detail: "Headless Chrome" },
  ];

  // ---- Memory entries ----
  const memory = [
    { id: "m1", kind: "fact", text: "Primary deploy target is Azure VM (steward.example.com), Docker Compose runtime.", scope: "global", updated: "2d ago" },
    { id: "m2", kind: "preference", text: "Prefer TypeScript + minimal dependencies. Avoid adding UI libraries.", scope: "global", updated: "5d ago" },
    { id: "m3", kind: "fact", text: "Example API uses a Go retrieval API in front of Postgres full-text search.", scope: "Example API", updated: "1d ago" },
    { id: "m4", kind: "decision", text: "Billing retries must be idempotent — keyed on Stripe event_id.", scope: "Billing", updated: "8m ago" },
    { id: "m5", kind: "preference", text: "Commit messages: conventional commits, imperative mood, < 72 chars.", scope: "global", updated: "1w ago" },
    { id: "m6", kind: "fact", text: "Example App mobile app is Swift; backend shares the monorepo.", scope: "Example App", updated: "3d ago" },
  ];

  // ---- Jobs (background runs) ----
  const jobs = [
    { id: "j1", name: "Nightly test suite — exampleapi", status: "running", started: "12m ago", progress: 0.62, agent: "vex", logs: 184 },
    { id: "j2", name: "Embed memory store", status: "running", started: "4m ago", progress: 0.28, agent: "sage", logs: 41 },
    { id: "j3", name: "Deploy forge-landing", status: "queued", started: "—", progress: 0, agent: "rook", logs: 0 },
    { id: "j4", name: "Index exampleapp repo", status: "done", started: "1h ago", progress: 1, agent: "echo", logs: 320 },
    { id: "j5", name: "Generate weekly digest", status: "done", started: "3h ago", progress: 1, agent: "nova", logs: 56 },
    { id: "j6", name: "Scrape competitor pricing", status: "failed", started: "5h ago", progress: 0.4, agent: "sage", logs: 92 },
  ];

  // ---- Missions (conductor) ----
  const missions = [
    { id: "ms1", title: "Ship Example API statute search v2", status: "running", agents: ["nova", "echo", "sage"], steps: 7, done: 4, eta: "~25m" },
    { id: "ms2", title: "Fix all red CI across repos", status: "running", agents: ["nova", "vex", "pixel"], steps: 5, done: 2, eta: "~40m" },
    { id: "ms3", title: "Weekly digest + changelog", status: "done", agents: ["nova", "sage"], steps: 3, done: 3, eta: "done" },
  ];

  // ---- Files tree ----
  const fileTree = [
    { name: "exampleapi", type: "dir", children: [
      { name: "apps", type: "dir", children: [
        { name: "web", type: "dir" }, { name: "api", type: "dir" },
      ]},
      { name: "packages", type: "dir", children: [{ name: "ui", type: "dir" }, { name: "config", type: "dir" }] },
      { name: "README.md", type: "file", lang: "md", size: "4.2 KB" },
      { name: "docker-compose.yml", type: "file", lang: "yml", size: "1.8 KB" },
      { name: "package.json", type: "file", lang: "json", size: "2.1 KB" },
    ]},
    { name: "exampleapp", type: "dir", children: [
      { name: "src", type: "dir" }, { name: "ios", type: "dir" }, { name: "README.md", type: "file", lang: "md", size: "3.1 KB" },
    ]},
    { name: ".env.example", type: "file", lang: "env", size: "612 B" },
    { name: "projects.json", type: "file", lang: "json", size: "8.4 KB" },
  ];
  const fileSample = `{
  "name": "exampleapi",
  "private": true,
  "workspaces": ["apps/*", "packages/*"],
  "scripts": {
    "dev": "turbo run dev",
    "build": "turbo run build",
    "test": "vitest run",
    "deploy": "node scripts/deploy.mjs"
  },
  "devDependencies": {
    "turbo": "^2.0.0",
    "typescript": "^5.5.0",
    "vitest": "^2.0.0"
  }
}`;

  // ---- Terminal history ----
  const termHistory = [
    { cmd: "hermes status", out: ["gateway     v0.16.0  ● online", "agents      6 registered · 3 active", "sessions    5 · 1 pinned", "provider    azure-openai (default)"] },
    { cmd: "hermes agents", out: ["Nova   orchestrator   active   claude-sonnet-4", "Pixel  frontend       active   configured-model", "Echo   backend        active   configured-model", "Rook   infra          idle     codex-cli"] },
    { cmd: "git log --oneline -3", out: ["a1f9c2 fix(billing): idempotent webhook retries", "7b3e10 feat(search): GIN index for statutes", "c08d44 chore: bump turbo to 2.0"] },
  ];

  // ---- Profiles (saved agent configs) ----
  const profiles = [
    { id: "p1", name: "Full-Stack Builder", base: "Nova", model: "claude-sonnet-4", skills: 6, temp: 0.3, desc: "Plans and ships features end to end." },
    { id: "p2", name: "Bug Hunter", base: "Vex", model: "configured-model", skills: 4, temp: 0.1, desc: "Reproduces, isolates, and fixes regressions." },
    { id: "p3", name: "Researcher", base: "Sage", model: "gemini-cli", skills: 5, temp: 0.5, desc: "Gathers context and writes briefs." },
    { id: "p4", name: "Quick Utility", base: "—", model: "configured-utility-model", skills: 2, temp: 0.2, desc: "Cheap, fast one-off tasks." },
  ];

  // ---- Operations / services ----
  const services = [
    { id: "hermes-gateway", name: "hermes-gateway", status: "running", uptime: "11d 4h", cpu: 14, mem: 42, port: 8788 },
    { id: "hermes-workspace", name: "hermes-workspace", status: "running", uptime: "11d 4h", cpu: 6, mem: 38, port: 8790 },
    { id: "provider-gateway", name: "provider-gateway", status: "running", uptime: "2d 9h", cpu: 9, mem: 27, port: 8787 },
    { id: "project-bots", name: "project-bots", status: "running", uptime: "2d 9h", cpu: 4, mem: 19, port: null },
    { id: "caddy", name: "caddy", status: "running", uptime: "11d 4h", cpu: 1, mem: 8, port: 443 },
  ];
  const logLines = [
    { lvl: "info", svc: "hermes-gateway", msg: "session s1 → echo: tool_call file_edit (exampleapi-api/webhook.ts)" },
    { lvl: "info", svc: "provider-gateway", msg: "POST /v1/chat/completions model=claude-sonnet-4 200 1.84s" },
    { lvl: "info", svc: "hermes-gateway", msg: "mission ms1 step 4/7 complete (sage: context gathered)" },
    { lvl: "warn", svc: "provider-gateway", msg: "slack mcp token rejected — re-auth required" },
    { lvl: "info", svc: "project-bots", msg: "imported 2 GitHub issues → kanban Ready" },
    { lvl: "info", svc: "hermes-gateway", msg: "job j1 nightly suite: 114/184 passed" },
    { lvl: "err",  svc: "hermes-gateway", msg: "job j6 scrape: target returned 403, backing off" },
    { lvl: "info", svc: "caddy", msg: "steward.example.com TLS handshake ok" },
  ];

  // ---- Projects ----
  const projects = [
    { id: "exampleapi", name: "Example API", health: "healthy", repos: 3, agents: ["nova", "echo", "sage"], openTasks: 4, accent: 265, lastActivity: "just now" },
    { id: "exampleapp", name: "Example App", health: "attention", repos: 2, agents: ["pixel", "echo", "vex"], openTasks: 3, accent: 200, lastActivity: "4m ago" },
    { id: "forge", name: "Forge Landing", health: "idle", repos: 1, agents: ["pixel"], openTasks: 1, accent: 150, lastActivity: "2d ago" },
    { id: "ledgerline", name: "LedgerLine", health: "healthy", repos: 2, agents: ["echo", "rook"], openTasks: 2, accent: 35, lastActivity: "1h ago" },
  ];

  // ---- Usage series (for dashboard chart) ----
  function series(n, base, jitter) {
    const out = []; let x = 7;
    for (let i = 0; i < n; i++) { x = (x * 9301 + 49297) % 233280; out.push(Math.max(0, base + (x / 233280 - 0.4) * jitter)); }
    return out;
  }
  const usage = {
    tokens30d: series(30, 42000, 60000),
    calls30d: series(30, 120, 200),
    cost30d: series(30, 3.4, 6),
  };

  // ---- Achievements ----
  const achievements = [
    { id: "a1", name: "First Mission", icon: "rocket", unlocked: true, desc: "Launched your first Conductor mission." },
    { id: "a2", name: "Green Board", icon: "check", unlocked: true, desc: "Cleared every task in Review." },
    { id: "a3", name: "Token Miser", icon: "bolt", unlocked: false, desc: "Finish a mission under 50k tokens." },
    { id: "a4", name: "Night Owl", icon: "clock", unlocked: true, desc: "Ran a job after midnight." },
    { id: "a5", name: "Swarm Master", icon: "swarm", unlocked: false, desc: "Run 5 agents at once." },
  ];

  const models = [
    "claude-cli-chat", "claude-cli-chat/fable", "claude-cli-chat/opus", "claude-cli-chat/sonnet", "claude-cli-chat/haiku",
    "codex-cli", "codex-cli/gpt-5.6-sol", "codex-cli/gpt-5.6-terra", "codex-cli/gpt-5.6-luna",
    "azure-openai/your-deployment", "openai-compatible/your-model", "openrouter/vendor/model",
    "openrouter/llama-3.1-70b", "gemini-cli",
  ];

  window.DATA = {
    agents, sessions, chatSeed, skills, mcpServers, memory, jobs,
    missions, fileTree, fileSample, termHistory, profiles, services, logLines, projects,
    usage, achievements, models,
    gateway: { version: "v0.16.0", activeRuns: 2, pulse: "just now" },
  };
})();
