// Audit intake for the automation-runner.
//
// Turns audit findings.json drop-offs into marked, project-labeled GitHub
// issues with the same discipline Incident Hub incidents already get (see
// incident-hub-poller.mjs). This job FILES ONLY: it opens or comments on issues and
// never dispatches work. Every issue carries a hidden
// `<!-- audit-finding:<fingerprint> -->` marker, so re-running an audit updates
// the existing open issue instead of duplicating it. A finding that disappears
// from a later run of the same audit_id gets one "appears resolved" comment;
// closing is left to the Gatekeeper or a human.
//
// Durability mirrors Incident Hub's notifier outbox: processed files move to the
// archive; a GitHub write failure leaves the source file in the inbox for the
// next tick to retry. The state file is a load guard and a recovery convenience,
// not the source of truth — open issues are re-discoverable by their markers.
//
// deps (injected from server.mjs): { octokit, fsx, paths, mode, log, now }

import path from 'node:path';

// The findings contract (spec §5). Unknown extra keys are allowed and ignored.
const SOURCES = new Set(['suite-upstream-audit', 'claude-audit', 'claude-audit-sweep', 'incident-hub-fleet-audit']);
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^[^\s/]+\/[^\s/]+$/;

// The hidden marker stamped into every issue body. Fingerprints are lowercase
// 64-char hex; anything else is not a marker.
const FINDING_MARKER = /<!--\s*audit-finding:([0-9a-f]{64})\s*-->/g;

// Open-issue recovery is bounded so a runaway label cannot page forever on a
// box that has already filled its disk once.
const MAX_ISSUE_PAGES = 10;

function splitRepo(repo) {
  const [owner, name] = String(repo || '').split('/');
  return { owner, repo: name };
}

// off is the default and the fallback. An unrecognized value never becomes
// dispatch.
export function resolveAuditIntakeMode(value) {
  const mode = String(value ?? '').trim().toLowerCase();
  return mode === 'observe' || mode === 'dispatch' ? mode : 'off';
}

export function parseFindingFingerprints(body) {
  const out = new Set();
  for (const match of String(body || '').matchAll(FINDING_MARKER)) out.add(match[1]);
  return [...out];
}

// Strict validation of the spec §5 contract. Returns every problem it finds so
// an invalid drop-off can be renamed with a legible reason.
export function parseFindingsFile(raw) {
  let doc = raw;
  if (typeof raw === 'string') {
    try {
      doc = JSON.parse(raw.replace(/^﻿/, ''));
    } catch (err) {
      return { ok: false, errors: [`invalid JSON: ${err.message}`] };
    }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, errors: ['findings document must be a JSON object'] };
  }

  const errors = [];
  if (!SOURCES.has(doc.source)) {
    errors.push(`source must be one of ${[...SOURCES].join(', ')} (got ${JSON.stringify(doc.source)})`);
  }
  if (typeof doc.audit_id !== 'string' || !doc.audit_id) {
    errors.push('audit_id must be a non-empty string');
  }
  if (typeof doc.run_at !== 'string' || !Number.isFinite(Date.parse(doc.run_at))) {
    errors.push(`run_at must be an ISO-8601 timestamp (got ${JSON.stringify(doc.run_at)})`);
  }
  if (doc.commit_sha !== undefined && (typeof doc.commit_sha !== 'string' || !/^[a-f0-9]{40}$/.test(doc.commit_sha))) {
    errors.push('commit_sha must be a lowercase 40-character hex string when present');
  }
  if (!Array.isArray(doc.findings)) {
    errors.push('findings must be an array');
    return { ok: false, errors };
  }

  doc.findings.forEach((finding, index) => {
    const at = `findings[${index}]`;
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      errors.push(`${at} must be an object`);
      return;
    }
    if (typeof finding.fingerprint !== 'string' || !FINGERPRINT_RE.test(finding.fingerprint)) {
      errors.push(`${at}.fingerprint must be a lowercase 64-character hex string`);
    }
    if (typeof finding.title !== 'string' || !finding.title) {
      errors.push(`${at}.title must be a non-empty string`);
    }
    if (!SEVERITIES.has(finding.severity)) {
      errors.push(`${at}.severity must be one of ${[...SEVERITIES].join(', ')}`);
    }
    if (typeof finding.project !== 'string' || !finding.project) {
      errors.push(`${at}.project must be a non-empty string`);
    }
    if (typeof finding.repo !== 'string' || !REPO_RE.test(finding.repo)) {
      errors.push(`${at}.repo must match owner/name`);
    }
    if (typeof finding.body !== 'string') {
      errors.push(`${at}.body must be a string`);
    }
    if (finding.evidence_path !== undefined && typeof finding.evidence_path !== 'string') {
      errors.push(`${at}.evidence_path must be a string when present`);
    }
  });

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: doc };
}

