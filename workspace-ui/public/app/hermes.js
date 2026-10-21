// Hermes backend client (window.HERMES).
// All calls are same-origin to /api/* (and /v1/*); workspace-ui/server.mjs proxies
// them to the Hermes workspace BFF (port 3000), which fronts the gateway (8642) +
// dashboard (9119) and injects upstream auth. Functions throw on non-OK so pages
// can try/catch and fall back to design data (window.DATA) when offline.
(function () {
  async function req(path, opts = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      ...opts,
      headers: { "content-type": "application/json", ...(opts.headers || {}) },
    });
    if (!res.ok) {
      let msg;
      try { msg = (await res.json()).error; } catch { /* ignore */ }
      const e = new Error(msg || `${res.status} ${path}`);
      e.status = res.status;
      throw e;
    }
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return res.json();
    if (path.startsWith("/api/") || path.startsWith("/dash/api/")) {
      const e = new Error(`Expected JSON from ${path}, received ${ct || "an unknown content type"}`);
      e.status = 502;
      throw e;
    }
    return res.text();
  }

  let _status = null;
  let _online = null; // null=unknown, true/false after probe

  async function probe() {
    try { _status = await req("/api/gateway-status"); _online = true; }
    catch { _status = null; _online = false; }
    return _online;
  }
  const isOnline = () => _online;

  // ---- SSE chat: POST /api/send-stream -> event-stream ----
  // handlers: { started, chunk, thinking, tool, artifact, message, done, error, heartbeat, hb_signal, any(ev,data), end }
  async function sendStream(payload, handlers = {}) {
    const ctrl = new AbortController();
    const res = await fetch("/api/send-stream", {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      let msg; try { msg = (await res.json()).error; } catch { /* */ }
      throw new Error(msg || `send-stream ${res.status}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!frame.trim() || frame.startsWith(":")) continue;
            let ev = "message", data = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) ev = line.slice(6).trim();
              // Per the SSE spec: strip ONE leading space, join multi-line
              // data with \n — trimming ate whitespace inside frames.
              else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).replace(/^ /, "");
            }
            let parsed; try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = { raw: data }; }
            handlers[ev] && handlers[ev](parsed);
            handlers.any && handlers.any(ev, parsed);
          }
        }
        handlers.end && handlers.end();
      } catch (err) {
        if (err.name !== "AbortError") handlers.error && handlers.error({ message: err.message });
      }
    })();
    return { abort: () => ctrl.abort() };
  }

  const q = (o) => Object.entries(o).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");

  // New Hermes Workspace releases keep native tasks under /api/hermes-tasks,
  // while older/imported Claude task boards use /api/claude-tasks. Probe both
  // once and follow the upstream UI's selection rule so one broken legacy
  // backend cannot take the whole Kanban board offline.
  let _taskBasePromise = null;
  async function taskCount(base) {
    try {
      const data = await req(`${base}?include_done=true`);
      return { ok: true, count: Array.isArray(data?.tasks) ? data.tasks.length : (Array.isArray(data) ? data.length : 0) };
    } catch {
      return { ok: false, count: 0 };
    }
  }
  function taskBase() {
    if (!_taskBasePromise) {
      _taskBasePromise = Promise.all([taskCount("/api/hermes-tasks"), taskCount("/api/claude-tasks")])
        .then(([hermes, claude]) => {
          if (hermes.ok && (!claude.ok || hermes.count > 0 && hermes.count >= claude.count)) return "/api/hermes-tasks";
          if (claude.ok) return "/api/claude-tasks";
          throw new Error("Both Hermes task backends are unavailable");
        })
        .catch((error) => { _taskBasePromise = null; throw error; });
    }
    return _taskBasePromise;
  }

  window.HERMES = {
    req, probe, isOnline,
    get status() { return _status; },

    // status / connection / dashboard
    gatewayStatus: () => req("/api/gateway-status"),
    incidentHubOverview: () => req("/api/incident-hub/overview"),
    intelligenceOverview: () => req("/api/project-intelligence/overview"),
    intelligenceQuery: (body, opts = {}) => req("/api/project-intelligence/query", { ...opts, method: "POST", body: JSON.stringify(body) }),
    intelligenceArchitecture: (body = {}, opts = {}) => req("/api/project-intelligence/architecture", { ...opts, method: "POST", body: JSON.stringify(body) }),
    intelligenceDrift: (body = {}, opts = {}) => req("/api/project-intelligence/drift", { ...opts, method: "POST", body: JSON.stringify(body) }),
    intelligenceSources: () => req("/api/project-intelligence/sources"),
    intelligenceSource: (sourceId) => req(`/api/project-intelligence/sources/${encodeURIComponent(sourceId)}`),
    intelligenceRepositories: () => req("/api/project-intelligence/repositories"),
    gatewayReprobe: () => req("/api/gateway-reprobe", { method: "POST" }),
    connectionStatus: () => req("/api/connection-status"),
    connectionSettings: () => req("/api/connection-settings"),
    setConnection: (body) => req("/api/connection-settings", { method: "PUT", body: JSON.stringify(body) }),
    dashboardOverview: (days = 30, opts = {}) => req(`/api/dashboard/overview?${q({ days, achievements: opts.achievements || 5, logs: opts.logs || 24 })}`),
    systemMetrics: () => req("/api/system-metrics"),

    // sessions / chat history / control
    // Session metadata is owned by the Hermes Agent dashboard. The workspace
    // BFF has a similarly named chat route that rejects list requests.
    listSessions: (limit = 200, offset = 0) => req(`/dash/api/sessions?${q({ limit, offset, order: "recent" })}`),
    createSession: (body) => req("/api/sessions", { method: "POST", body: JSON.stringify(body || {}) }),
    sessionHistory: (sessionKey, limit = 50) => req(`/api/history?${q({ sessionKey, limit })}`),
    sessionMessages: (id) => req(`/dash/api/sessions/${encodeURIComponent(id)}/messages`),
    renameSession: (id, title) => req(`/dash/api/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
    sendStream,
    agentSteer: (sessionKey, message) => req("/api/agent-steer", { method: "POST", body: JSON.stringify({ sessionKey, message }) }),
    agentPause: (sessionKey, pause) => req("/api/agent-pause", { method: "POST", body: JSON.stringify({ sessionKey, pause }) }),
    agentKill: (sessionKey) => req("/api/agent-kill", { method: "POST", body: JSON.stringify({ sessionKey }) }),
    cliAgents: () => req("/api/cli-agents"),

    // models / config (gateway/providers)
    listModels: () => req("/api/models"),
    gatewayModels: () => req("/api/ops/models"),
    modelInfo: () => req("/api/model/info"),
    claudeConfig: () => req("/api/claude-config"),
    patchClaudeConfig: (body) => req("/api/claude-config", { method: "PATCH", body: JSON.stringify(body) }),
    configGet: () => req("/api/config-get"),
    configPatch: (path, value) => req("/api/config-patch", { method: "POST", body: JSON.stringify({ path, value }) }),

    // ════════════════════════════════════════════════════════════════════
    // Dashboard config plane (Hermes Agent :9119, via the auth-gated /dash/*
    // proxy). The BFF does NOT expose any of these — they only live on the
    // agent's FastAPI server. See workspace-ui/server.mjs.
    // ════════════════════════════════════════════════════════════════════

    // ── Models ──
    modelOptions: () => req("/dash/api/model/options"),          // { providers:[{slug,name,models,pricing,...}], model, provider }
    modelAuxiliary: () => req("/dash/api/model/auxiliary"),      // { tasks:[{task,provider,model,base_url}], main:{provider,model} }
    modelRecommended: () => req("/dash/api/model/recommended-default"),
    // POST /api/model/set — scope "main" | "auxiliary"; returns {ok} or {confirm_required, confirm_message}
    setModel: (body) => req("/dash/api/model/set", { method: "POST", body: JSON.stringify(body) }),
    resetAuxModels: () => req("/dash/api/model/set", { method: "POST", body: JSON.stringify({ scope: "auxiliary", task: "__reset__", provider: "auto", model: "" }) }),
    analyticsModels: (days = 30) => req(`/dash/api/analytics/models?${q({ days })}`),
    analyticsUsage: (days = 30) => req(`/dash/api/analytics/usage?${q({ days })}`),

    // ── Full config (schema-driven Configuration page) ──
    dashConfig: () => req("/dash/api/config"),                   // full normalized config object
    dashConfigSchema: () => req("/dash/api/config/schema"),      // { fields:{ "dotted.path":{type,description,category,options?} }, category_order:[] }
    dashConfigDefaults: () => req("/dash/api/config/defaults"),
    // PUT /api/config — body is { config: <full normalized config object> }; unedited keys are preserved.
    dashConfigUpdate: (config) => req("/dash/api/config", { method: "PUT", body: JSON.stringify({ config }) }),

    // ── Logs ── ?file=agent|errors|gateway|gui|desktop -> { file, lines:[] }
    logs: (opts = {}) => req(`/dash/api/logs?${q({ file: opts.file || "agent", lines: opts.lines || 200, level: opts.level || "", component: opts.component || "", search: opts.search || "" })}`),

    // ── System / status / gateway / ops ──
    dashStatus: () => req("/dash/api/status"),                   // { version, gateway_running, gateway_state, gateway_platforms, config_version, ... }
    systemStats: () => req("/dash/api/system/stats"),            // { os, arch, hostname, cpu_count, memory:{...}, hermes_version, ... }
    sessionsStats: () => req("/dash/api/sessions/stats"),        // { total, active_store, archived, messages, by_source }
    gatewayRestart: () => req("/dash/api/gateway/restart", { method: "POST" }),
    gatewayStart: () => req("/dash/api/gateway/start", { method: "POST" }),
    gatewayStop: () => req("/dash/api/gateway/stop", { method: "POST" }),
    opsDoctor: () => req("/dash/api/ops/doctor", { method: "POST" }),
    opsSecurityAudit: () => req("/dash/api/ops/security-audit", { method: "POST" }),
    opsDump: () => req("/dash/api/ops/dump", { method: "POST" }),
    updateCheck: () => req("/dash/api/hermes/update/check"),

    // ── Webhooks ── { enabled, base_url, subscriptions:[] }
    webhooks: () => req("/dash/api/webhooks"),
    webhookCreate: (body) => req("/dash/api/webhooks", { method: "POST", body: JSON.stringify(body) }), // { name, description?, events:[], prompt?, skills:[], deliver }
    webhookDelete: (name) => req(`/dash/api/webhooks/${encodeURIComponent(name)}`, { method: "DELETE" }),
    webhookToggle: (name, enabled) => req(`/dash/api/webhooks/${encodeURIComponent(name)}/enabled`, { method: "PUT", body: JSON.stringify({ enabled }) }),
    webhooksEnable: () => req("/dash/api/webhooks/enable", { method: "POST" }),

    // ── Pairing ── { pending:[], approved:[] }
    pairing: () => req("/dash/api/pairing"),
    pairingApprove: (platform, code) => req("/dash/api/pairing/approve", { method: "POST", body: JSON.stringify({ platform, code }) }),
    pairingRevoke: (platform, user_id) => req("/dash/api/pairing/revoke", { method: "POST", body: JSON.stringify({ platform, user_id }) }),
    pairingClearPending: () => req("/dash/api/pairing/clear-pending", { method: "POST" }),

    // ── Env vars / API keys / credential pool ──
    envVars: () => req("/dash/api/env"),                         // { VAR:{is_set, redacted_value, description, url, category, is_password, advanced, channel_managed} }
    envSet: (key, value, api_key = "") => req("/dash/api/env", { method: "PUT", body: JSON.stringify({ key, value, api_key }) }),
    envDelete: (key) => req("/dash/api/env", { method: "DELETE", body: JSON.stringify({ key }) }),
    envReveal: (key) => req("/dash/api/env/reveal", { method: "POST", body: JSON.stringify({ key }) }),
    credentialsPool: () => req("/dash/api/credentials/pool"),    // { providers:[{provider, entries:[{index,id,label,source,...}]}] }
    providersOAuth: () => req("/dash/api/providers/oauth"),      // { providers:[{id,name,flow,status:{logged_in,...}}] }

    // ── Messaging platforms (Telegram/Discord/Slack/...) ──
    messagingPlatforms: () => req("/dash/api/messaging/platforms"), // { platforms:[{id,name,enabled,configured,state,env_vars:[{key,required,is_set,...}]}] }
    messagingUpdate: (id, body) => req(`/dash/api/messaging/platforms/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }), // { enabled?, env:{}, clear_env:[] }
    messagingTest: (id) => req(`/dash/api/messaging/platforms/${encodeURIComponent(id)}/test`, { method: "POST" }),

    // ── Curator (memory/skills maintenance) ──
    curator: () => req("/dash/api/curator"),                     // { enabled, paused, interval_hours, last_run_at, ... }
    curatorRun: () => req("/dash/api/curator/run", { method: "POST" }),
    curatorPaused: (paused) => req("/dash/api/curator/paused", { method: "PUT", body: JSON.stringify({ paused }) }),

    // operations agents = profiles
    listProfiles: () => req("/api/profiles/list"),
    createProfile: (body) => req("/api/profiles/create", { method: "POST", body: JSON.stringify(body) }),
    updateProfile: (name, patch) => req("/api/profiles/update", { method: "POST", body: JSON.stringify({ name, patch }) }),
    deleteProfile: (name) => req("/api/profiles/delete", { method: "POST", body: JSON.stringify({ name }) }),

    // jobs / cron
    listJobs: () => req("/api/claude-jobs"),
    runJob: (id) => req(`/api/claude-jobs/${encodeURIComponent(id)}?action=run`, { method: "POST" }),
    toggleJob: (id, enabled) => req(`/api/claude-jobs/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ enabled }) }),

    // tasks / kanban
    listTasks: async (filters = {}) => req(`${await taskBase()}${Object.keys(filters).length ? `?${q(filters)}` : ""}`),
    createTask: async (body) => req(await taskBase(), { method: "POST", body: JSON.stringify(body) }),
    updateTask: async (id, patch) => req(`${await taskBase()}/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),

    // joined Work Projection (credentials remain in workspace-ui/server.mjs)
    workItems: (filters = {}) => req(`/api/work/items${Object.keys(filters).length ? `?${q(filters)}` : ""}`),
    workItem: (ref) => req(`/api/work/items/${encodeURIComponent(ref)}`),
    workStatus: () => req("/api/work/status"),
    workAction: (body) => req("/api/work/actions", { method: "POST", body: JSON.stringify(body) }),

    // knowledge
    memoryList: () => req("/api/memory/list"),
    memorySearch: (s) => req(`/api/memory/search?${q({ q: s })}`),
    listSkills: () => req("/dash/api/skills?tab=installed&limit=200&summary=search"),
    toggleSkill: (body) => req("/dash/api/skills/toggle", { method: "POST", body: JSON.stringify(body) }),
    listMcp: () => req("/api/mcp"),

    // conductor
    conductorMissions: () => req("/api/conductor/missions"),
    conductorMission: (missionId, lines = 400) => req(`/api/conductor-spawn?${q({ missionId, lines })}`),
    conductorSpawn: (body) => req("/api/conductor-spawn", { method: "POST", body: JSON.stringify(body) }),
    conductorStop: (body) => req("/api/conductor-stop", { method: "POST", body: JSON.stringify(body) }),

    // swarm / crew
    crewStatus: () => req("/api/crew-status"),
    swarmRoster: () => req("/api/swarm-roster"),
    swarmMissions: () => req("/api/swarm-missions?limit=50"),

    // files
    filesList: (path = "") => req(`/api/files?${q({ action: "list", path })}`),
    fileRead: (path) => req(`/api/files?${q({ action: "read", path })}`),

    // artifacts / outputs
    artifacts: (sessionId) => req(`/api/artifacts${sessionId ? `?${q({ sessionId })}` : ""}`),
  };
})();
