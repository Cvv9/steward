import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskStore } from './store.mjs';
import { TaskManager } from './task-manager.mjs';
import { parseCommand } from './control.mjs';

const OWNER = '1'.repeat(64), ROOT = 'b'.repeat(64);
async function fixture(options = {}) {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'steward-priority-')), 'tasks.json');
  const store = new TaskStore(file), replies = [], runs = [];
  const buzz = { channelId: 'control', async sendReply(root, content) {
    if (options.failDelivery?.()) throw new Error('connection lost');
    replies.push({ root, content }); return { event_id: 'c'.repeat(64), accepted: true };
  }};
  const hermes = { async run(input) { runs.push(input); return options.run ? options.run(input) : 'STEWARD_CONTROL_JSON:{"status":"completed","summary":"Done"}'; }, async cancel() {}, async steer() {} };
  const manager = new TaskManager({ store, buzz, hermes, allowedPubkeys: [OWNER], logger: { error() {} }, ...(options.preflight ? { repositoryPreflight: options.preflight } : {}) });
  await manager.initialize();
  return { file, store, replies, runs, buzz, hermes, manager };
}
async function seed(f) {
  const task = { id: 'STW-20261009-AABBCCDD', source: 'rest', actor: OWNER, mode: 'fix', instruction: 'Check the failing job', repositories: [], status: 'awaiting_approval', approval: { action: 'inspect and prepare a fix', phase: 'before_execution', requestedAt: new Date().toISOString() }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionKey: 'test', buzz: { rootEventId: ROOT, channelId: 'control' }, audit: [] };
  await f.store.transaction(state => { state.tasks[task.id] = task; });
  return f.store.get(task.id);
}
test('scope edits preserve the pending human gate and run no tools', async () => {
  const f = await fixture(), task = await seed(f);
  await f.manager.applyAction('steer', task.id, 'Only inspect backup logs', OWNER, { via: 'rest' });
  assert.equal(f.store.get(task.id).status, 'awaiting_approval');
  assert.equal(f.runs.length, 0);
  assert.match(f.store.get(task.id).instruction, /Only inspect backup logs/);
});
test('an old decision cannot approve a later permission stage', async () => {
  const f = await fixture(), task = await seed(f), oldId = task.approval.id;
  assert.ok(oldId);
  await f.store.transaction(state => { state.tasks[task.id].approval = { action: 'publish the branch', requestedAt: new Date().toISOString() }; });
  assert.notEqual(f.store.get(task.id).approval.id, oldId);
  await assert.rejects(f.manager.applyAction('approve', task.id, '', OWNER, { via: 'buzz', approvalId: oldId }), /decision|approval.*changed/i);
  assert.equal(f.runs.length, 0);
});
test('cancel during freshness verification cannot be overwritten by approval', async () => {
  let started, release;
  const waiting = new Promise(resolve => { started = resolve; });
  const f = await fixture({ preflight: { verify: async () => { started(); return new Promise(resolve => { release = resolve; }); } } });
  const task = await seed(f);
  await f.store.transaction(state => { state.tasks[task.id].approval = { action: 'publish branch', requestedAt: new Date().toISOString() }; });
  const pending = f.manager.applyAction('approve', task.id, '', OWNER, { via: 'buzz', approvalId: f.store.get(task.id).approval.id });
  await waiting;
  await f.manager.applyAction('cancel', task.id, 'Stop', OWNER, { via: 'buzz' });
  release({ fresh: true, repositories: [] });
  await assert.rejects(pending, /decision|approval|state/i);
  assert.equal(f.store.get(task.id).status, 'cancelled');
  assert.equal(f.runs.length, 0);
});
test('decision delivery is durable in the same persisted task transition', async () => {
  const f = await fixture({ failDelivery: () => true }), task = await seed(f);
  const disk = JSON.parse(await readFile(f.file, 'utf8')).tasks[task.id];
  assert.ok(disk.replyOutbox?.some(item => item.status === 'pending' && /decision=/i.test(item.content)));
  const reloaded = new TaskStore(f.file); await reloaded.load();
  assert.ok(reloaded.get(task.id).replyOutbox.some(item => item.status === 'pending'));
});
test('malformed completions and tool traces remain private', async () => {
  const f = await fixture({ run: async input => { await input.onEvent('tool', { name: 'PRIVATE_JSON={"token":"secret"}' }); return 'PRIVATE_JSON={"token":"secret"}'; } });
  const task = await seed(f);
  await f.store.transaction(state => { state.tasks[task.id].status = 'queued'; state.tasks[task.id].approval.decision = 'approved'; });
  await f.manager.execute(task, 'Do the bounded check', OWNER);
  assert.equal(f.store.get(task.id).status, 'failed');
  assert.doesNotMatch(f.replies.map(x => x.content).join('\n'), /PRIVATE_JSON|STEWARD_CONTROL_JSON|"token"/);
});
test('revising a triage estimate stays read-only after its new decision', async () => {
  const f = await fixture({ run: async () => 'STEWARD_CONTROL_JSON:{"status":"failed","summary":"Scope reviewed"}' }), task = await seed(f);
  await f.store.transaction(state => { const t = state.tasks[task.id]; t.mode = 'triage'; t.triage = { estimate: { points: 8, summary: 'old fix', confidence: 'medium', rootCause: 'old root cause', reproduced: true, timeEstimateMinutes: { low: 30, high: 90 }, dependencies: ['none'], blockers: [], evidence: { files: [], testsCovering: [], reproSteps: '' } } }; t.approval = { action: 'start the old fix', requestedAt: new Date().toISOString() }; });
  await f.manager.applyAction('steer', task.id, 'Reconsider the root cause without editing', OWNER, { via: 'buzz' });
  assert.equal(f.store.get(task.id).triage, null);
  await f.manager.applyAction('approve', task.id, '', OWNER, { via: 'buzz', approvalId: f.store.get(task.id).approval.id });
  for (let i = 0; i < 100 && !f.runs.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.store.get(task.id).mode, 'triage');
  assert.match(f.runs[0].message, /TRIAGE ONLY, READ-ONLY/);
  assert.doesNotMatch(f.runs[0].message, /restriction is lifted|fix is authorized/);
});
test('restart keeps the exact approved continuation', async () => {
  const f = await fixture(), task = await seed(f); f.manager.drain = () => {};
  await f.store.transaction(state => { state.tasks[task.id].approval = { action: 'review this patch only', requestedAt: new Date().toISOString() }; });
  await f.manager.applyAction('approve', task.id, '', OWNER, { via: 'buzz', approvalId: f.store.get(task.id).approval.id });
  assert.match(f.store.get(task.id).resumeMessage, /Approved action: review this patch only/);
  const restarted = new TaskManager({ store: new TaskStore(f.file), buzz: f.buzz, hermes: f.hermes, allowedPubkeys: [OWNER], logger: { error() {} } });
  await restarted.initialize();
  for (let i = 0; i < 100 && !f.runs.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(f.runs[0].message, /Approved action: review this patch only/);
});
test('retry is explicit and links a new gated attempt without erasing failure', async () => {
  const f = await fixture(), task = await seed(f);
  await f.store.transaction(state => { state.tasks[task.id].status = 'failed'; state.tasks[task.id].error = 'Source timed out'; });
  assert.equal(parseCommand('/steward retry', task.id).action, 'retry');
  const child = await f.manager.applyAction('retry', task.id, '', OWNER, { via: 'buzz' });
  assert.equal(child.retryOf, task.id); assert.equal(child.status, 'awaiting_approval');
  assert.equal(f.store.get(task.id).status, 'failed'); assert.equal(f.store.get(task.id).error, 'Source timed out');
  assert.equal(f.runs.length, 0);
  assert.equal((await f.manager.applyAction('retry', task.id, '', OWNER, { via: 'buzz' })).id, child.id);
});
test('initial announcement retries its persisted event after an ambiguous reply', async () => {
  const f = await fixture(), delivered = new Set(); let fail = true;
  f.buzz.prepareMessage = content => ({ id: 'd'.repeat(64), content });
  f.buzz.publishPrepared = async event => { delivered.add(event.id); if (fail) { fail = false; throw new Error('accepted but response lost'); } return { accepted: true, event_id: event.id }; };
  const task = await f.manager.submit({ source: 'rest', actor: OWNER, instruction: 'Review the bounded evidence', notifyBuzz: true });
  assert.equal(f.store.get(task.id).buzzNotification.event.id, 'd'.repeat(64));
  await f.manager.ensureBuzzAnnouncement(task.id);
  assert.equal(delivered.size, 1); assert.equal(f.store.get(task.id).buzz.rootEventId, 'd'.repeat(64));
});
test('pending reply delivery survives restart', async () => {
  let failing = true;
  const f = await fixture({ failDelivery: () => failing }), task = await seed(f);
  await f.manager.safeReply(task, 'status');
  assert.ok(f.store.get(task.id).replyOutbox.some(x => x.status === 'pending'));
  failing = false;
  const store = new TaskStore(f.file), restarted = new TaskManager({ store, buzz: f.buzz, hermes: f.hermes, allowedPubkeys: [OWNER], logger: { error() {} } });
  await restarted.initialize();
  await store.transaction(state => { for (const item of state.tasks[task.id].replyOutbox) item.nextAttemptAt = 0; });
  await restarted.flushReplyOutbox(); await restarted.flushReplyOutbox();
  assert.equal(f.replies.length, 1);
  assert.ok(store.get(task.id).replyOutbox.every(x => x.status !== 'pending'));
});

test('an interruption during documentation implementation retries investigation, not publication', async () => {
  const f = await fixture(), original = await seed(f);
  await f.store.transaction(state => {
    const task = state.tasks[original.id]; task.status = 'interrupted';
    task.alert = { kind: 'documentation-drift' }; task.workspace = { status: 'prepared', repositories: [] };
    task.approval = null; task.approvedScope = { action: 'start implementation' };
  });
  const child = await f.manager.retryTask(f.store.get(original.id), OWNER, {});
  const saved = f.store.get(child.id);
  assert.equal(saved.retryOf, original.id);
  assert.notEqual(saved.approval?.phase, 'publication_recovery');
  assert.equal(f.runs.length, 0);
});

test('retired chat recovery preserves the task gate and persists one replacement root', async () => {
  const f = await fixture(), t = await seed(f), oldDecision = t.approval.id;
  const prepared = [], published = [];
  f.buzz.prepareMessage = async (content, key, date) => { const e = { id: 'd'.repeat(64), content, key, date }; prepared.push(e); return e; };
  f.buzz.publishPrepared = async event => {
    const disk = JSON.parse(await readFile(f.file, 'utf8'));
    assert.equal(disk.tasks[t.id].buzzNotification.event.id, event.id);
    published.push(event); return { event_id: event.id, accepted: true };
  };
  await f.store.transaction(s => { s.tasks[t.id].buzz.channelId = 'retired'; });
  await f.manager.flushReplyOutbox();
  const saved = f.store.get(t.id);
  assert.equal(saved.status, 'awaiting_approval');
  assert.notEqual(saved.approval.id, oldDecision);
  assert.equal(saved.buzz.rootEventId, 'd'.repeat(64));
  assert.equal(saved.buzz.channelId, 'control');
  assert.equal(saved.buzzThreadHistory[0].rootEventId, ROOT);
  assert.equal(f.store.byRoot(ROOT), null);
  assert.equal(f.store.byRoot(saved.buzz.rootEventId).id, t.id);
  assert.equal(f.runs.length, 0);
  assert.equal(prepared.length, 1);
  assert.equal(published.length, 1);
  assert.match(published[0].content, /no work was approved or started/i);
  await f.manager.flushReplyOutbox();
  assert.equal(published.length, 1);
  await assert.rejects(f.manager.applyAction('approve', t.id, '', OWNER, { via: 'buzz', approvalId: oldDecision }), /decision changed/i);
});

test('replacement root retries the same signed event after an ambiguous acknowledgement', async () => {
  const f = await fixture(), t = await seed(f), received = new Set(); let count = 0;
  f.buzz.prepareMessage = async content => ({ id: 'e'.repeat(64), content });
  f.buzz.publishPrepared = async event => { received.add(event.id); if (++count === 1) throw new Error('accepted but acknowledgement lost'); return { accepted: true, event_id: event.id }; };
  await f.manager.recoverBuzzThread(t.id, 'original conversation unavailable', ROOT);
  assert.equal(f.store.get(t.id).buzz, null);
  const restart = new TaskManager({ store: new TaskStore(f.file), buzz: f.buzz, hermes: f.hermes, allowedPubkeys: [OWNER], logger: {error(){}} });
  await restart.initialize();
  await restart.ensureBuzzAnnouncement(t.id);
  assert.equal(received.size, 1);
  assert.equal(f.store.get(t.id).status, 'awaiting_approval');
  assert.equal(restart.store.get(t.id).buzz.rootEventId, 'e'.repeat(64));
  assert.equal(f.runs.length, 0);
});

test('an authorization or network failure does not replace the original conversation', async () => {
  const f = await fixture(), t = await seed(f); let roots = 0;
  f.buzz.prepareReply = async () => { throw new Error('Buzz request failed (HTTP 403)'); };
  f.buzz.prepareMessage = async () => { roots++; return {}; };
  await f.manager.flushReplyOutbox();
  assert.equal(f.store.get(t.id).buzz.rootEventId, ROOT);
  assert.equal(roots, 0);
  assert.equal(f.store.get(t.id).replyOutbox.some(e => e.status === 'pending'), true);
});

test('failed-task replacement does not recursively deadlock the delivery flush', async () => {
  const f = await fixture(), t = await seed(f);
  f.buzz.prepareMessage = async content => ({ id: 'f'.repeat(64), content });
  f.buzz.publishPrepared = async event => ({ accepted: true, event_id: event.id });
  await f.store.transaction(s => { s.tasks[t.id].status = 'failed'; s.tasks[t.id].approval = null; s.tasks[t.id].buzz.channelId = 'retired'; });
  await Promise.race([f.manager.flushReplyOutbox(), new Promise((_, reject) => setTimeout(() => reject(new Error('delivery flush deadlocked')), 2000).unref())]);
  assert.equal(f.store.get(t.id).status, 'failed');
  assert.equal(f.store.get(t.id).buzz.rootEventId, 'f'.repeat(64));
  assert.equal(f.runs.length, 0);
});
