import { createHash } from "node:crypto";

const LOOP_LABELS = new Set([
  "loop:triage",
  "loop:ready",
  "loop:in-progress",
  "loop:in-review",
  "loop:verified",
  "loop:blocked",
]);

const ACTIVE_TASK_STATUSES = new Set([
  "queued",
  "preparing",
  "running",
  "publishing",
  "awaiting_approval",
]);

const PHASES = new Set([
  "triage",
  "ready",
  "executing",
  "awaiting_approval",
  "reviewing",
  "verified",
  "blocked",
  "cancel_pending",
  "drifted",
  "closed",
]);

const FORGE_LANES = {
  triage: "triage",
  ready: "todo",
  executing: "blocked",
  awaiting_approval: "blocked",
  reviewing: "blocked",
  verified: "done",
  blocked: "blocked",
  cancel_pending: "blocked",
  drifted: "blocked",
  closed: "done",
};

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function taskId(node) {
  return String(node?.data?.id || node?.label || node?.id?.replace(/^task:/, "") || "");
}

function taskSummary(node) {
  if (!node) return null;
  return {
    id: taskId(node),
    status: String(node.data?.status || "unknown"),
    mode: String(node.data?.mode || "fix"),
    repositories: Array.isArray(node.data?.repositories) ? [...node.data.repositories].sort() : [],
    approval: node.data?.approval || null,
    createdAt: node.data?.createdAt || null,
  };
}

