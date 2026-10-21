import { safeInline } from './markdown-safe.mjs';

export function parseJsonl(text) {
  return String(text).split('\n').flatMap(line => {
    try { const e = JSON.parse(line); return e && typeof e === 'object' && !Array.isArray(e) ? [e] : []; }
    catch { return []; }
  });
}

export function issueUrl(repo, number) {
  const url = `https://github.com/${repo}/issues/${number}`;
  return githubEvidence.test(url) ? url : '';
}

export function latestByIssue(entries) {
  const latest = new Map();
  for (const e of entries) {
    if (!e?.repo || !e.number || !Number.isFinite(Date.parse(e.at))) continue;
    const key = `${e.repo}#${e.number}`;
    if (!latest.has(key) || Date.parse(e.at) >= Date.parse(latest.get(key).at)) latest.set(key, e);
  }
  return [...latest.values()];
}

const githubEvidence = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(issues|pull)\/\d+$/;
const repoName = repo => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : safeInline(repo);
const flags = e => Array.isArray(e.flags) ? e.flags : [];
const cap = text => {
  const suffix = '… (truncated; full detail in automation-runs)';
  return text.length > 9500 ? text.slice(0, 9500 - suffix.length) + suffix : text;
};

export function buildTriageDigest({ jevEntries = [], gatekeeperEntries = [], awaitingApproval = [], ciExplanation, sinceMs, now }) {
  const date = new Date(now).toISOString().slice(0, 10);
  const recent = entries => entries.filter(e => Date.parse(e.at) >= sinceMs);
  const jev = latestByIssue(recent(jevEntries).filter(e => e.event === 'jev-triage'));
  const humans = jev.filter(e => e.wouldBe === 'human').sort((a, b) => Number(flags(b).includes('high_blast_radius')) - Number(flags(a).includes('high_blast_radius')));
  const needs = [`**Needs you** — ${date}`];
  if (humans.length) needs.push('Jev: needs a human', ...humans.map(e => `- ${flags(e).includes('high_blast_radius') ? '[high blast radius] ' : ''}${repoName(e.repo)}#${safeInline(e.number)} · ${safeInline(e.category)} · ${safeInline(flags(e).join(', ')) || 'not agent-actionable'} — ${issueUrl(e.repo, e.number)}`));
  if (awaitingApproval.length) needs.push('Awaiting your approval', ...awaitingApproval.map(task => {
    const evidence = String(task.instruction || '').match(/https:\/\/github\.com\/[^\s<>"\\]+/)?.[0]
      || JSON.stringify(task.triage || {}).match(/https:\/\/github\.com\/[^\s<>"\\]+/)?.[0];
    return `- ${safeInline(task.id)} · ${safeInline(task.mode)} · ${safeInline(task.instruction).slice(0, 120)} — ${evidence && githubEvidence.test(evidence) ? evidence : 'reply in the Steward control thread'}${task.approval?.id ? ` · /steward approve decision=${safeInline(task.approval.id)}` : ''}`;
  }));
  if (!humans.length && !awaitingApproval.length) needs.push('Nothing needs you today.');
  const gatekeeper = latestByIssue(recent(gatekeeperEntries).filter(e => e.verdict && e.repo && e.number));
  const counts = new Map();
  for (const e of gatekeeper) counts.set(e.verdict, (counts.get(e.verdict) || 0) + 1);
  const handled = [
    `**Handled for you** — ${date} · observe-only, no action taken`,
    'Gatekeeper (observe — would have acted, did nothing)',
    [...counts].map(([verdict, count]) => `${safeInline(verdict)}: ${count}`).join(', ') || 'No Gatekeeper results.',
    ...gatekeeper.slice(0, 10).map(e => `- would ${safeInline(e.verdict)} ${repoName(e.repo)}#${safeInline(e.number)}: ${safeInline(e.reason || e.title)} — ${issueUrl(e.repo, e.number)}`),
    'Jev: agent-actionable (observe-only, no agent was started)',
    ...jev.filter(e => e.wouldBe === 'agent').map(e => `- ${repoName(e.repo)}#${safeInline(e.number)} · ${safeInline(e.category)} — ${issueUrl(e.repo, e.number)}`),
    'CI explanations',
    ciExplanation && Date.parse(ciExplanation.finishedAt) >= sinceMs
      ? `${safeInline(ciExplanation.finishedAt)}\n${safeInline(ciExplanation.content).slice(0, 1500)}`
      : 'No CI explanation in the last 24h',
    'Phase 1: nothing here was changed on GitHub. Agents act only after phase 2 approval.',
  ];
  return { needsYou: cap(needs.join('\n')), handled: cap(handled.join('\n')) };
}

export function selectHighBlastAlerts(jevEntries, alertedKeys) {
  return latestByIssue(jevEntries.filter(e => e.event === 'jev-triage')).filter(e => e.wouldBe === 'human' && flags(e).includes('high_blast_radius') && !alertedKeys.has(`${e.repo}#${e.number}`));
}

export function formatHighBlastAlert(e) {
  return `**Needs you now** — Jev marked ${repoName(e.repo)}#${safeInline(e.number)} as human with high blast radius (${safeInline(e.category)}; flags ${safeInline(flags(e).join(', '))}). Evidence: ${issueUrl(e.repo, e.number)}. Observe-only: nothing was changed.`;
}
