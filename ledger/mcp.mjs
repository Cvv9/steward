// Hand-rolled JSON-RPC MCP surface for the ledger, mirroring the shape of
// project-intelligence/mcp.mjs exactly (initialize / tools/list / tools/call,
// text() envelope). All three tools are read-scoped.

function text(value, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

const tools = [
  {
    name: "ledger_lookup",
    description: "Look up any ledger id (ticket:<owner/repo>#N, task:<STW-id>, finding:<fingerprint>, project:<slug>, incident:<id>, pr:<owner/repo>#N, buzz_thread:<event-id>) and return its 2-hop neighborhood.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 3 } }, required: ["id"], additionalProperties: false },
  },
  {
    name: "ledger_project",
    description: "Return everything ever linked to a project: tickets, tasks, findings, audit runs, PRs, Buzz threads.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"], additionalProperties: false },
  },
  {
    name: "ledger_recurrences",
    description: "Return all tickets that have carried this audit-finding fingerprint, newest first.",
    inputSchema: { type: "object", properties: { fingerprint: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["fingerprint"], additionalProperties: false },
  },
  {
    name: "work_list",
    description: "List normalized joined work records across GitHub, Steward, pull requests, Buzz, and Forge. This tool is read-only.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1, maxLength: 100 },
        phase: { type: "string", enum: ["triage", "ready", "executing", "awaiting_approval", "reviewing", "verified", "blocked", "cancel_pending", "drifted", "closed"] },
        attention: { type: "boolean" },
        active: { type: "boolean", description: "True excludes only terminal closed history; cancel_pending work remains active." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 2048 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "work_get",
    description: "Get one normalized work record by ticket:<owner/repo>#N, owner/repo#N, or task:<STW-id>. This tool is read-only.",
    inputSchema: { type: "object", properties: { ref: { type: "string", minLength: 3, maxLength: 500 } }, required: ["ref"], additionalProperties: false },
  },
  {
    name: "work_reconcile_status",
    description: "Return Work Projection freshness, phase counts, drift counts, and attention totals without item contents.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

// `api` exposes the current graph read model: lookup(id), project(slug),
// recurrences(fingerprint). `credential` carries the matched token scopes.
export async function handleMcp(api, payload, credential) {
  const id = payload?.id ?? null;
  if (payload?.method === "initialize") return { jsonrpc: "2.0", id, result: { protocolVersion: payload?.params?.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "steward-ledger", version: "0.1.0" } } };
  if (payload?.method === "notifications/initialized") return null;
  if (payload?.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (payload?.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: credential.scopes.includes("read") ? tools : [] } };
  if (payload?.method !== "tools/call") return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  const name = payload?.params?.name;
  const args = payload?.params?.arguments || {};
  try {
    if (!credential.scopes.includes("read")) throw Object.assign(new Error("read scope is required"), { statusCode: 403 });
    let result;
    if (name === "ledger_lookup") {
      result = api.lookup(String(args.id || ""));
      if (!result) throw Object.assign(new Error(`ledger id ${args.id} was not found`), { statusCode: 404 });
    } else if (name === "ledger_project") {
      result = api.project(String(args.slug || ""));
      if (!result) throw Object.assign(new Error(`project ${args.slug} is not in the registry`), { statusCode: 404 });
    } else if (name === "ledger_recurrences") {
      result = api.recurrences(String(args.fingerprint || ""));
    } else if (name === "work_list") {
      result = api.workList({
        ...(args.project !== undefined ? { project: String(args.project) } : {}),
        ...(args.phase !== undefined ? { phase: String(args.phase) } : {}),
        ...(args.attention !== undefined ? { attention: args.attention } : {}),
        ...(args.active !== undefined ? { active: args.active } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor !== undefined ? { cursor: String(args.cursor) } : {}),
      });
    } else if (name === "work_get") {
      const ref = String(args.ref || "");
      if (ref.length < 3 || ref.length > 500) throw Object.assign(new Error("work ref must be 3 to 500 characters"), { statusCode: 400 });
      result = api.workGet(ref);
      if (!result) throw Object.assign(new Error(`work item ${ref} was not found`), { statusCode: 404 });
    } else if (name === "work_reconcile_status") {
      result = api.workStatus();
    } else {
      throw Object.assign(new Error(`unknown tool ${name}`), { statusCode: 404 });
    }
    return { jsonrpc: "2.0", id, result: text(result) };
  } catch (error) {
    return { jsonrpc: "2.0", id, result: text({ error: error.message }, true) };
  }
}
