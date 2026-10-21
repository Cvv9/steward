// Deterministic handoff from verified triage into the executable work loop.
// v1 code work is always Tier 2 (human-gated); Tier 1 is restricted to the
// separately attested ops-action lane in steward-control.

export function resolveRiskClassifierMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return mode === 'off' || mode === 'dispatch' ? mode : 'observe';
}

function labelsOf(issue) {
  return (Array.isArray(issue?.labels) ? issue.labels : [])
    .map((label) => typeof label === 'string' ? label : label?.name)
    .filter(Boolean);
}

function splitRepo(value) {
  const [owner, repo] = String(value || '').split('/');
  if (!owner || !repo) throw new Error(`invalid repo ${value}`);
  return { owner, repo };
}

export function planRiskClassification(issues = []) {
  return (Array.isArray(issues) ? issues : []).flatMap((issue) => {
    const labels = labelsOf(issue);
    if (!labels.includes('loop:triage') || !labels.includes('triage:confirmed')) return [];
    if (labels.includes('needs-human')) return [];
    return [{
      repo: issue.repo,
      number: issue.number,
      tier: 'T2',
      add: ['risk:t2', 'loop:ready'],
      remove: ['loop:triage'],
    }];
  });
}

async function listIssues(octokit, owner, repo) {
  const params = { owner, repo, state: 'open', labels: 'loop:triage', per_page: 100 };
  if (typeof octokit.paginate === 'function') return octokit.paginate(octokit.issues.listForRepo, params);
  const result = [];
  for (let page = 1; ; page += 1) {
    const response = await octokit.issues.listForRepo({ ...params, page });
    const rows = response?.data || [];
    result.push(...rows);
    if (rows.length < 100) break;
  }
  return result;
}

export async function runRiskClassifier({ octokit, registry, mode, log = () => {} }) {
  const resolvedMode = resolveRiskClassifierMode(mode);
  if (resolvedMode === 'off') return { mode: 'off', skipped: true };
  const issues = [];
  for (const entry of Object.values(registry?.projects || {})) {
    for (const repoFullName of entry?.repos || []) {
      try {
        const { owner, repo } = splitRepo(repoFullName);
        const rows = await listIssues(octokit, owner, repo);
        for (const issue of rows) {
          if (!issue?.pull_request) issues.push({ repo: repoFullName, number: issue.number, labels: issue.labels });
        }
      } catch (error) {
        log(`[risk-classifier] ${repoFullName}: ${error.message}`);
      }
    }
  }
  const actions = planRiskClassification(issues);
  if (resolvedMode === 'observe') {
    for (const action of actions) log(`[risk-classifier] observe: ${action.repo}#${action.number} -> ${action.tier}/loop:ready`);
    return { mode: 'observe', scanned: issues.length, classified: actions.length };
  }
  let applied = 0;
  for (const action of actions) {
    try {
      const { owner, repo } = splitRepo(action.repo);
      // Add first: an interrupted transition never leaves the issue without a
      // lifecycle label. Removal is limited to the one prior loop label.
      await octokit.issues.addLabels({ owner, repo, issue_number: action.number, labels: action.add });
      await octokit.issues.removeLabel({ owner, repo, issue_number: action.number, name: action.remove[0] });
      applied += 1;
    } catch (error) {
      log(`[risk-classifier] ${action.repo}#${action.number}: ${error.message}`);
    }
  }
  return { mode: 'dispatch', scanned: issues.length, classified: applied };
}
