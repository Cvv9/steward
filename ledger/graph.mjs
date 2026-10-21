// Pure cross-reference graph for the Acme ticket loop ledger.
//
// This module is a rebuildable read model (spec §9): it turns crawled GitHub
// issues/PRs/comments, steward-control task records, and archived audit findings
// into a single { nodes, edges } graph that can be queried by id, by project,
// or by finding fingerprint. It performs NO I/O — all inputs are injected by the
// crawler — so every verdict is deterministic and unit-testable.
//
// Node data is always a small summary (title / status / labels / url) — never a
// full issue or comment body; bodies are only scanned for markers and refs.

// The hidden markers our producers stamp into issue bodies. Finding fingerprints
// are lowercase 64-char hex (audit-intake.mjs); incident hub incident ids match the
// incident-hub-poller marker grammar exactly.
const FINDING_MARKER = /<!--\s*audit-finding:([0-9a-f]{64})\s*-->/g;
const INCIDENT_MARKER = /<!--\s*incident-hub-incident:\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s*-->/g;

// Task-dispatch link comment left on an issue, e.g. "Steward task STW-20260814-ABCDEF12".
const TASK_COMMENT_RE = /Steward task (STW-\d{8}-[A-Z0-9]{8})/gi;

// PR body cross-references: "#123" (same repo) or "owner/repo#123" (cross repo).
const CROSS_REF_RE = /(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)/g;

// Node id namespaces. Every id is a stable string; callers pass these to lookup.
export const nodeId = {
  project: (slug) => `project:${slug}`,
  ticket: (repo, number) => `ticket:${repo}#${number}`,
  task: (id) => `task:${id}`,
  incident: (id) => `incident:${id}`,
  finding: (fingerprint) => `finding:${fingerprint}`,
  auditRun: (source, auditId, runAt) => `audit_run:${source}:${auditId}:${runAt}`,
  pr: (repo, number) => `pr:${repo}#${number}`,
  buzzThread: (rootEventId) => `buzz_thread:${rootEventId}`,
  policyDecision: (taskId, index) => `policy_decision:${taskId}:${index}`,
};

function labelNames(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map((label) => (typeof label === "string" ? label : label?.name))
    .filter(Boolean);
}

function parseMarkers(body, re) {
  const out = new Set();
  for (const match of String(body || "").matchAll(re)) out.add(match[1]);
  return [...out];
}

// https://github.com/<owner>/<repo>/issues/<n> -> { repo, number }, else null.
function parseGithubIssueRef(url) {
  try {
    const parsed = new URL(String(url || ""));
    if (parsed.hostname.toLowerCase() !== "github.com") return null;
    const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(parsed.pathname);
    if (!match) return null;
    return { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) };
  } catch {
    return null;
  }
}

