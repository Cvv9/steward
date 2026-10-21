// Project-registry reconciler for the project-bots service.
//
// The project registry (acme-suite/config/project-registry.json, synced into
// this repo at config/project-registry.json for runtime) maps every covered
// repository to exactly one project slug. This pass runs on the same cadence as
// the existing github-task-sync reconciliation and converges "every ticket
// belongs to one project" continuously:
//   - infer and apply a project:<slug> label from the registry when missing;
//   - ensure exactly one loop:* lifecycle label, defaulting to loop:triage;
//   - flag repositories that are not in the registry so a human can map them.
//
// It is ADD-ONLY by construction — it never emits a remove action — and it fails
// closed: unmappable repos are flagged, never guessed. planReconciliation is a
// pure function so its verdicts can be unit-tested and reviewed in observe mode
// before any GitHub write is enabled.

import fs from 'node:fs';

export const LOOP_LABELS = [
  'loop:triage',
  'loop:ready',
  'loop:in-progress',
  'loop:in-review',
  'loop:verified',
  'loop:blocked',
];

export const DEFAULT_LOOP_LABEL = 'loop:triage';
export const NEEDS_PROJECT_LABEL = 'needs-project';
export const NEEDS_PROJECT_MARKER = '<!-- registry-reconciler:needs-project -->';

const PROJECT_PREFIX = 'project:';
const LOOP_PREFIX = 'loop:';

function needsProjectBody() {
  return [
    NEEDS_PROJECT_MARKER,
    'This repository is not in the project registry at acme-suite config/project-registry.json, '
      + 'so the reconciler cannot assign a `project:<slug>` label. Please map this repo in the registry '
      + '(or add the correct `project:` label) so this ticket can join the loop.',
  ].join('\n');
}

// owner/name -> { owner, repo }. Mirrors the split used across the service.
function splitRepo(repoFullName) {
  const [owner, repo] = String(repoFullName || '').split('/');
  if (!owner || !repo) throw new Error(`Invalid repo '${repoFullName}'. Expected owner/name.`);
  return { owner, repo };
}

// Loads and validates the registry, returning the parsed object augmented with a
// case-insensitive repo -> slug Map. Every failure mode throws an Error whose
// message starts with "project registry:" so callers can surface it uniformly.
export function loadProjectRegistry(filePath, { readFileSync } = fs) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`project registry: could not read ${filePath}: ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`project registry: invalid JSON in ${filePath}: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('project registry: the root value must be an object.');
  }
  if (parsed.schemaVersion !== 1) {
    throw new Error(`project registry: unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)} (expected 1).`);
  }
  const { projects } = parsed;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects) || Object.keys(projects).length === 0) {
    throw new Error('project registry: "projects" must be a non-empty object.');
  }

  const repoToSlug = new Map();
  for (const [slug, entry] of Object.entries(projects)) {
    const repos = Array.isArray(entry?.repos) ? entry.repos : [];
    for (const repo of repos) {
      const key = String(repo).toLowerCase();
      const existing = repoToSlug.get(key);
      if (existing && existing !== slug) {
        throw new Error(`project registry: repo ${repo} is mapped to both ${existing} and ${slug}.`);
      }
      repoToSlug.set(key, slug);
    }
  }

  return { ...parsed, repoToSlug };
}

function registryRepos(registry) {
  const repos = [];
  for (const entry of Object.values(registry.projects || {})) {
    for (const repo of Array.isArray(entry?.repos) ? entry.repos : []) repos.push(repo);
  }
  return [...new Set(repos)];
}

export function mergeLifecycleIssueProjects(configuredProjects = [], registry = {}) {
  const merged = [...configuredProjects];
  const configuredRepos = new Set();
  for (const project of configuredProjects) {
    for (const repo of Object.values(project?.repos || {})) configuredRepos.add(String(repo).toLowerCase());
  }

  for (const [slug, entry] of Object.entries(registry.projects || {})) {
    const repos = (Array.isArray(entry?.repos) ? entry.repos : [])
      .filter((repo) => !configuredRepos.has(String(repo).toLowerCase()));
    if (!repos.length) continue;
    const labels = Object.fromEntries(repos.map((repo, index) => [index === 0 ? 'repo' : `repo-${index + 1}`, repo]));
    merged.push({ id: `lifecycle-${slug}`, name: entry?.name || slug, repos: labels });
    for (const repo of repos) configuredRepos.add(String(repo).toLowerCase());
  }
  return merged;
}

