// Crawler-first ingestion for the ledger (spec §9).
//
// All I/O is injected so the crawl is deterministic under test: GitHub via an
// octokit-shaped client, the steward-control task file via readTasksFile, and the
// archived audit findings via listFindingsArchive. Each source is isolated — a
// failure in one yields empty input for that source and is logged, never a crash
// — so a single unreachable repo or a missing task file cannot lose the rest of
// the read model. The result is fed straight into buildGraph.

import { buildGraph } from "./graph.mjs";
import { buildWorkProjection } from "./work-projection.mjs";

const DEFAULT_LOOKBACK_DAYS = 120;
const DAY_MS = 24 * 60 * 60 * 1000;

// Either marker means the issue is loop-relevant regardless of age/state, so its
// comments are always worth crawling.
const ANY_MARKER = /<!--\s*(?:audit-finding:[0-9a-f]{64}|incident-hub-incident:\s*[A-Za-z0-9][A-Za-z0-9._-]{0,63})\s*-->/;

function hasMarker(body) {
  return ANY_MARKER.test(String(body || ""));
}

// The registry repos are the crawl surface (spec §3: registry edit, not code).
function registryRepos(registry) {
  const repos = [];
  for (const entry of Object.values(registry?.projects || {})) {
    for (const repo of Array.isArray(entry?.repos) ? entry.repos : []) repos.push(repo);
  }
  return [...new Set(repos)];
}

function splitRepo(repoFullName) {
  const [owner, repo] = String(repoFullName || "").split("/");
  return { owner, repo };
}

function flattenForgeMappings(doc) {
  const direct = doc?.githubIssueTasks || doc?.importedIssues || doc?.mappings;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct;
  const flattened = {};
  for (const project of Object.values(doc || {})) {
    const mappings = project?.githubIssueTasks;
    if (!mappings || typeof mappings !== "object" || Array.isArray(mappings)) continue;
    Object.assign(flattened, mappings);
  }
  return flattened;
}

async function paginate(octokit, fn, params) {
  if (typeof octokit.paginate === "function") return octokit.paginate(fn, params);
  const all = [];
  for (let page = 1; ; page += 1) {
    const res = await fn({ ...params, page });
    const data = res?.data || [];
    all.push(...data);
    if (data.length < (params.per_page || 100)) break;
  }
  return all;
}

async function crawlIssues({ octokit, repos, comments, log, now, lookbackDays }) {
  const issues = [];
  for (const repoFullName of repos) {
    const { owner, repo } = splitRepo(repoFullName);
    if (!owner || !repo) {
      log(`[ledger-crawl] ${repoFullName}: not owner/name; skipped`);
      continue;
    }
    let repoIssues = [];
    try {
      // state:"all" — closed history matters for cross-referencing recurrences
      // and landed PRs.
      repoIssues = await paginate(octokit, octokit.issues.listForRepo, {
        owner,
        repo,
        state: "all",
        per_page: 100,
      });
    } catch (err) {
      log(`[ledger-crawl] ${repoFullName}: list issues failed: ${err.message}`);
      throw err;
    }

    for (const raw of repoIssues) {
      const issue = { ...raw, repo: repoFullName };
      issues.push(issue);

      const isOpen = issue.state === "open";
      const marked = hasMarker(issue.body);
      if (!isOpen && !marked) continue; // only open or marked issues get comments

      const activityAt = Date.parse(issue.updated_at || issue.created_at || "");
      const old = Number.isFinite(activityAt) && now() - activityAt > lookbackDays * DAY_MS;
      if (old && !marked) {
        log(`[ledger-crawl] ${repoFullName}#${issue.number}: skipped comments (older than ${lookbackDays}d, no marker)`);
        continue;
      }

      try {
        const list = await paginate(octokit, octokit.issues.listComments, {
          owner,
          repo,
          issue_number: issue.number,
          per_page: 100,
        });
        comments[`${repoFullName}#${issue.number}`] = list.map((comment) => ({ body: comment?.body }));
      } catch (err) {
        log(`[ledger-crawl] ${repoFullName}#${issue.number}: list comments failed: ${err.message}`);
        throw err;
      }
    }
  }
  return issues;
}