// Builds the GitHub issue payload for a finding. The body opens with the hidden
// marker (idempotency anchor) and lists the finding's provenance in the same
// bullet style Incident Hub's githubIssueBody() uses, then the finding body.
export function buildIssuePayload(finding, meta) {
  const { owner, repo } = splitRepo(finding.repo);
  const lines = [
    `<!-- audit-finding:${finding.fingerprint} -->`,
    'Audit finding recorded by the Acme ticket loop.',
    '',
    `- **Project:** \`${finding.project}\``,
    `- **Source:** \`${meta.source}\``,
    `- **Audit:** \`${meta.auditId}\``,
    `- **Fingerprint:** \`${finding.fingerprint}\``,
    `- **Severity:** \`${finding.severity}\``,
    `- **First seen:** \`${meta.runAt}\``,
  ];
  if (finding.evidence_path) lines.push(`- **Evidence:** ${finding.evidence_path}`);
  lines.push('', finding.body);
  return {
    owner,
    repo,
    title: `[Audit] ${finding.severity}: ${finding.title}`,
    body: lines.join('\n'),
    labels: [
      `audit:${meta.source}`,
      `severity:${finding.severity}`,
      `project:${finding.project}`,
      'loop:triage',
    ],
  };
}

function isNewer(runAt, lastRunAt) {
  if (!lastRunAt) return true;
  return Date.parse(runAt) > Date.parse(lastRunAt);
}

// Pure planner: decides create/update/resolved/archive actions and the state
// that would result if every action succeeds. No I/O. The runner replays these
// actions and applies each planned state entry only when its write lands.
export function planIntake({ files, state, openIssuesByFingerprint = {} }) {
  const stateFindings = (state && state.findings) || {};
  const nextFindings = { ...stateFindings };
  const actions = [];
  let created = 0;
  let updated = 0;
  let resolved = 0;
  let unchanged = 0;
  let findingCount = 0;

  // Which fingerprints appeared per audit_id this run (absent-detection input),
  // and the newest run for each audit_id (used in the resolved comment).
  const seenByAudit = new Map();
  const runByAudit = new Map();
  const auditIdsInRun = new Set();

  for (const file of files) {
    const doc = file.parsed;
    const auditId = doc.audit_id;
    const meta = { source: doc.source, auditId, runAt: doc.run_at };
    auditIdsInRun.add(auditId);
    if (!seenByAudit.has(auditId)) seenByAudit.set(auditId, new Set());
    const seen = seenByAudit.get(auditId);
    const priorRun = runByAudit.get(auditId);
    if (!priorRun || Date.parse(doc.run_at) > Date.parse(priorRun.run_at)) {
      runByAudit.set(auditId, { source: doc.source, run_at: doc.run_at, commit_sha: doc.commit_sha || null });
    }

    for (const finding of doc.findings) {
      findingCount += 1;
      seen.add(finding.fingerprint);
      const known = stateFindings[finding.fingerprint];
      const openIssue = openIssuesByFingerprint[finding.fingerprint];

      if (known || openIssue) {
        const repo = (known && known.repo) || (openIssue && openIssue.repo);
        const issueNumber = (known && known.issueNumber != null) ? known.issueNumber : (openIssue && openIssue.issueNumber);
        const lastRunAt = known && known.lastRunAt;
        if (!isNewer(doc.run_at, lastRunAt)) {
          unchanged += 1;
          nextFindings[finding.fingerprint] = { ...(known || {}), repo, issueNumber, auditId, lastRunAt };
          continue;
        }
        actions.push({
          type: 'update-issue',
          repo,
          issueNumber,
          fingerprint: finding.fingerprint,
          comment: `Still present in ${doc.source} run ${doc.run_at}.`,
          path: file.path,
        });
        updated += 1;
        nextFindings[finding.fingerprint] = {
          ...(known || {}), repo, issueNumber, auditId, lastRunAt: doc.run_at,
          lastRunCommitSha: doc.commit_sha || null, resolvedCommentedAt: null, resolvedAtCommitSha: null,
        };
      } else {
        actions.push({
          type: 'create-issue',
          payload: buildIssuePayload(finding, meta),
          fingerprint: finding.fingerprint,
          path: file.path,
        });
        created += 1;
        nextFindings[finding.fingerprint] = {
          repo: finding.repo, issueNumber: null, auditId, lastRunAt: doc.run_at,
          lastRunCommitSha: doc.commit_sha || null,
        };
      }
    }

    actions.push({ type: 'archive-file', path: file.path });
  }

  // Absent-finding detection: a fingerprint recorded under an audit_id that ran
  // this tick but did not reappear, and not yet resolved-commented, gets one
  // comment. A different audit_id is untouched — absence there means nothing.
  for (const auditId of auditIdsInRun) {
    const seen = seenByAudit.get(auditId) || new Set();
    const run = runByAudit.get(auditId);
    for (const [fingerprint, entry] of Object.entries(stateFindings)) {
      if (entry.auditId !== auditId) continue;
      if (seen.has(fingerprint)) continue;
      if (entry.resolvedCommentedAt) continue;
      actions.push({
        type: 'resolved-comment',
        repo: entry.repo,
        issueNumber: entry.issueNumber,
        fingerprint,
        comment: `This finding was absent from the ${run.source} run at ${run.run_at}`
          + `${run.commit_sha ? ` (commit ${run.commit_sha})` : ''}. It may be resolved; closing is left to Gatekeeper or a human.`,
      });
      resolved += 1;
      nextFindings[fingerprint] = {
        ...entry,
        resolvedCommentedAt: run.run_at,
        resolvedAtCommitSha: run.commit_sha || null,
      };
    }
  }

  return {
    actions,
    nextState: { ...(state || {}), findings: nextFindings },
    report: { files: files.length, findings: findingCount, created, updated, resolved, unchanged, invalid: 0 },
  };
}

