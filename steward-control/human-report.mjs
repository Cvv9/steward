import crypto from 'node:crypto';
import { formatTriageEstimate } from './control.mjs';

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function humanText(value, limit = 650, lineLimit = 8) {
  return String(value || '').replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/```[\s\S]*?```/g, '[Technical evidence retained in the task record]')
    .split(/\r?\n/).filter(line => !/STEWARD_CONTROL_JSON|^\s*[\[{]|^\s*(?:diff --git|@@|\+\+\+|--- |at \S+)|^Warning:.*[Mm]odel metadata|"[^"\n]{1,80}"\s*:/i.test(line))
    .slice(0, lineLimit).join('\n').trim().slice(0, limit);
}
export function decisionScope(task) {
  const a = task.approval || {}, source = task.sourceVerification || {};
  return digest([task.instruction, task.mode, a.phase, a.action, a.risk, a.diff, a.contentDigest, a.requestedAt,
    task.workspace?.repositories?.map(r => [r.repo, r.baseSha]),
    [source.state || 'unavailable', source.url, source.title, source.issueState, source.status, source.conclusion, source.superseded, source.latestRun, (source.sources || []).filter(s => s.url !== source.url).map(s => [s.state, s.url, s.issueState, s.status, s.conclusion])]]);
}
export function ensureDecision(task) {
  if (task.status !== 'awaiting_approval' || !task.approval) return;
  const scope = decisionScope(task);
  if (!task.approval.id || task.approval.scopeDigest !== scope) {
    task.approval.id = `D-${crypto.randomBytes(5).toString('hex')}`;
    task.approval.scopeDigest = scope;
  }
}
export function reportStateKey(task) {
  return digest([task.status, task.approval, task.summary, task.error, task.verification, task.triage, task.sourceVerification]);
}
export function approvalReadable(task) {
  const action = String(task.approval?.action || '').trim();
  return Boolean(action && action !== 'unspecified action' && action.length <= 500 && humanText(action, 500) === action);
}
export function taskReport(task, notice = '') {
  const source = task.sourceVerification, title = humanText(source?.title || `${(task.repositories || []).map(r => r.split('/').at(-1)).join(', ') || 'Task'} investigation`, 180);
  const lines = [`**${title}**`, `Status: ${String(task.status).replaceAll('_', ' ')}.`];
  if (notice) lines.push(humanText(notice, 400));
  if (source) lines.push(source.state === 'verified'
    ? `Checked: ${source.kind === 'workflow_run' ? `${source.status}${source.conclusion ? ` (${source.conclusion})` : ''}` : `issue ${source.issueState}`} at ${source.checkedAt}.`
    : `Not verified: ${humanText(source.reason, 220)}`);
  if (source?.coverage) lines.push(`Source links checked: ${source.coverage.verified} of ${source.coverage.total} reported findings. This does not establish impact or reproduce the failure.`);
  if (source?.superseded) lines.push('This historic failure has a newer run; review the current outcome before continuing.');
  if (source?.latestRun) lines.push(`Latest run for the same workflow and branch: ${source.latestRun.status}${source.latestRun.conclusion ? ` (${source.latestRun.conclusion})` : ''}.`);
  else if (source?.kind === 'workflow_run') lines.push('Current CI status remains unverified; the linked run is historical evidence only.');
  if (task.summary) lines.push(humanText(task.summary));
  if (task.triage?.estimate) lines.push(humanText(formatTriageEstimate(task.triage.estimate), 1700, 18));
  if (task.triage?.error) lines.push(`Triage estimate rejected: ${humanText(task.triage.error, 300)}. Change scope and request a new read-only estimate; no fix is approved.`);
  if (task.approvedScope && ['queued', 'running', 'preparing', 'publishing'].includes(task.status)) lines.push(`Working within the approved scope: ${humanText(task.approvedScope.action, 300)}.`);
  if (task.verification) lines.push(`Verification: ${humanText(task.verification, 400)}`);
  if (task.status === 'failed' || task.status === 'interrupted') {
    const error = String(task.error || '');
    const reason = /restarted/i.test(error) ? 'The control service restarted before completion; review the session before retrying.'
      : /completion envelope|unreadable result/i.test(error) ? 'The agent returned an unreadable result.'
      : /GitHub credentials|could not read Username/i.test(error) ? 'Publishing credentials are unavailable.'
      : /timed? ?out|timeout/i.test(error) ? 'Execution or a source request timed out.'
      : /read.only|prohibited files|scope violation/i.test(error) ? 'The proposed work crossed its permitted scope.'
      : /403|not authorized|permission/i.test(error) ? 'A required source or tool permission is unavailable.'
      : 'Execution failed; inspect the retained task evidence.';
    lines.push(`Stopped because: ${reason}`);
    lines.push('Work stopped. Failure evidence is retained in the task record; no success is claimed.');
    lines.push('Next: review the failure, then use `/steward retry` for a linked fresh attempt.');
  }
  if (task.status === 'awaiting_approval' && task.approval) {
    if (!approvalReadable(task)) lines.push('The proposed permission is not readable. Change scope before approval.');
    else {
      lines.push(`Decision needed: ${humanText(task.approval.action, 500)}.`);
      if (task.approval.risk) lines.push(`Boundary: ${humanText(task.approval.risk, 300)}`);
      if (task.approval.diff) {
        const files = [...String(task.approval.diff).matchAll(/^diff --git (.+)$/gm)].map(m => m[1]).slice(0, 5);
        lines.push(`Prepared change: ${files.length ? files.map(f => humanText(f, 100)).join('; ') : 'patch retained with task evidence'}. Review the full patch before publication approval.`);
      }
      lines.push(`Reply here: \`/steward approve decision=${task.approval.id}\` or \`/steward deny decision=${task.approval.id}\`.`);
    }
  }
  if (source?.url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|actions\/runs)\/[1-9]\d*\/?$/.test(source.url)) lines.push(`[Source evidence](${source.url})`);
  lines.push(`Reference: ${task.id}`);
  return lines.filter(Boolean).join('\n');
}
export function queueReply(task, root, content, kind = 'notice') {
  if (!root) return;
  task.replyOutbox ||= [];
  const key = digest([task.id, root, content]);
  if (task.replyOutbox.some(item => item.key === key)) return;
  if (kind === 'state') for (const item of task.replyOutbox) if (item.kind === 'state' && item.status === 'pending') item.status = 'superseded';
  task.replyOutbox = task.replyOutbox.filter(item => item.status === 'pending').concat(task.replyOutbox.filter(item => item.status !== 'pending').slice(-64));
  if (task.replyOutbox.filter(item => item.status === 'pending').length >= 32) throw new Error('Task message delivery backlog is full; restore Buzz delivery before continuing');
  task.replyOutbox.push({ key, root, content, kind, status: 'pending', attempts: 0, createdAt: new Date().toISOString(), nextAttemptAt: 0 });
}
