import assert from 'node:assert/strict';
import test from 'node:test';
import { parseJsonl, issueUrl, latestByIssue, buildTriageDigest, selectHighBlastAlerts, formatHighBlastAlert } from './triage-digest.mjs';

const now = new Date('2026-10-19T04:00:00Z');
const sinceMs = now.getTime() - 86400000;
const entry = (number, extra = {}) => ({ event: 'jev-triage', repo: 'org/repo', number, at: '2026-10-19T03:00:00Z', wouldBe: 'human', category: 'decision', flags: [], ...extra });
const build = (extra = {}) => buildTriageDigest({ jevEntries: [], gatekeeperEntries: [], awaitingApproval: [], sinceMs, now, ...extra });

test('human verdicts have evidence links and high-blast items come first', () => {
  const { needsYou } = build({ jevEntries: [entry(1), entry(2, { flags: ['high_blast_radius', 'possible_injection'] })] });
  assert.match(needsYou, /\*\*Needs you\*\* — 2026-10-19/);
  assert.ok(needsYou.indexOf('org/repo#2') < needsYou.indexOf('org/repo#1'));
  assert.ok(needsYou.includes('[high blast radius] org/repo#2'));
  assert.ok(needsYou.includes(issueUrl('org/repo', 1)));
  assert.ok(needsYou.includes('not agent-actionable'));
});

test('handled shows agent and Gatekeeper observations with explicit no-action labels', () => {
  const { handled, needsYou } = build({ jevEntries: [entry(3, { wouldBe: 'agent' })], gatekeeperEntries: [entry(4, { verdict: 'close', reason: 'duplicate' }), entry(5, { verdict: 'close' })], ciExplanation: { finishedAt: now.toISOString(), content: ' CI failed because of tests. ' } });
  assert.ok(handled.includes('observe-only, no action taken'));
  assert.ok(handled.includes('close: 2'));
  assert.ok(handled.includes('would close org/repo#4: duplicate'));
  assert.ok(handled.includes(issueUrl('org/repo', 3)));
  assert.ok(handled.includes('no agent was started'));
  assert.ok(handled.includes('CI failed because of tests.'));
  assert.ok(!needsYou.includes('org/repo#3'));
});

test('old entries and work-loop-shaped lines are excluded', () => {
  const { handled, needsYou } = build({ jevEntries: [entry(99, { at: '2026-10-17T00:00:00Z' })], gatekeeperEntries: [entry(98, { action: 'wait' }), entry(97, { verdict: 'close', at: '2026-10-17T00:00:00Z' })] });
  assert.ok(!needsYou.includes('org/repo#99'));
  assert.ok(!handled.includes('org/repo#98'));
  assert.ok(!handled.includes('org/repo#97'));
});

test('latest-per-issue dedupe respects timestamps, not input order', () => {
  const old = entry(1, { at: '2026-10-19T02:00:00Z' });
  const latest = entry(1, { wouldBe: 'agent' });
  assert.deepEqual(latestByIssue([latest, old]), [latest]);
  const result = build({ jevEntries: [latest, old] });
  assert.ok(!result.needsYou.includes('org/repo#1'));
  assert.equal(result.handled.split('- org/repo#1').length - 1, 1);
});

test('approval tasks show instruction evidence, triage fallback, and exact approve hint', () => {
  const { needsYou } = build({ awaitingApproval: [
    { id: 'task-1', mode: 'triage', instruction: 'Please\nreview https://github.com/org/repo/issues/7 then https://github.com/org/repo/issues/8', approval: { id: 'decision-1' } },
    { id: 'task-2', mode: 'review', instruction: 'check', triage: { evidence: 'https://github.com/org/repo/issues/9' } },
    { id: 'task-3', instruction: 'x'.repeat(200) },
  ] });
  assert.ok(needsYou.includes('task-1 · triage · Please review'));
  assert.ok(needsYou.includes('— https://github.com/org/repo/issues/7 · /steward approve decision=decision-1'));
  assert.ok(needsYou.includes('— https://github.com/org/repo/issues/9'));
  assert.ok(needsYou.includes('reply in the Steward control thread'));
  assert.ok(!needsYou.includes('x'.repeat(121)));
});

test('empty digest is explicit and CI explanation is bounded', () => {
  const empty = build();
  assert.ok(empty.needsYou.includes('Nothing needs you today.'));
  assert.ok(empty.handled.includes('No CI explanation in the last 24h'));
  const { handled } = build({ ciExplanation: { finishedAt: now.toISOString(), content: 'z'.repeat(2000) } });
  assert.ok(handled.includes('z'.repeat(1500)));
  assert.ok(!handled.includes('z'.repeat(1501)));
});

test('both messages are capped at 9500 with truncation notice', () => {
  const jevEntries = Array.from({ length: 500 }, (_, i) => entry(i + 1, { category: 'long category '.repeat(10), wouldBe: i % 2 ? 'agent' : 'human' }));
  const result = build({ jevEntries });
  for (const text of Object.values(result)) {
    assert.equal(text.length, 9500);
    assert.ok(text.endsWith('… (truncated; full detail in automation-runs)'));
  }
});

test('high-blast alerts skip recorded keys, other verdicts, and superseded judgments', () => {
  const high = number => entry(number, { flags: ['high_blast_radius'] });
  const selected = selectHighBlastAlerts([high(1), high(2), entry(3), high(4), entry(4, { wouldBe: 'agent' }), high(5), entry(5, { event: 'jev-triage-error', at: '2026-10-19T03:30:00Z' })], new Set(['org/repo#1']));
  assert.deepEqual(selected.map(e => e.number), [2, 5]);
  const alert = formatHighBlastAlert(selected[0]);
  assert.ok(alert.startsWith('**Needs you now**'));
  assert.ok(alert.includes(issueUrl('org/repo', 2)));
  assert.ok(alert.includes('Observe-only: nothing was changed.'));
});

test('JSONL parser skips malformed and non-object lines', () => {
  assert.deepEqual(parseJsonl('\ninvalid\nnull\n42\n[]\n{"repo":"org/repo"}\n'), [{ repo: 'org/repo' }]);
});


test('issue and model fields cannot inject links but issue links remain', () => {
  const injection = '[source](https://attacker.example)';
  const result = build({
    jevEntries: [entry(1, { category: injection, flags: [injection] })],
    gatekeeperEntries: [entry(2, { verdict: 'close', reason: injection })],
    awaitingApproval: [{ id: 'task-1', instruction: `${injection} https://github.com/org/repo/issues/7` }],
  });
  const alert = formatHighBlastAlert(entry(1, { category: injection, flags: [injection] }));
  for (const text of [...Object.values(result), alert]) {
    assert.ok(!text.includes('attacker.example'));
    assert.ok(!text.includes('[source]('));
    assert.ok(text.includes('\\[source\\]'));
    assert.ok(text.includes('https://github.com/org/repo/issues/'));
  }
  assert.ok(result.needsYou.includes('— https://github.com/org/repo/issues/7'));
  const invalid = build({ awaitingApproval: [{ instruction: 'https://github.com/org/repo/issues/7/evil' }] });
  assert.ok(!invalid.needsYou.includes('https://github.com/'));
});
