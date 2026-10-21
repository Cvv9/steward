#!/usr/bin/env node

const baseUrl = String(process.env.PROJECT_INTELLIGENCE_URL || "http://project-intelligence:8793").replace(/\/$/, "");
const token = process.env.PROJECT_INTELLIGENCE_READ_TOKEN || "";

function usage() {
  console.error("Usage: project-knowledge projects | sources | source <source-id> | all <query...> | architecture [environment] [project] | portfolio <query...> | dependencies | freshness <owner/repo> | search <owner/repo> [sha] <query...> | context <owner/repo> <sha> <task...> | drift <owner/repo> [sha]");
  process.exit(2);
}

if (!token) throw new Error("PROJECT_INTELLIGENCE_READ_TOKEN is not configured");
const [command, repository, ...rest] = process.argv.slice(2);
if (!command) usage();

const callText = async (name, args = {}) => {
  const response = await fetch(`${baseUrl}/integrations/project-intelligence/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Knowledge request failed with HTTP ${response.status}`);
  const payload = await response.json();
  const result = payload?.result;
  if (result?.isError) throw new Error(result.content?.[0]?.text || "Knowledge tool failed");
  return result?.content?.[0]?.text || JSON.stringify(payload, null, 2);
};

const call = async (name, args = {}) => console.log(await callText(name, args));
const callJson = async (name, args = {}) => JSON.parse(await callText(name, args));

if (command === "projects") {
  const all = [];
  let cursor;
  do {
    const page = await callJson("knowledge_list_projects", { limit: 100, cursor });
    all.push(...page.projects);
    cursor = page.next_cursor;
  } while (cursor !== null);
  console.log(JSON.stringify(all, null, 2));
}
else if (command === "sources") await call("knowledge_list_sources");
else if (command === "source" && repository) await call("knowledge_get_source_freshness", { source_id: repository });
else if (command === "all" && [repository, ...rest].filter(Boolean).length) await call("knowledge_search_all", { query: [repository, ...rest].join(" ") });
else if (command === "architecture") await call("knowledge_get_architecture", { ...(repository ? { environment: repository } : {}), ...(rest.length ? { project: rest.join(" ") } : {}) });
else if (command === "portfolio" && [repository, ...rest].filter(Boolean).length) await call("knowledge_search_portfolio", { query: [repository, ...rest].join(" ") });
else if (command === "dependencies") await call("knowledge_find_cross_project_dependencies");
else if (command === "freshness" && repository) await call("knowledge_get_freshness", { repository });
else if (command === "search" && repository && rest.length) {
  const hasSha = /^[a-f0-9]{40}$/i.test(rest[0]);
  await call("knowledge_search", { repository, ...(hasSha ? { commit_sha: rest.shift() } : {}), query: rest.join(" ") });
} else if (command === "context" && repository && /^[a-f0-9]{40}$/i.test(rest[0]) && rest.length > 1) {
  await call("knowledge_get_task_context", { repository, commit_sha: rest.shift(), task: rest.join(" ") });
} else if (command === "drift" && repository) await call("knowledge_list_documentation_drift", { repository, ...(rest[0] ? { commit_sha: rest[0] } : {}) });
else usage();