// Pure planner. Given open issues and a loaded registry, decides the add-only
// actions and the observability report. No I/O.
export function planReconciliation({ issues, registry }) {
  const repoToSlug = registry?.repoToSlug instanceof Map ? registry.repoToSlug : new Map();
  const projects = registry?.projects || {};
  const actions = [];
  const report = {
    scanned: 0,
    labeled: 0,
    flagged: 0,
    multipleLoopLabels: [],
    unknownProjectLabels: [],
  };

  for (const issue of issues || []) {
    report.scanned += 1;
    const { repo, number } = issue;
    const labels = Array.isArray(issue.labels) ? issue.labels.map(String) : [];
    const projectLabels = labels.filter((label) => label.startsWith(PROJECT_PREFIX));
    const loopLabels = labels.filter((label) => label.startsWith(LOOP_PREFIX));
    const hasNeedsProject = labels.includes(NEEDS_PROJECT_LABEL);
    const slug = repoToSlug.get(String(repo).toLowerCase());

    // Rule e: a project label pointing at a slug that is not in the registry is
    // reported (never removed — this is add-only) so a human can reconcile it.
    for (const label of projectLabels) {
      const labelSlug = label.slice(PROJECT_PREFIX.length);
      if (!Object.prototype.hasOwnProperty.call(projects, labelSlug)) {
        report.unknownProjectLabels.push({ repo, number, label });
      }
    }

    const additions = [];
    let commentAction = null;

    if (projectLabels.length === 0) {
      if (slug) {
        // Rule a: infer the project from the registry.
        additions.push(`${PROJECT_PREFIX}${slug}`);
        report.labeled += 1;
      } else if (!hasNeedsProject) {
        // Rule b: repo is not in the registry — flag once for a human.
        additions.push(NEEDS_PROJECT_LABEL);
        report.flagged += 1;
        commentAction = {
          type: 'comment-once',
          repo,
          number,
          marker: NEEDS_PROJECT_MARKER,
          body: needsProjectBody(),
        };
      }
    }

    if (loopLabels.length === 0) {
      // Rule c: ensure a lifecycle label. Merged with any rule-a/rule-b addition
      // into a single add-labels action per issue.
      additions.push(DEFAULT_LOOP_LABEL);
    } else if (loopLabels.length > 1) {
      // Rule d: ambiguous lifecycle — report, take no action.
      report.multipleLoopLabels.push({ repo, number, labels });
    }

    if (additions.length) {
      actions.push({ type: 'add-labels', repo, number, labels: additions });
    }
    if (commentAction) actions.push(commentAction);
  }

  return { actions, report };
}

// off is the default fallback for any unrecognized value; an unknown mode never
// becomes dispatch. observe is the documented running default.
function resolveMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  if (mode === 'off') return 'off';
  if (mode === 'dispatch') return 'dispatch';
  return 'observe';
}

async function listAll(fn, params) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const res = await fn({ ...params, page });
    const data = res?.data || [];
    all.push(...data);
    if (data.length < params.per_page) break;
  }
  return all;
}

async function listOpenIssues(octokit, owner, repo) {
  const params = { owner, repo, state: 'open', per_page: 100 };
  if (typeof octokit.paginate === 'function') {
    return octokit.paginate(octokit.issues.listForRepo, params);
  }
  return listAll((p) => octokit.issues.listForRepo(p), params);
}

async function listIssueComments(octokit, owner, repo, issueNumber) {
  const params = { owner, repo, issue_number: issueNumber, per_page: 100 };
  if (typeof octokit.paginate === 'function') {
    return octokit.paginate(octokit.issues.listComments, params);
  }
  return listAll((p) => octokit.issues.listComments(p), params);
}

function lifecycleLabelDefinition(name) {
  if (name.startsWith(PROJECT_PREFIX)) return { color: '1d76db', description: 'Canonical Acme project ownership' };
  if (name.startsWith(LOOP_PREFIX)) return { color: '5319e7', description: 'Acme work-loop lifecycle state' };
  return { color: 'd93f0b', description: 'Project registry mapping required' };
}