export function buildGraph({ issues = [], comments = {}, tasks = [], findingsRuns = [] } = {}) {
  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();
  // fingerprint -> [ticket node id], for recurrence detection.
  const ticketsByFingerprint = new Map();
  // "owner/repo#n" -> ticket node id, for fixed_by cross-referencing.
  const ticketByRef = new Map();

  const upsertNode = (id, type, label, data = {}) => {
    const existing = nodes.get(id);
    if (!existing) {
      nodes.set(id, { id, type, label: String(label ?? id), data: { ...data } });
      return;
    }
    // A stub created by a referrer is upgraded when its authoritative source is
    // seen; a fuller data payload always wins over an empty one.
    if (existing.data && Object.keys(existing.data).length === 0 && Object.keys(data).length) {
      existing.data = { ...data };
      existing.type = type;
      existing.label = String(label ?? existing.label);
    }
  };

  const addEdge = (from, to, type) => {
    if (!from || !to || from === to) return;
    const key = `${from}\u0000${to}\u0000${type}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, type });
  };

  const ensureProject = (slug) => {
    if (!slug) return;
    upsertNode(nodeId.project(slug), "project", slug, { slug });
  };

  // 1. Audit runs and their findings (authoritative finding data).
  for (const run of findingsRuns) {
    if (!run || typeof run !== "object") continue;
    const runNodeId = nodeId.auditRun(run.source, run.audit_id, run.run_at);
    upsertNode(runNodeId, "audit_run", `${run.source}:${run.audit_id}`, {
      source: run.source,
      auditId: run.audit_id,
      runAt: run.run_at,
      findingCount: Array.isArray(run.findings) ? run.findings.length : 0,
    });
    for (const finding of Array.isArray(run.findings) ? run.findings : []) {
      if (!finding?.fingerprint) continue;
      const findingNodeId = nodeId.finding(finding.fingerprint);
      upsertNode(findingNodeId, "finding", finding.fingerprint, {
        fingerprint: finding.fingerprint,
        title: finding.title,
        severity: finding.severity,
        project: finding.project,
        repo: finding.repo,
      });
      ensureProject(finding.project);
      addEdge(findingNodeId, runNodeId, "created_from");
    }
  }

  // 2. Issues -> ticket / pr nodes, belongs_to and created_from edges.
  const pullRequests = [];
  for (const issue of issues) {
    if (!issue || typeof issue !== "object") continue;
    const repo = issue.repo;
    const number = issue.number;
    if (!repo || number == null) continue;
    const isPr = Boolean(issue.pull_request);
    const url = issue.html_url || issue.url || "";
    if (isPr) {
      const prNodeId = nodeId.pr(repo, number);
      upsertNode(prNodeId, "pr", `${repo}#${number}`, {
        title: issue.title,
        state: issue.state,
        url,
      });
      pullRequests.push({ repo, number, body: issue.body, nodeId: prNodeId });
      continue;
    }

    const ticketNodeId = nodeId.ticket(repo, number);
    const labels = labelNames(issue.labels);
    upsertNode(ticketNodeId, "ticket", `${repo}#${number}`, {
      title: issue.title,
      state: issue.state,
      labels,
      url,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
    });
    ticketByRef.set(`${repo}#${number}`.toLowerCase(), ticketNodeId);

    for (const label of labels) {
      if (label.startsWith("project:")) {
        const slug = label.slice("project:".length);
        ensureProject(slug);
        addEdge(ticketNodeId, nodeId.project(slug), "belongs_to");
      }
    }

    for (const fingerprint of parseMarkers(issue.body, FINDING_MARKER)) {
      const findingNodeId = nodeId.finding(fingerprint);
      upsertNode(findingNodeId, "finding", fingerprint, { fingerprint });
      addEdge(ticketNodeId, findingNodeId, "created_from");
      if (!ticketsByFingerprint.has(fingerprint)) ticketsByFingerprint.set(fingerprint, []);
      ticketsByFingerprint.get(fingerprint).push(ticketNodeId);
    }

    for (const incidentId of parseMarkers(issue.body, INCIDENT_MARKER)) {
      const incidentNodeId = nodeId.incident(incidentId);
      upsertNode(incidentNodeId, "incident", incidentId, { incidentId });
      addEdge(ticketNodeId, incidentNodeId, "created_from");
    }
  }

  // 3. Comments -> dispatched_as (ticket -> task) via link comments.
  for (const [ref, list] of Object.entries(comments || {})) {
    const ticketNodeId = nodeId.ticket(...splitRef(ref));
    for (const comment of Array.isArray(list) ? list : []) {
      for (const match of String(comment?.body || "").matchAll(TASK_COMMENT_RE)) {
        const taskNodeId = nodeId.task(match[1]);
        upsertNode(taskNodeId, "task", match[1], {});
        addEdge(ticketNodeId, taskNodeId, "dispatched_as");
      }
    }
  }

  // 4. Tasks -> authoritative task nodes, discussed_in, and record-based
  //    dispatched_as via the task's GitHub issue linkage.
  for (const task of tasks) {
    if (!task?.id) continue;
    const taskNodeId = nodeId.task(task.id);
    upsertNode(taskNodeId, "task", task.id, {
      id: task.id,
      status: task.status,
      mode: task.mode,
      repositories: Array.isArray(task.repositories) ? task.repositories : [],
      approval: task.approval || null,
      createdAt: task.createdAt,
    });

    const rootEventId = task.buzz?.rootEventId;
    if (rootEventId) {
      const buzzNodeId = nodeId.buzzThread(rootEventId);
      upsertNode(buzzNodeId, "buzz_thread", rootEventId, { rootEventId });
      addEdge(taskNodeId, buzzNodeId, "discussed_in");
    }

    const issueRef = parseGithubIssueRef(task.alert?.primaryUrl);
    if (issueRef) {
      const ticketNodeId = nodeId.ticket(issueRef.repo, issueRef.number);
      upsertNode(ticketNodeId, "ticket", `${issueRef.repo}#${issueRef.number}`, {});
      addEdge(ticketNodeId, taskNodeId, "dispatched_as");
    }

    // policy_decision nodes are future-proofed: only materialized when a task's
    // audit trail actually records a policy decision entry.
    (Array.isArray(task.audit) ? task.audit : []).forEach((entry, index) => {
      if (typeof entry?.type === "string" && entry.type.includes("policy")) {
        const policyNodeId = nodeId.policyDecision(task.id, index);
        upsertNode(policyNodeId, "policy_decision", `${task.id}:${index}`, {
          decisionType: entry.type,
          actor: entry.actor,
          at: entry.at,
        });
        addEdge(taskNodeId, policyNodeId, "discussed_in");
      }
    });
  }

  // 5. fixed_by: a PR whose body references a ticket we know about.
  for (const pr of pullRequests) {
    for (const match of String(pr.body || "").matchAll(CROSS_REF_RE)) {
      const repo = match[1] || pr.repo;
      const ref = `${repo}#${match[2]}`.toLowerCase();
      const ticketNodeId = ticketByRef.get(ref);
      if (ticketNodeId) addEdge(ticketNodeId, pr.nodeId, "fixed_by");
    }
  }

  // 6. recurrence_of: two or more tickets carrying the same fingerprint. The
  //    newer ticket is a recurrence of the older; link newest -> ... -> oldest.
  for (const ticketIds of ticketsByFingerprint.values()) {
    if (ticketIds.length < 2) continue;
    const ordered = [...ticketIds].sort((a, b) => createdAtOf(nodes, b) - createdAtOf(nodes, a));
    for (let i = 0; i < ordered.length - 1; i += 1) {
      addEdge(ordered[i], ordered[i + 1], "recurrence_of");
    }
  }

  return { nodes: [...nodes.values()], edges };
}

