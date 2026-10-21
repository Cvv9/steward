// Gatekeeper (triage-verification agent) for the automation-runner.
//
// Verifies that every open `loop:triage` ticket is still legitimate before work
// starts (spec §7). For each ticket it decides one verdict — confirm, close
// (stale / invalid / duplicate, with a structured evidence comment), or
// needs-human (whenever uncertain) — and, in dispatch mode, applies exactly one
// destructive write: closing. It never approves, never steers, never edits an
// issue body, never removes a label, never touches any `loop:*` label, and
// never creates an issue. Closing is reversible: reopening returns a ticket to
// triage.
//
// It fails closed everywhere (spec §12): unmapped repos, unknown fingerprints,
// missing intake state, and any per-issue evaluation error all downgrade to
// needs-human rather than closing on bad data. Launches in observe mode — it
// records its verdicts to a digest but performs no GitHub writes — and is
// promoted to dispatch only after those verdicts are reviewed.
//
// deps (injected from server.mjs): { octokit, registry, readIntakeState,
//   appendDigest, mode, staleDays, log, now }

import { readFileSync } from 'node:fs';

import { parseIncidentId, verifiedResolvedIncident } from './incident-hub-poller.mjs';
import { parseFindingFingerprints } from './audit-intake.mjs';

// The triage lifecycle label this job operates over. Never written or removed —
// only read as the fetch filter (spec §4: exactly one loop:* label per ticket,
// converged by the reconciler, not this job).
export const TRIAGE_LABEL = 'loop:triage';

// off | observe | dispatch. observe is the default and the fallback: an
// unrecognized value never becomes dispatch, and never silently disables the
// job either (mirrors resolveIncidentHubMode, but defaulting to observe not off —
// the Gatekeeper is meant to be seen running).
export function resolveGatekeeperMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return mode === 'off' || mode === 'dispatch' ? mode : 'observe';
}