export async function runCrawl({
  octokit,
  registry,
  readTasksFile,
  listFindingsArchive,
  readClaimsFile = async () => ({ claims: {} }),
  readForgeMappingsFile = async () => ({}),
  previousSources = {},
  previousSourceStatus = {},
  log = () => {},
  now = Date.now,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
} = {}) {
  const repos = registryRepos(registry);
  const comments = {};
  const observedAt = new Date(now()).toISOString();
  const sourceStatus = {};

  let issues = [];
  try {
    issues = await crawlIssues({ octokit, repos, comments, log, now, lookbackDays });
    sourceStatus.github = { observedAt, available: true, stale: false };
  } catch (err) {
    log(`[ledger-crawl] issue crawl failed: ${err.message}`);
    issues = Array.isArray(previousSources.issues) ? previousSources.issues : [];
    Object.assign(comments, previousSources.comments || {});
    sourceStatus.github = { observedAt: previousSourceStatus.github?.observedAt || null, available: false, stale: true, error: err.message };
  }

  let tasks = [];
  try {
    const doc = await readTasksFile();
    tasks = Object.values(doc?.tasks || {});
    sourceStatus.steward = { observedAt, available: true, stale: false };
  } catch (err) {
    log(`[ledger-crawl] task file read failed: ${err.message}`);
    tasks = Array.isArray(previousSources.tasks) ? previousSources.tasks : [];
    sourceStatus.steward = { observedAt: previousSourceStatus.steward?.observedAt || null, available: false, stale: true, error: err.message };
  }

  let findingsRuns = [];
  try {
    findingsRuns = (await listFindingsArchive()) || [];
    sourceStatus.findings = { observedAt, available: true, stale: false };
  } catch (err) {
    log(`[ledger-crawl] findings archive read failed: ${err.message}`);
    findingsRuns = Array.isArray(previousSources.findingsRuns) ? previousSources.findingsRuns : [];
    sourceStatus.findings = { observedAt: previousSourceStatus.findings?.observedAt || null, available: false, stale: true, error: err.message };
  }

  let claims = {};
  try {
    const doc = await readClaimsFile();
    claims = doc?.claims && typeof doc.claims === "object" ? doc.claims : {};
    sourceStatus.claims = { observedAt, available: true, stale: false };
  } catch (err) {
    log(`[ledger-crawl] claims source read failed: ${err.message}`);
    claims = previousSources.claims && typeof previousSources.claims === "object" ? previousSources.claims : {};
    sourceStatus.claims = { observedAt: previousSourceStatus.claims?.observedAt || null, available: false, stale: true, error: err.message };
  }

  let forgeMappings = {};
  try {
    const doc = await readForgeMappingsFile();
    forgeMappings = flattenForgeMappings(doc);
    if (!forgeMappings || typeof forgeMappings !== "object" || Array.isArray(forgeMappings)) forgeMappings = {};
    sourceStatus.forge = { observedAt, available: true, stale: false };
  } catch (err) {
    log(`[ledger-crawl] Forge source read failed: ${err.message}`);
    forgeMappings = previousSources.forgeMappings && typeof previousSources.forgeMappings === "object" ? previousSources.forgeMappings : {};
    sourceStatus.forge = { observedAt: previousSourceStatus.forge?.observedAt || null, available: false, stale: true, error: err.message };
  }

  const graph = buildGraph({ issues, comments, tasks, findingsRuns });
  const projection = buildWorkProjection({ graph, claims, forgeMappings, sourceStatus, registry, observedAt });
  const sourceData = { issues, comments, tasks, findingsRuns, claims, forgeMappings };
  return { ...sourceData, sourceData, graph, projection, sourceStatus };
}