async function readState(fsx, file) {
  try {
    const raw = await fsx.readFile(file, 'utf8');
    const parsed = JSON.parse(String(raw).replace(/^﻿/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...parsed, findings: parsed.findings && typeof parsed.findings === 'object' ? parsed.findings : {} };
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return { findings: {} };
}

async function writeStateAtomic(fsx, file, value, now) {
  const tmp = `${file}.${now()}.tmp`;
  await fsx.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await fsx.rename(tmp, file);
}

// Recover the fingerprint → open-issue map straight from GitHub so a lost state
// file cannot cause duplicate issues. Distinct (repo, source) pairs are polled
// by their `audit:<source>` label and their markers parsed out of the bodies.
async function buildOpenIssueIndex({ octokit, files, log }) {
  const index = {};
  const combos = new Map();
  for (const file of files) {
    const source = file.parsed.source;
    for (const finding of file.parsed.findings) {
      combos.set(`${finding.repo}\u0000${source}`, { repo: finding.repo, source });
    }
  }
  for (const { repo, source } of combos.values()) {
    const { owner, repo: name } = splitRepo(repo);
    for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
      let data;
      try {
        const res = await octokit.issues.listForRepo({ owner, repo: name, state: 'open', labels: `audit:${source}`, per_page: 100, page });
        data = res?.data || [];
      } catch (err) {
        log(`[audit-intake] could not list ${repo} issues labeled audit:${source}: ${err.message}`);
        break;
      }
      for (const issue of data) {
        if (issue?.pull_request) continue;
        for (const fingerprint of parseFindingFingerprints(issue?.body)) {
          if (!index[fingerprint]) index[fingerprint] = { repo, issueNumber: issue.number };
        }
      }
      if (data.length < 100) break;
    }
  }
  return index;
}

function describeAction(action) {
  switch (action.type) {
    case 'create-issue':
      return `would create ${action.payload.owner}/${action.payload.repo} issue for ${action.fingerprint}`;
    case 'update-issue':
      return `would comment update on ${action.repo}#${action.issueNumber} for ${action.fingerprint}`;
    case 'resolved-comment':
      return `would comment resolved on ${action.repo}#${action.issueNumber} for ${action.fingerprint}`;
    case 'archive-file':
      return `would archive ${action.path}`;
    default:
      return `unknown action ${action.type}`;
  }
}

// Orchestrates a full intake pass. off skips entirely; observe is an honest dry
// run (plan + log, no writes); dispatch executes GitHub writes, archives the
// files whose writes all landed, and persists state atomically.
export async function runAuditIntake({ octokit, fsx, paths, mode, log, now = Date.now }) {
  const resolvedMode = resolveAuditIntakeMode(mode);
  if (resolvedMode === 'off') {
    log('[audit-intake] skipped: mode=off.');
    return { mode: 'off', skipped: true };
  }

  await fsx.mkdir(paths.inbox, { recursive: true });
  await fsx.mkdir(paths.archive, { recursive: true });

  let names = [];
  try {
    names = await fsx.readdir(paths.inbox);
  } catch (err) {
    log(`[audit-intake] could not read inbox ${paths.inbox}: ${err.message}`);
  }

  const files = [];
  let invalidCount = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(paths.inbox, name);
    let raw;
    try {
      raw = await fsx.readFile(full, 'utf8');
    } catch (err) {
      log(`[audit-intake] could not read ${name}: ${err.message}`);
      continue;
    }
    const parsed = parseFindingsFile(raw);
    if (!parsed.ok) {
      invalidCount += 1;
      const dest = `${full}.invalid`;
      if (resolvedMode === 'observe') {
        log(`[audit-intake] observe: invalid ${name} (${parsed.errors.join('; ')}); would rename to ${path.basename(dest)}`);
        continue;
      }
      try {
        await fsx.rename(full, dest);
        log(`[audit-intake] invalid ${name} (${parsed.errors.join('; ')}); renamed to ${path.basename(dest)}`);
      } catch (err) {
        log(`[audit-intake] could not quarantine invalid ${name}: ${err.message}`);
      }
      continue;
    }
    files.push({ path: full, parsed: parsed.value });
  }

  const state = await readState(fsx, paths.stateFile);
  const openIssuesByFingerprint = await buildOpenIssueIndex({ octokit, files, log });
  const plan = planIntake({ files, state, openIssuesByFingerprint });
  const report = { ...plan.report, invalid: invalidCount };

  if (resolvedMode === 'observe') {
    for (const action of plan.actions) log(`[audit-intake] observe: ${describeAction(action)}`);
    return { mode: 'observe', report };
  }

  // dispatch: apply each planned state entry only when its write succeeds. The
  // working copy starts from the on-disk state so a failed write simply leaves
  // that finding as it was, retryable on the next tick.
  const working = { ...state, findings: { ...(state.findings || {}) } };
  const failedPaths = new Set();

  for (const action of plan.actions) {
    if (action.type === 'create-issue') {
      const { payload, fingerprint } = action;
      try {
        const res = await octokit.issues.create({
          owner: payload.owner,
          repo: payload.repo,
          title: payload.title,
          body: payload.body,
          labels: payload.labels,
        });
        const number = res?.data?.number ?? null;
        working.findings[fingerprint] = { ...plan.nextState.findings[fingerprint], issueNumber: number };
        log(`[audit-intake] created ${payload.owner}/${payload.repo}#${number} for ${fingerprint}`);
      } catch (err) {
        failedPaths.add(action.path);
        log(`[audit-intake] create failed for ${fingerprint} (${payload.owner}/${payload.repo}): ${err.message}`);
      }
    } else if (action.type === 'update-issue') {
      const { owner, repo } = splitRepo(action.repo);
      try {
        await octokit.issues.createComment({ owner, repo, issue_number: action.issueNumber, body: action.comment });
        working.findings[action.fingerprint] = plan.nextState.findings[action.fingerprint];
        log(`[audit-intake] commented update on ${action.repo}#${action.issueNumber} for ${action.fingerprint}`);
      } catch (err) {
        failedPaths.add(action.path);
        log(`[audit-intake] update comment failed on ${action.repo}#${action.issueNumber}: ${err.message}`);
      }
    } else if (action.type === 'resolved-comment') {
      const { owner, repo } = splitRepo(action.repo);
      try {
        await octokit.issues.createComment({ owner, repo, issue_number: action.issueNumber, body: action.comment });
        working.findings[action.fingerprint] = plan.nextState.findings[action.fingerprint];
        log(`[audit-intake] commented resolved on ${action.repo}#${action.issueNumber} for ${action.fingerprint}`);
      } catch (err) {
        // A standalone comment: its failure gates no archive, just retries next tick.
        log(`[audit-intake] resolved comment failed on ${action.repo}#${action.issueNumber}: ${err.message}`);
      }
    }
  }

  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
  let archived = 0;
  for (const action of plan.actions) {
    if (action.type !== 'archive-file') continue;
    if (failedPaths.has(action.path)) {
      log(`[audit-intake] leaving ${path.basename(action.path)} in the inbox: a GitHub write for it failed`);
      continue;
    }
    const dest = path.join(paths.archive, `${stamp}-${path.basename(action.path)}`);
    try {
      await fsx.rename(action.path, dest);
      archived += 1;
    } catch (err) {
      log(`[audit-intake] could not archive ${path.basename(action.path)}: ${err.message}`);
    }
  }

  await writeStateAtomic(fsx, paths.stateFile, working, now);
  log(`[audit-intake] dispatch: ${report.created} created, ${report.updated} updated, ${report.resolved} resolved, ${archived} archived, ${report.invalid} invalid.`);
  return { mode: 'dispatch', report };
}