function splitRef(ref) {
  const [repo, number] = String(ref).split("#");
  return [repo, Number(number)];
}

function createdAtOf(nodes, id) {
  const value = Date.parse(nodes.get(id)?.data?.createdAt || "");
  return Number.isFinite(value) ? value : 0;
}

function indexGraph(graph) {
  const nodeById = new Map();
  const adjacency = new Map();
  for (const node of graph.nodes) {
    nodeById.set(node.id, node);
    if (!adjacency.has(node.id)) adjacency.set(node.id, new Set());
  }
  for (const edge of graph.edges) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
    adjacency.get(edge.from).add(edge.to);
    adjacency.get(edge.to).add(edge.from);
  }
  return { nodeById, adjacency };
}

// Undirected BFS from a start id up to maxDepth hops (Infinity = whole component).
function reachable(graph, startId, maxDepth) {
  const { adjacency } = indexGraph(graph);
  if (!adjacency.has(startId)) return null;
  const distance = new Map([[startId, 0]]);
  const queue = [startId];
  while (queue.length) {
    const current = queue.shift();
    const depth = distance.get(current);
    if (depth >= maxDepth) continue;
    for (const next of adjacency.get(current) || []) {
      if (distance.has(next)) continue;
      distance.set(next, depth + 1);
      queue.push(next);
    }
  }
  return distance;
}

function subgraph(graph, idSet) {
  const nodes = graph.nodes.filter((node) => idSet.has(node.id));
  const edges = graph.edges.filter((edge) => idSet.has(edge.from) && idSet.has(edge.to));
  return { nodes, edges };
}

// Look up any id and return its node plus every node/edge within 2 hops.
export function lookup(graph, id) {
  const distance = reachable(graph, id, 2);
  if (!distance) return null;
  const { nodeById } = indexGraph(graph);
  return { node: nodeById.get(id), neighborhood: subgraph(graph, new Set(distance.keys())) };
}

// Every node reachable from a project at any depth, with the connecting edges.
export function forProject(graph, slug) {
  const projectNodeId = nodeId.project(slug);
  const distance = reachable(graph, projectNodeId, Infinity);
  if (!distance) return null;
  return subgraph(graph, new Set(distance.keys()));
}

// Every ticket that has ever carried a fingerprint, newest first.
export function recurrences(graph, fingerprint) {
  const findingNodeId = nodeId.finding(fingerprint);
  const { nodeById } = indexGraph(graph);
  const tickets = graph.edges
    .filter((edge) => edge.type === "created_from" && edge.to === findingNodeId)
    .map((edge) => nodeById.get(edge.from))
    .filter((node) => node && node.type === "ticket");
  return tickets.sort((a, b) => Date.parse(b.data?.createdAt || "") - Date.parse(a.data?.createdAt || "") || 0);
}
