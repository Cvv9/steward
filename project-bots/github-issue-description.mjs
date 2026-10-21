// GitHub owns the source block; text outside it belongs to the local task.
const START = '<!-- github-issue-details:start -->';
const END = '<!-- github-issue-details:end -->';
const LIMIT = 24_000;

export function legacyIssueSnippet(body, limit = 240) {
  const first = String(body || '').replace(/\r/g, '').trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim() || '';
  return first.length > limit ? `${first.slice(0, limit).trimEnd()}…` : first;
}

function marker(repo, issue) { return `${repo}#${issue.number} · ${issue.html_url}`; }

export function issueDescription(repo, issue) {
  const body = String(issue.body || '').replace(/\r/g, '').trim()
    .replaceAll(START, '&lt;!-- github-issue-details:start --&gt;')
    .replaceAll(END, '&lt;!-- github-issue-details:end --&gt;');
  const details = body.length > LIMIT
    ? `${body.slice(0, LIMIT).trimEnd()}\n\n[Description truncated; open the source issue for the full report.]`
    : body || 'No description supplied in GitHub.';
  return `${marker(repo, issue)}\n\n${START}\n${details}\n${END}`;
}

export function refreshIssueDescription(current, repo, issue) {
  const text = String(current || '');
  const source = marker(repo, issue);
  const next = issueDescription(repo, issue);
  // Managed descriptions always start with their canonical identity. Only the
  // bounded GitHub block is replaced, preserving any local notes and work marker.
  if (text.startsWith(`${source}\n\n${START}\n`)) {
    const end = text.indexOf(`\n${END}`, source.length);
    if (end !== -1) return next + text.slice(end + END.length + 1);
    return text; // Damaged delimiters can be a local edit: do not guess.
  }
  const legacy = [legacyIssueSnippet(issue.body), source].filter(Boolean).join('\n\n');
  if (text === legacy || text.startsWith(`${legacy}\n`)) return next + text.slice(legacy.length);
  // Old GitHub content may have changed since import. The old importer kept
  // precisely one collapsed paragraph and a source line. Migrate only that
  // recognizable shape, retaining any text after the canonical source line.
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[1] === '' && lines[2] === source && !lines[0].includes(' · http')) {
    return `${next}\n\nPrevious imported summary / local text:\n${lines[0]}` + text.slice(text.indexOf(source) + source.length);
  }
  return text;
}

export function descriptionBelongsToIssue(description, repo, number) {
  const text = String(description || '').replace(/\n*<!--\s*work-item:[^\s]+\s+version:[0-9a-f]{64}\s*-->/gi, '').trimEnd();
  const prefix = `${repo}#${number} · https://github.com/${repo}/issues/${number}`;
  if (text.startsWith(`${prefix}\n\n${START}\n`)) return true;
  // Do not adopt a card merely because another issue quotes its URL or marker.
  const lines = text.replace(/\r/g, '').split('\n');
  return !text.includes(START) && (lines[0] === prefix || (lines[1] === '' && lines[2] === prefix));
}

// Only the importer's source line establishes ownership. A URL quoted in the
// issue body or in local notes must never create another imported mapping.
export function importedIssueSource(description) {
  const text = String(description || '').replace(/\r/g, '');
  const lines = text.split('\n');
  const source = lines[0]?.match(/^([^/\s]+\/[^/#\s]+)#([1-9]\d*) · https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/([1-9]\d*)$/)
    || (!text.includes(START) && lines[1] === ''
      ? lines[2]?.match(/^([^/\s]+\/[^/#\s]+)#([1-9]\d*) · https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/([1-9]\d*)$/) : null);
  if (!source || source[1] !== source[3] || source[2] !== source[4]) return null;
  const issueNumber = Number(source[2]);
  if (!Number.isSafeInteger(issueNumber)) return null;
  if (text.includes(START) && !(lines[1] === '' && lines[2] === START && text.includes(`\n${END}`))) return null;
  return { repo: source[1], issueNumber, issueUrl: `https://github.com/${source[1]}/issues/${issueNumber}` };
}

export function adoptImportedIssueTasks(tasks, imported = {}, trackedRepos = []) {
  const next = { ...imported };
  const allowed = new Map([...trackedRepos].map((repo) => [String(repo).toLowerCase(), String(repo)]));
  const candidates = new Map();
  for (const task of tasks || []) {
    const source = importedIssueSource(task?.description);
    const repo = source && allowed.get(source.repo.toLowerCase());
    if (!repo || task.id == null) continue;
    const key = `${repo}#${source.issueNumber}`;
    const group = candidates.get(key) || [];
    group.push({ ...source, repo, taskId: task.id });
    candidates.set(key, group);
  }
  for (const [key, matches] of candidates) {
    if (matches.length !== 1) continue;
    const candidate = matches[0];
    const existing = Object.entries(imported).filter(([priorKey, record]) =>
      priorKey.toLowerCase() === key.toLowerCase()
      || (String(record?.repo || '').toLowerCase() === candidate.repo.toLowerCase() && Number(record?.issueNumber) === candidate.issueNumber));
    if (existing.some(([, record]) => (record?.repo && String(record.repo).toLowerCase() !== candidate.repo.toLowerCase())
      || (record?.issueNumber != null && Number(record.issueNumber) !== candidate.issueNumber))) continue;
    if (existing.length > 1 || existing.some(([, record]) => record?.taskId != null && String(record.taskId) !== String(candidate.taskId))) continue;
    if (Object.entries(imported).some(([priorKey, record]) => String(record?.taskId) === String(candidate.taskId)
      && !existing.some(([matchingKey]) => matchingKey === priorKey))) continue;
    if ([...candidates.values()].flat().filter((entry) => String(entry.taskId) === String(candidate.taskId)).length !== 1) continue;
    const [existingKey, previous] = existing[0] || [key, {}];
    next[existingKey] = { ...candidate, ...previous, taskId: candidate.taskId };
  }
  return next;
}