function pullRequestSummary(node) {
  if (!node) return null;
  const match = /#(\d+)$/.exec(node.id || node.label || "");
  return {
    repo: String(node.id || "").replace(/^pr:/, "").replace(/#\d+$/, ""),
    number: match ? Number(match[1]) : null,
    title: node.data?.title || "",
    state: node.data?.state || "unknown",
    url: node.data?.url || "",
  };
}

function claimFor(claims, ticketNode) {
  const raw = ticketNode.id.replace(/^ticket:/, "");
  return claims?.[raw] || claims?.[ticketNode.id] || null;
}

function mappingFor(mappings, ticketNode) {
  const raw = ticketNode.id.replace(/^ticket:/, "");
  return mappings?.[raw] || mappings?.[ticketNode.id] || null;
}

function linkedNodes(graph, ticketId, type) {
  const ids = new Set();
  for (const edge of graph.edges || []) {
    if (edge.from === ticketId && edge.type === type) ids.add(edge.to);
    if (edge.to === ticketId && edge.type === type) ids.add(edge.from);
  }
  const byId = new Map((graph.nodes || []).map((node) => [node.id, node]));
  return [...ids].map((id) => byId.get(id)).filter(Boolean);
}

function buzzThreadFor(graph, tasks) {
  const taskIds = new Set(tasks.map((node) => node.id));
  const byId = new Map((graph.nodes || []).map((node) => [node.id, node]));
  for (const edge of graph.edges || []) {
    if (edge.type !== "discussed_in") continue;
    const other = taskIds.has(edge.from) ? edge.to : taskIds.has(edge.to) ? edge.from : null;
    const node = other ? byId.get(other) : null;
    if (node?.type === "buzz_thread") return node.data?.rootEventId || node.id.replace(/^buzz_thread:/, "");
  }
  return null;
}

function sourceDrift(sourceStatus) {
  const drift = [];
  for (const [source, status] of Object.entries(sourceStatus || {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (status?.available === false) {
      drift.push({ code: "source_unavailable", detail: `${source}: ${status.error || "unavailable"}` });
    } else if (status?.stale === true) {
      drift.push({ code: "source_stale", detail: `${source}: stale` });
    }
  }
  return drift;
}

function deriveBasePhase({ issueState, loopLabel, implementationTasks, qaTasks }) {
  const active = [...implementationTasks, ...qaTasks].filter((node) => ACTIVE_TASK_STATUSES.has(String(node.data?.status || "")));
  if (issueState === "closed") return active.length ? "cancel_pending" : "closed";
  if (loopLabel === "loop:blocked") return "blocked";
  if (active.some((node) => node.data?.status === "awaiting_approval")) return "awaiting_approval";
  if (loopLabel === "loop:in-review" || qaTasks.some((node) => ACTIVE_TASK_STATUSES.has(String(node.data?.status || "")))) return "reviewing";
  if (loopLabel === "loop:in-progress" || implementationTasks.some((node) => ACTIVE_TASK_STATUSES.has(String(node.data?.status || "")))) return "executing";
  if (loopLabel === "loop:verified") return "verified";
  if (loopLabel === "loop:ready") return "ready";
  return "triage";
}

function lifecycleRepositories(registry) {
  if (!registry) return null;
  const repos = new Set();
  for (const project of Object.values(registry.projects || {})) {
    for (const repo of Array.isArray(project?.repos) ? project.repos : []) repos.add(String(repo).toLowerCase());
  }
  return repos;
}

function ticketRepository(ticketNode) {
  return String(ticketNode?.id || "").replace(/^ticket:/, "").replace(/#\d+$/, "").toLowerCase();
}

function normalizeSourceStatus(sourceStatus) {
  return Object.fromEntries(Object.entries(sourceStatus || {}).sort(([a], [b]) => a.localeCompare(b)).map(([source, status]) => [source, {
    observedAt: status?.observedAt || null,
    stale: status?.stale === true,
    available: status?.available !== false,
    ...(status?.error ? { error: String(status.error) } : {}),
  }]));
}

function buildItem({ graph, ticketNode, claims, forgeMappings, sourceStatus, observedAt }) {
  const labels = [...new Set(Array.isArray(ticketNode.data?.labels) ? ticketNode.data.labels.map(String) : [])].sort();
  const loopLabels = labels.filter((label) => LOOP_LABELS.has(label));
  const projectLabels = labels.filter((label) => label.startsWith("project:"));
  const claim = claimFor(claims, ticketNode);
  const mapping = mappingFor(forgeMappings, ticketNode);
  const linkedTasks = linkedNodes(graph, ticketNode.id, "dispatched_as").filter((node) => node.type === "task");
  const implId = String(claim?.taskId || "");
  const qaId = String(claim?.qaTaskId || "");
  const implementationTasks = linkedTasks.filter((node) => taskId(node) === implId || (!qaId || taskId(node) !== qaId) && node.data?.mode !== "triage");
  const qaTasks = linkedTasks.filter((node) => taskId(node) === qaId || node.data?.mode === "triage");
  const activeImpl = implementationTasks.filter((node) => ACTIVE_TASK_STATUSES.has(String(node.data?.status || "")));
  const activeQa = qaTasks.filter((node) => ACTIVE_TASK_STATUSES.has(String(node.data?.status || "")));
  const historicalClosed = ticketNode.data?.state === "closed" && activeImpl.length === 0 && activeQa.length === 0;
  const drift = [];

  if (loopLabels.length > 1) drift.push({ code: "multiple_loop_labels", detail: loopLabels.join(", ") });
  if (loopLabels.length === 0 && ticketNode.data?.state !== "closed") drift.push({ code: "missing_loop_label", detail: "expected exactly one loop label" });
  if (projectLabels.length !== 1 && !historicalClosed) drift.push({ code: "missing_project_label", detail: projectLabels.length ? `expected one project label, found ${projectLabels.length}` : "no project label" });
  if (activeImpl.length > 1) drift.push({ code: "multiple_active_implementation_tasks", detail: activeImpl.map(taskId).sort().join(", ") });
  if (activeQa.length > 1) drift.push({ code: "multiple_active_qa_tasks", detail: activeQa.map(taskId).sort().join(", ") });
  if (claim?.taskId && !linkedTasks.some((node) => taskId(node) === String(claim.taskId))) drift.push({ code: "claim_without_task", detail: `implementation ${claim.taskId}` });
  if (claim?.qaTaskId && !linkedTasks.some((node) => taskId(node) === String(claim.qaTaskId))) drift.push({ code: "claim_without_task", detail: `QA ${claim.qaTaskId}` });
  drift.push(...sourceDrift(sourceStatus));

  const prs = linkedNodes(graph, ticketNode.id, "fixed_by").filter((node) => node.type === "pr").sort((a, b) => String(b.id).localeCompare(String(a.id)));
  const basePhase = deriveBasePhase({ issueState: ticketNode.data?.state, loopLabel: loopLabels[0] || null, implementationTasks, qaTasks });
  if (ticketNode.data?.state === "closed" && [...activeImpl, ...activeQa].length) {
    drift.push({ code: "closed_issue_with_active_task", detail: [...activeImpl, ...activeQa].map(taskId).sort().join(", ") });
  }
  const phase = drift.some((entry) => !["closed_issue_with_active_task"].includes(entry.code)) ? "drifted" : basePhase;
  const expectedForgeLane = FORGE_LANES[phase];
  const forgeLane = mapping?.forgeLane || mapping?.status || null;
  if (!mapping && sourceStatus?.forge?.available === true && !historicalClosed) {
    drift.push({ code: "forge_card_missing", detail: "no Forge card mapping" });
  } else if (mapping?.taskId && (mapping?.forgeCardPresent === false || mapping?.taskMissing === true)) {
    drift.push({ code: "forge_card_missing", detail: `Forge card ${mapping.taskId} is not present` });
  } else if (forgeLane && String(forgeLane) !== expectedForgeLane) {
    drift.push({ code: "forge_lane_mismatch", detail: `expected ${expectedForgeLane}, found ${forgeLane}` });
  }
  const finalPhase = drift.some((entry) => !["closed_issue_with_active_task"].includes(entry.code)) ? "drifted" : phase;
  const implementationNode = activeImpl.length > 1 ? null : implementationTasks.find((node) => taskId(node) === implId) || activeImpl[0] || implementationTasks[0] || null;
  const qaNode = activeQa.length > 1 ? null : qaTasks.find((node) => taskId(node) === qaId) || activeQa[0] || qaTasks[0] || null;
  const canonicalRef = ticketNode.id.replace(/^ticket:/, "");
  const numberMatch = /#(\d+)$/.exec(canonicalRef);
  const repo = canonicalRef.replace(/#\d+$/, "");
  const freshness = normalizeSourceStatus(sourceStatus);
  const authority = {
    canonical: { repo, number: numberMatch ? Number(numberMatch[1]) : null, state: ticketNode.data?.state || "open", labels, updatedAt: ticketNode.data?.updatedAt || null },
    claim: claim || null,
    tasks: linkedTasks.map(taskSummary).sort((a, b) => a.id.localeCompare(b.id)),
    pullRequests: prs.map(pullRequestSummary),
    buzzRootEventId: buzzThreadFor(graph, linkedTasks),
    forge: mapping || null,
    sources: Object.fromEntries(Object.entries(freshness).map(([key, value]) => [key, { available: value.available, stale: value.stale, error: value.error || null }])),
  };
  const selectedTasks = [taskSummary(implementationNode), taskSummary(qaNode)].filter(Boolean);
  const eligibleActions = [];
  const requiredSourcesFresh = ["github", "steward"].every((source) => freshness[source]?.available !== false && freshness[source]?.stale !== true && freshness[source]);
  if (requiredSourcesFresh && finalPhase !== "drifted") {
    if (ticketNode.data?.state !== "closed" && ["triage", "ready"].includes(finalPhase) && !selectedTasks.some((entry) => ACTIVE_TASK_STATUSES.has(entry.status))) eligibleActions.push({ action: "submit", taskId: null });
    for (const selected of selectedTasks) {
      if (selected.status === "awaiting_approval") eligibleActions.push({ action: "approve", taskId: selected.id }, { action: "deny", taskId: selected.id });
      if (ACTIVE_TASK_STATUSES.has(selected.status)) eligibleActions.push({ action: "steer", taskId: selected.id }, { action: "cancel", taskId: selected.id });
    }
  }

  return {
    key: ticketNode.id,
    projectionVersion: digest(authority),
    observedAt,
    project: projectLabels.length === 1 ? projectLabels[0].slice("project:".length) : null,
    canonical: {
      repo,
      number: numberMatch ? Number(numberMatch[1]) : null,
      title: ticketNode.data?.title || ticketNode.label || canonicalRef,
      url: ticketNode.data?.url || `https://github.com/${canonicalRef.replace("#", "/issues/")}`,
      state: ticketNode.data?.state === "closed" ? "closed" : "open",
      labels,
      updatedAt: ticketNode.data?.updatedAt || null,
    },
    execution: {
      implementationTask: taskSummary(implementationNode),
      qaTask: taskSummary(qaNode),
      attempt: Number.isInteger(claim?.attempt) ? claim.attempt : null,
      claimPhase: claim?.phase || null,
    },
    delivery: { pullRequest: pullRequestSummary(prs[0]) },
    conversation: { buzzRootEventId: authority.buzzRootEventId },
    view: {
      forgeCardId: mapping?.taskId == null ? null : String(mapping.taskId),
      forgeLane,
      expectedForgeLane,
    },
    derived: {
      phase: finalPhase,
      requiresAttention: ["awaiting_approval", "blocked", "cancel_pending", "drifted"].includes(finalPhase),
      drift,
      freshness,
      eligibleActions,
    },
  };
}

export function buildWorkProjection({ graph = { nodes: [], edges: [] }, claims = {}, forgeMappings = {}, sourceStatus = {}, registry = null, observedAt = new Date().toISOString() } = {}) {
  const allowedRepositories = lifecycleRepositories(registry);
  const items = (graph.nodes || [])
    .filter((node) => node?.type === "ticket" && (!allowedRepositories || allowedRepositories.has(ticketRepository(node))))
    .map((ticketNode) => buildItem({ graph, ticketNode, claims, forgeMappings, sourceStatus, observedAt }))
    .sort((a, b) => String(b.canonical.updatedAt || "").localeCompare(String(a.canonical.updatedAt || "")) || a.key.localeCompare(b.key));
  const version = digest(items.map((item) => [item.key, item.projectionVersion]));
  return { version, observedAt, sourceStatus: normalizeSourceStatus(sourceStatus), items };
}

function encodeCursor(version, offset) {
  return Buffer.from(JSON.stringify({ version, offset }), "utf8").toString("base64url");
}

function decodeCursor(cursor, version) {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (parsed.version !== version || !Number.isInteger(parsed.offset) || parsed.offset < 0) throw new Error("invalid");
    return parsed.offset;
  } catch {
    throw Object.assign(new Error("invalid or expired cursor"), { statusCode: 400 });
  }
}

export function listWorkItems(projection, { project, phase, attention, active, limit = 50, cursor } = {}) {
  const boundedLimit = Number(limit);
  if (!Number.isInteger(boundedLimit) || boundedLimit < 1 || boundedLimit > 100) throw Object.assign(new Error("limit must be an integer from 1 to 100"), { statusCode: 400 });
  if (phase && !PHASES.has(String(phase))) throw Object.assign(new Error("invalid phase"), { statusCode: 400 });
  if (attention !== undefined && typeof attention !== "boolean") throw Object.assign(new Error("attention must be boolean"), { statusCode: 400 });
  if (active !== undefined && typeof active !== "boolean") throw Object.assign(new Error("active must be boolean"), { statusCode: 400 });
  const filtered = (projection?.items || []).filter((item) =>
    (!project || item.project === project)
    && (!phase || item.derived.phase === phase)
    && (attention === undefined || item.derived.requiresAttention === attention)
    && (active === undefined || (item.derived.phase !== "closed") === active));
  const offset = decodeCursor(cursor, projection.version);
  const items = filtered.slice(offset, offset + boundedLimit);
  const nextOffset = offset + items.length;
  return { items, nextCursor: nextOffset < filtered.length ? encodeCursor(projection.version, nextOffset) : null, total: filtered.length, projectionVersion: projection.version };
}

export function getWorkItem(projection, ref) {
  const value = String(ref || "");
  if (value.startsWith("task:")) {
    const id = value.slice("task:".length);
    return (projection?.items || []).find((item) => item.execution.implementationTask?.id === id || item.execution.qaTask?.id === id) || null;
  }
  const key = value.startsWith("ticket:") ? value : `ticket:${value}`;
  return (projection?.items || []).find((item) => item.key === key) || null;
}

export function summarizeWorkProjection(projection) {
  const phases = {};
  const drift = {};
  let requiresAttention = 0;
  const active = [];
  const pendingApproval = [];
  for (const item of projection?.items || []) {
    phases[item.derived.phase] = (phases[item.derived.phase] || 0) + 1;
    if (item.derived.requiresAttention) requiresAttention += 1;
    const since = item.execution?.implementationTask?.createdAt || item.execution?.qaTask?.createdAt || item.canonical?.updatedAt || null;
    if (["executing", "awaiting_approval", "reviewing", "blocked", "cancel_pending", "drifted"].includes(item.derived.phase)) active.push({ key: item.key, since });
    if (item.derived.phase === "awaiting_approval") pendingApproval.push({ key: item.key, taskId: item.execution?.implementationTask?.id || item.execution?.qaTask?.id || null, since });
    for (const entry of item.derived.drift) drift[entry.code] = (drift[entry.code] || 0) + 1;
  }
  return {
    projectionVersion: projection?.version || digest([]),
    observedAt: projection?.observedAt || null,
    total: (projection?.items || []).length,
    phases: Object.fromEntries(Object.entries(phases).sort(([a], [b]) => a.localeCompare(b))),
    drift: Object.fromEntries(Object.entries(drift).sort(([a], [b]) => a.localeCompare(b))),
    requiresAttention,
    oldestActive: active.sort((a, b) => String(a.since || "").localeCompare(String(b.since || "")))[0] || null,
    oldestPendingApproval: pendingApproval.sort((a, b) => String(a.since || "").localeCompare(String(b.since || "")))[0] || null,
    sources: projection?.sourceStatus || {},
  };
}