// Minimal, standalone registry loader (services do not import across dirs). It
// mirrors project-bots/project-registry-reconciler.mjs's schema validation, the
// same way the ledger copied it.
export function loadProjectRegistry(filePath, { read = (p) => readFileSync(p, 'utf8') } = {}) {
  let raw;
  try {
    raw = read(filePath);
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
  return parsed;
}

function splitRepo(repoFullName) {
  const [owner, repo] = String(repoFullName || '').split('/');
  if (!owner || !repo) throw new Error(`Invalid repo '${repoFullName}'. Expected owner/name.`);
  return { owner, repo };
}

function registryRepos(registry) {
  const repos = [];
  for (const entry of Object.values(registry?.projects || {})) {
    for (const repo of Array.isArray(entry?.repos) ? entry.repos : []) repos.push(repo);
  }
  return [...new Set(repos)];
}

// Case-insensitive repo -> { slug, entry } map, matching the reconciler's
// lowercase repo keys.
function buildRepoMap(registry) {
  const map = new Map();
  for (const [slug, entry] of Object.entries(registry?.projects || {})) {
    for (const repo of Array.isArray(entry?.repos) ? entry.repos : []) {
      map.set(String(repo).toLowerCase(), { slug, entry });
    }
  }
  return map;
}

function toMs(value) {
  if (value == null) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function timeMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

function normalizeLabels(labels) {
  return (Array.isArray(labels) ? labels : [])
    .map((label) => (typeof label === 'string' ? label : label?.name))
    .filter(Boolean);
}

function findingFingerprints(issue) {
  return parseFindingFingerprints(issue.body);
}

function primaryFingerprint(issue) {
  return findingFingerprints(issue)[0] || null;
}

// Verdict for a single issue. First matching rule wins; every uncertain path
// resolves to needs-human, never to close.
function evaluateIssue(issue, ctx) {
  const { repoMap, findings, groups, incidentStates, findingStates, repoStatuses, relevanceStates, recurrencesByFingerprint } = ctx;
  const mapped = repoMap.get(String(issue.repo).toLowerCase());
  const incidentId = parseIncidentId(issue.body);
  if (incidentId || issue.labels?.includes('incident:dispatchable')) {
    if (!incidentId) return { kind: 'needs-human', evidence: 'Incident Hub issue has no unambiguous incident marker.' };
    const verification = incidentStates[incidentId];
    if (verification?.state === 'active') return { kind: 'confirm', evidence: `Incident Hub incident ${incidentId} remains active.` };
    if (!verifiedResolvedIncident(verification, incidentId)) {
      return { kind: 'needs-human', evidence: `could not verify current Incident Hub recovery for incident ${incidentId}.` };
    }
  }

  // a. invalid — repo disabled.
  if (mapped && mapped.entry && mapped.entry.lifecycleDisabled === true) {
    return {
      kind: 'close',
      reason: 'invalid',
      evidence: `repo ${issue.repo} is disabled (lifecycleDisabled) in the project registry (project ${mapped.slug}).`,
    };
  }
  const repoStatus = repoStatuses[String(issue.repo).toLowerCase()];
  if (repoStatus?.archived === true) {
    return { kind: 'close', reason: 'invalid', evidence: `repo ${issue.repo} is archived on GitHub.` };
  }
  if (!repoStatus || repoStatus.ok !== true) {
    return { kind: 'needs-human', evidence: `could not verify the current GitHub lifecycle state of ${issue.repo}.` };
  }

  // b. invalid — unmapped repo. Not a close: the reconciler flags these; a human
  // decides.
  if (!mapped) {
    return {
      kind: 'needs-human',
      evidence: `repo ${issue.repo} is not in the project registry; a human must map it before triage.`,
    };
  }

  // Current relevance is checked against GitHub: merged cross-referenced PRs
  // supersede the ticket, and code permalinks must still resolve. Any lookup
  // uncertainty is a human verdict, never an inferred close.
  const relevance = relevanceStates[`${issue.repo}#${issue.number}`];
  if (relevance?.state === 'superseded' || relevance?.state === 'code-missing') {
    return { kind: 'close', reason: 'invalid', evidence: relevance.evidence };
  }
  if (!relevance || relevance.state !== 'current') {
    return { kind: 'needs-human', evidence: relevance?.evidence || 'could not verify that the ticket is still relevant.' };
  }

  // c. stale incident.
  if (incidentId) {
    const verification = incidentStates[incidentId];
    if (verifiedResolvedIncident(verification, incidentId)) {
      return {
        kind: 'close',
        reason: 'stale',
        evidence: `Incident Hub reports incident ${incidentId} resolved${verification.evidence ? `: ${verification.evidence}` : '.'}`,
      };
    }
    if (verification?.state !== 'active') {
      return { kind: 'needs-human', evidence: `could not verify current Incident Hub state for incident ${incidentId}.` };
    }
  }

  const fps = findingFingerprints(issue);

  // d. resolved audit finding.
  for (const fp of fps) {
    const entry = findings[fp];
    if (entry && entry.resolvedCommentedAt) {
      const verification = findingStates[fp];
      if (verification?.state === 'present') continue;
      if (verification?.state !== 'absent') {
        return { kind: 'needs-human', evidence: `audit marked finding ${fp} resolved, but its current-SHA state could not be verified.` };
      }
      return {
        kind: 'close',
        reason: 'stale',
        evidence: `finding ${fp} absent from latest ${entry.auditId || 'audit'} run (marked resolved at ${entry.resolvedCommentedAt}); ${verification.evidence || 'current-SHA absence verified'}.`,
      };
    }
  }

  // e. duplicate finding — keep the oldest, close each newer one.
  const primary = primaryFingerprint(issue);
  if (primary) {
    const historical = (recurrencesByFingerprint[primary] || [])
      .map((node) => {
        const match = /^ticket:(.+)#(\d+)$/.exec(String(node?.id || ''));
        return match ? { repo: match[1], number: Number(match[2]), createdAt: node?.data?.createdAt, state: node?.data?.state } : null;
      })
      .filter((ticket) => ticket && String(ticket.state).toLowerCase() === 'open')
      .sort((a, b) => (timeMs(a.createdAt) - timeMs(b.createdAt)) || (a.number - b.number));
    const historicalSurvivor = historical[0];
    if (historicalSurvivor && !(historicalSurvivor.repo === issue.repo && historicalSurvivor.number === issue.number)) {
      return { kind: 'close', reason: 'duplicate', evidence: `duplicate of ${historicalSurvivor.repo}#${historicalSurvivor.number} (Ledger recurrence).` };
    }
    const group = groups.get(primary) || [];
    if (group.length > 1) {
      const oldest = group[0];
      if (!(oldest.repo === issue.repo && oldest.number === issue.number)) {
        return {
          kind: 'close',
          reason: 'duplicate',
          evidence: `duplicate of ${oldest.repo}#${oldest.number}.`,
        };
      }
    }
  }

  // f. uncertain — audit-finding marker with a fingerprint unknown to the intake
  // state (state lost or foreign). Fail closed to a human.
  for (const fp of fps) {
    if (!findings[fp]) {
      return {
        kind: 'needs-human',
        evidence: `audit finding ${fp} is not known to the intake state; a human must verify it.`,
      };
    }
  }

  // g. otherwise confirm.
  return { kind: 'confirm' };
}

function commentOnceAction(verdict) {
  const reasonToken = verdict.kind === 'close' ? verdict.reason : 'none';
  const marker = `<!-- gatekeeper:${verdict.kind}:${reasonToken} -->`;
  const headline = verdict.kind === 'close'
    ? `Gatekeeper is closing this ticket as ${verdict.reason}.`
    : 'Gatekeeper is flagging this ticket for a human.';
  const reopen = verdict.kind === 'close' ? ' Reopen this issue to send it back to triage.' : '';
  const body = `${marker}\n${headline} ${verdict.evidence || ''}${reopen}`.trim();
  return { type: 'comment-once', repo: verdict.repo, number: verdict.number, marker, body };
}

// Actions from verdicts. Only three action types are ever produced —
// comment-once, close-issue, add-labels — and none references a loop:* label,
// removes a label, edits a body, or creates an issue.
function buildActions(verdicts, issues) {
  const byKey = new Map(issues.map((issue) => [`${issue.repo}#${issue.number}`, issue]));
  const actions = [];
  for (const verdict of verdicts) {
    const issue = byKey.get(`${verdict.repo}#${verdict.number}`) || { labels: [] };
    const labels = Array.isArray(issue.labels) ? issue.labels : [];

    if (verdict.kind === 'confirm') {
      if (!labels.includes('triage:confirmed')) {
        actions.push({ type: 'add-labels', repo: verdict.repo, number: verdict.number, labels: ['triage:confirmed'] });
      }
      continue;
    }

    actions.push(commentOnceAction(verdict));

    if (verdict.kind === 'close') {
      actions.push({
        type: 'close-issue',
        repo: verdict.repo,
        number: verdict.number,
        stateReason: 'not_planned',
        labels: [`triage:${verdict.reason}`],
      });
    } else if (verdict.kind === 'needs-human') {
      if (!labels.includes('needs-human')) {
        actions.push({ type: 'add-labels', repo: verdict.repo, number: verdict.number, labels: ['needs-human'] });
      }
    }
  }
  return actions;
}

function reportFromVerdicts(verdicts) {
  const report = { scanned: verdicts.length, confirmed: 0, closed: 0, needsHuman: 0, duplicates: 0, byReason: {} };
  for (const verdict of verdicts) {
    if (verdict.kind === 'confirm') {
      report.confirmed += 1;
    } else if (verdict.kind === 'close') {
      report.closed += 1;
      report.byReason[verdict.reason] = (report.byReason[verdict.reason] || 0) + 1;
      if (verdict.reason === 'duplicate') report.duplicates += 1;
    } else if (verdict.kind === 'needs-human') {
      report.needsHuman += 1;
      report.byReason['needs-human'] = (report.byReason['needs-human'] || 0) + 1;
    }
  }
  return report;
}

// Pure planner: verdicts, actions, and an observability report. No I/O. Each
// issue is evaluated independently and any evaluation error downgrades that one
// issue to needs-human, so a single bad ticket can never crash the plan or
// accidentally close another.
export function planGatekeeper({ issues, commentsByIssue = {}, intakeState, registry, now, staleDays = 7, incidentStates = {}, findingStates = {}, repoStatuses = {}, relevanceStates = {}, recurrencesByFingerprint = {} }) {
  void now;
  void staleDays;
  const repoMap = buildRepoMap(registry);
  const findings = (intakeState && intakeState.findings) || {};
  const list = Array.isArray(issues) ? issues : [];

  // Group open issues by their primary audit fingerprint; the oldest (by
  // createdAt, number as tiebreak) is the survivor for dedup.
  const groups = new Map();
  for (const issue of list) {
    const fp = primaryFingerprint(issue);
    if (!fp) continue;
    if (!groups.has(fp)) groups.set(fp, []);
    groups.get(fp).push(issue);
  }
  for (const arr of groups.values()) {
    arr.sort((a, b) => (timeMs(a.createdAt) - timeMs(b.createdAt)) || (a.number - b.number));
  }

  const defaultedRelevance = { ...Object.fromEntries(list.map((issue) => [`${issue.repo}#${issue.number}`, { state: 'current' }])), ...relevanceStates };
  const ctx = { repoMap, findings, commentsByIssue, groups, incidentStates, findingStates, repoStatuses, relevanceStates: defaultedRelevance, recurrencesByFingerprint };
  const verdicts = [];
  for (const issue of list) {
    let verdict;
    try {
      verdict = evaluateIssue(issue, ctx);
    } catch (err) {
      verdict = { kind: 'needs-human', evidence: `gatekeeper failed to evaluate this ticket: ${err.message}` };
    }
    verdicts.push({ repo: issue.repo, number: issue.number, ...verdict });
  }

  const actions = buildActions(verdicts, list);
  const report = reportFromVerdicts(verdicts);
  return { verdicts, actions, report };
}

async function paginateIssues(octokit, owner, repo) {
  const params = { owner, repo, state: 'open', labels: TRIAGE_LABEL, per_page: 100 };
  if (typeof octokit.paginate === 'function') {
    return octokit.paginate(octokit.issues.listForRepo, params);
  }
  const all = [];
  for (let page = 1; ; page += 1) {
    const res = await octokit.issues.listForRepo({ ...params, page });
    const data = res?.data || [];
    all.push(...data);
    if (data.length < params.per_page) break;
  }
  return all;
}

async function paginateComments(octokit, owner, repo, issueNumber) {
  const params = { owner, repo, issue_number: issueNumber, per_page: 100 };
  if (typeof octokit.paginate === 'function') {
    return octokit.paginate(octokit.issues.listComments, params);
  }
  const all = [];
  for (let page = 1; ; page += 1) {
    const res = await octokit.issues.listComments({ ...params, page });
    const data = res?.data || [];
    all.push(...data);
    if (data.length < params.per_page) break;
  }
  return all;
}

function describeAction(action) {
  switch (action.type) {
    case 'comment-once':
      return `would comment (${action.marker}) on ${action.repo}#${action.number}`;
    case 'close-issue':
      return `would close ${action.repo}#${action.number} as not_planned (labels ${action.labels.join(', ')})`;
    case 'add-labels':
      return `would add labels ${action.labels.join(', ')} on ${action.repo}#${action.number}`;
    default:
      return `unknown action ${action.type}`;
  }
}

// Orchestrates a full gatekeeper pass. off skips entirely; observe is an honest
// dry run (plan + log + digest, no GitHub writes); dispatch executes the
// comment-once / add-labels / close writes. Per-repo and per-action failures are
// contained; a per-issue comment-fetch failure downgrades that issue to
// needs-human so the run never crashes and never closes on missing evidence.
export async function runGatekeeper({ octokit, registry, readIntakeState, appendDigest, verifyIncident = async () => ({ state: 'unknown' }), verifyFinding = async () => ({ state: 'unknown' }), verifyRelevance = async () => ({ state: 'current' }), lookupRecurrences = async () => [], mode, staleDays = 7, log = () => {}, now }) {
  const resolvedMode = resolveGatekeeperMode(mode);
  if (resolvedMode === 'off') {
    log('[gatekeeper] skipped: mode=off.');
    return { skipped: true };
  }

  const nowMs = toMs(typeof now === 'function' ? now() : now);
  const nowIso = new Date(nowMs).toISOString();

  let intakeState;
  try {
    intakeState = await readIntakeState();
  } catch (err) {
    log(`[gatekeeper] could not read intake state (${err.message}); treating it as empty (audit-marker tickets fail closed to needs-human).`);
    intakeState = { findings: {} };
  }
  if (!intakeState || typeof intakeState !== 'object' || !intakeState.findings || typeof intakeState.findings !== 'object') {
    intakeState = { findings: (intakeState && intakeState.findings) || {} };
  }

  // Fetch open loop:triage issues per registry repo. Per-repo errors are logged
  // and skipped so one bad repo never aborts the run.
  const issues = [];
  const repoStatuses = {};
  for (const repoFullName of registryRepos(registry)) {
    let owner;
    let repo;
    try {
      ({ owner, repo } = splitRepo(repoFullName));
    } catch (err) {
      log(`[gatekeeper] ${repoFullName}: ${err.message}; skipped`);
      continue;
    }
    try {
      const repoResult = await octokit.repos.get({ owner, repo });
      repoStatuses[repoFullName.toLowerCase()] = { ok: true, archived: repoResult?.data?.archived === true };
    } catch (err) {
      log(`[gatekeeper] ${repoFullName}: repository lifecycle lookup failed: ${err.message}`);
      repoStatuses[repoFullName.toLowerCase()] = { ok: false };
    }
    try {
      const raw = await paginateIssues(octokit, owner, repo);
      for (const issue of raw) {
        if (issue?.pull_request) continue; // pull requests share the issues API
        issues.push({
          repo: repoFullName,
          title: typeof issue.title === 'string' ? issue.title.replace(/[\r\n]/g, ' ').slice(0, 120) : '',
          number: issue.number,
          body: String(issue.body || ''),
          labels: normalizeLabels(issue.labels),
          createdAt: issue.created_at,
        });
      }
    } catch (err) {
      log(`[gatekeeper] ${repoFullName}: list issues failed: ${err.message}`);
    }
  }

  const incidentStates = {};
  for (const issue of issues) {
    const incidentId = parseIncidentId(issue.body);
    if (!incidentId || Object.prototype.hasOwnProperty.call(incidentStates, incidentId)) continue;
    try {
      incidentStates[incidentId] = await verifyIncident(incidentId, issue);
    } catch (err) {
      log(`[gatekeeper] incident ${incidentId}: authoritative state lookup failed: ${err.message}`);
      incidentStates[incidentId] = { state: 'unknown' };
    }
  }
  const recurrencesByFingerprint = {};
  const findingStates = {};
  for (const fingerprint of new Set(issues.flatMap((issue) => findingFingerprints(issue)))) {
    try {
      const value = await lookupRecurrences(fingerprint);
      recurrencesByFingerprint[fingerprint] = Array.isArray(value) ? value : [];
    } catch (err) {
      log(`[gatekeeper] finding ${fingerprint}: Ledger lookup failed: ${err.message}; using open-ticket scan fallback`);
      recurrencesByFingerprint[fingerprint] = [];
    }
    const issue = issues.find((candidate) => findingFingerprints(candidate).includes(fingerprint));
    const entry = intakeState.findings[fingerprint];
    if (entry?.resolvedCommentedAt) {
      try {
        findingStates[fingerprint] = await verifyFinding(fingerprint, issue, entry);
      } catch (err) {
        log(`[gatekeeper] finding ${fingerprint}: current-SHA verification failed: ${err.message}`);
        findingStates[fingerprint] = { state: 'unknown' };
      }
    }
  }

  const relevanceStates = {};
  for (const issue of issues) {
    const key = `${issue.repo}#${issue.number}`;
    try {
      relevanceStates[key] = await verifyRelevance(issue);
    } catch (err) {
      log(`[gatekeeper] ${key}: relevance verification failed: ${err.message}`);
      relevanceStates[key] = { state: 'unknown', evidence: `GitHub relevance lookup failed: ${err.message}` };
    }
  }

  // Fetch comments for every candidate issue (they are few). A fetch failure for
  // one issue downgrades just that issue to needs-human.
  const commentsByIssue = {};
  const goodIssues = [];
  const failedIssues = [];
  for (const issue of issues) {
    const key = `${issue.repo}#${issue.number}`;
    try {
      const { owner, repo } = splitRepo(issue.repo);
      const raw = await paginateComments(octokit, owner, repo, issue.number);
      commentsByIssue[key] = raw.map((comment) => ({ body: String(comment?.body || ''), createdAt: comment?.created_at }));
      goodIssues.push(issue);
    } catch (err) {
      log(`[gatekeeper] ${key}: list comments failed: ${err.message}; downgrading to needs-human`);
      failedIssues.push(issue);
    }
  }

  const plan = planGatekeeper({ issues: goodIssues, commentsByIssue, intakeState, registry, now: nowMs, staleDays, incidentStates, findingStates, repoStatuses, relevanceStates, recurrencesByFingerprint });
  const verdicts = [...plan.verdicts];
  const actions = [...plan.actions];

  // Synthesize needs-human for issues we could not evaluate (comment fetch
  // failed). Same actions a planned needs-human would get.
  for (const issue of failedIssues) {
    const verdict = {
      repo: issue.repo,
      number: issue.number,
      kind: 'needs-human',
      evidence: 'gatekeeper could not evaluate this ticket (comment fetch failed); a human must review it.',
    };
    verdicts.push(verdict);
    actions.push(commentOnceAction(verdict));
    if (!issue.labels.includes('needs-human')) {
      actions.push({ type: 'add-labels', repo: issue.repo, number: issue.number, labels: ['needs-human'] });
    }
  }

  const report = reportFromVerdicts(verdicts);

  const digest = async () => {
    for (const verdict of verdicts) {
      if (verdict.kind === 'confirm') continue;
      try {
        await appendDigest({
          at: nowIso,
          mode: resolvedMode,
          repo: verdict.repo,
          number: verdict.number,
          verdict: verdict.kind,
          reason: verdict.reason || null,
            title: issues.find((issue) => issue.repo === verdict.repo && issue.number === verdict.number)?.title?.slice(0, 120) || null,
          evidence: verdict.evidence || '',
        });
      } catch (err) {
        log(`[gatekeeper] could not append digest for ${verdict.repo}#${verdict.number}: ${err.message}`);
      }
    }
  };

  if (resolvedMode === 'observe') {
    for (const action of actions) log(`[gatekeeper] observe: ${describeAction(action)}`);
    await digest();
    return { mode: 'observe', report };
  }

  // dispatch: comment-once (skip when the gatekeeper marker is already present),
  // add-labels, then close (labels added before the close update). Every write
  // is contained so one failure logs and the rest continue.
  const evidenceReady = new Set();
  for (const action of actions) {
    let owner;
    let repo;
    try {
      ({ owner, repo } = splitRepo(action.repo));
    } catch (err) {
      log(`[gatekeeper] ${action.repo}: ${err.message}; skipped`);
      continue;
    }
    try {
      if (action.type === 'comment-once') {
        const key = `${action.repo}#${action.number}`;
        const comments = commentsByIssue[`${action.repo}#${action.number}`] || [];
        if (comments.some((comment) => String(comment?.body || '').includes(action.marker))) {
          evidenceReady.add(key);
          log(`[gatekeeper] comment already present on ${action.repo}#${action.number}; skipped`);
          continue;
        }
        await octokit.issues.createComment({ owner, repo, issue_number: action.number, body: action.body });
        evidenceReady.add(key);
        log(`[gatekeeper] commented on ${action.repo}#${action.number}`);
      } else if (action.type === 'add-labels') {
        await octokit.issues.addLabels({ owner, repo, issue_number: action.number, labels: action.labels });
        log(`[gatekeeper] labeled ${action.repo}#${action.number}: ${action.labels.join(', ')}`);
      } else if (action.type === 'close-issue') {
        if (!evidenceReady.has(`${action.repo}#${action.number}`)) {
          log(`[gatekeeper] ${action.repo}#${action.number}: close skipped because its evidence comment was not persisted`);
          continue;
        }
        if (action.labels && action.labels.length) {
          await octokit.issues.addLabels({ owner, repo, issue_number: action.number, labels: action.labels });
        }
        await octokit.issues.update({ owner, repo, issue_number: action.number, state: 'closed', state_reason: action.stateReason });
        log(`[gatekeeper] closed ${action.repo}#${action.number} as ${action.stateReason}`);
      }
    } catch (err) {
      log(`[gatekeeper] ${action.repo}#${action.number}: ${action.type} failed: ${err.message}`);
    }
  }

  await digest();
  return { mode: 'dispatch', report };
}