async function provisionActionLabels({ octokit, actions, log }) {
  const byRepo = new Map();
  for (const action of actions) {
    if (action.type !== 'add-labels') continue;
    const names = byRepo.get(action.repo) || new Set();
    for (const label of action.labels || []) names.add(label);
    byRepo.set(action.repo, names);
  }

  const readyRepos = new Set();
  for (const [repoFullName, required] of byRepo) {
    try {
      const { owner, repo } = splitRepo(repoFullName);
      const existing = new Set((await listAll(octokit.issues.listLabelsForRepo, { owner, repo, per_page: 100 })).map((label) => label?.name).filter(Boolean));
      for (const name of required) {
        if (existing.has(name)) continue;
        await octokit.issues.createLabel({ owner, repo, name, ...lifecycleLabelDefinition(name) });
        log(`[registry-reconciler] created label ${name} in ${repoFullName}`);
      }
      readyRepos.add(repoFullName);
    } catch (err) {
      log(`[registry-reconciler] ${repoFullName}: label provisioning failed: ${err.message}`);
    }
  }
  return readyRepos;
}

// Executes the reconciler. off returns immediately; observe computes and logs
// actions without any GitHub write; dispatch performs the add-label and
// comment-once writes. Errors are contained per repo and per action so one bad
// repo never aborts the rest of the run.
export async function runRegistryReconciler({ octokit, registryPath, repos, mode = 'observe', appendAlert = async () => {}, log = () => {} } = {}) {
  const resolvedMode = resolveMode(mode);
  if (resolvedMode === 'off') return { skipped: true };

  const registry = loadProjectRegistry(registryPath);
  const targetRepos = repos && repos.length ? repos : registryRepos(registry);

  const issues = [];
  for (const repoFullName of targetRepos) {
    let owner;
    let repo;
    try {
      ({ owner, repo } = splitRepo(repoFullName));
    } catch (err) {
      log(`[registry-reconciler] ${repoFullName}: ${err.message}; skipped`);
      continue;
    }
    try {
      const raw = await listOpenIssues(octokit, owner, repo);
      for (const issue of raw) {
        if (issue?.pull_request) continue; // pull requests share the issues API
        issues.push({
          repo: repoFullName,
          number: issue.number,
          labels: (issue.labels || [])
            .map((label) => (typeof label === 'string' ? label : label?.name))
            .filter(Boolean),
          state: issue.state,
        });
      }
    } catch (err) {
      log(`[registry-reconciler] ${repoFullName}: list issues failed: ${err.message}`);
    }
  }

  const { actions, report } = planReconciliation({ issues, registry });

  if (resolvedMode === 'observe') {
    for (const action of actions) {
      log(`[registry-reconciler] observe: ${action.type} ${action.repo}#${action.number} ${JSON.stringify(action.labels || action.marker)}`);
    }
    log(`[registry-reconciler] observe: ${report.scanned} scanned, ${report.labeled} labeled, ${report.flagged} flagged`);
    return { mode: resolvedMode, actions, report };
  }

  const labelReadyRepos = await provisionActionLabels({ octokit, actions, log });

  for (const action of actions.filter((candidate) => candidate.type === 'comment-once' && candidate.marker === NEEDS_PROJECT_MARKER)) {
    try {
      await appendAlert({
        at: new Date().toISOString(),
        source: 'registry-reconciler',
        event: 'needs-project',
        repo: action.repo,
        number: action.number,
        reason: 'repository is not in the canonical project registry',
      });
    } catch (err) {
      log(`[registry-reconciler] ${action.repo}#${action.number}: Buzz alert queue failed: ${err.message}`);
    }
  }

  for (const action of actions) {
    let owner;
    let repo;
    try {
      ({ owner, repo } = splitRepo(action.repo));
    } catch (err) {
      log(`[registry-reconciler] ${action.repo}: ${err.message}; skipped`);
      continue;
    }
    try {
      if (action.type === 'add-labels') {
        if (!labelReadyRepos.has(action.repo)) {
          log(`[registry-reconciler] ${action.repo}#${action.number}: add-labels skipped because label provisioning failed`);
          continue;
        }
        await octokit.issues.addLabels({ owner, repo, issue_number: action.number, labels: action.labels });
        log(`[registry-reconciler] labeled ${action.repo}#${action.number}: ${action.labels.join(', ')}`);
      } else if (action.type === 'comment-once') {
        const comments = await listIssueComments(octokit, owner, repo, action.number);
        if (comments.some((comment) => String(comment?.body || '').includes(action.marker))) {
          log(`[registry-reconciler] comment already present on ${action.repo}#${action.number}; skipped`);
          continue;
        }
        await octokit.issues.createComment({ owner, repo, issue_number: action.number, body: action.body });
        log(`[registry-reconciler] commented on ${action.repo}#${action.number}`);
      }
    } catch (err) {
      log(`[registry-reconciler] ${action.repo}#${action.number}: ${action.type} failed: ${err.message}`);
    }
  }

  return { mode: resolvedMode, actions, report };
}
