import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TriageChannelPoster } from './triage-channels.mjs';

async function fixture(t, channels = { 'needs-you': 'human-channel', handled: 'observe-channel', operations: 'ops-channel', 'tech-radar': 'radar-channel' }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'triage-channels-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  class FakeBuzz {
    constructor(options) { this.options = options; }
    prepareMessage(content, deliveryKey, at) { return { id: 'event-id', content, deliveryKey, at }; }
    async publishPrepared(event) { calls.push({ ...this.options, event }); return { event_id: event.id, accepted: true }; }
  }
  const options = { relayUrl: 'https://relay.test', privateKey: 'test-key', channels, statePath: path.join(dir, 'deliveries.json'), BuzzClientImpl: FakeBuzz, now: () => new Date('2026-10-19T04:00:00Z') };
  return { poster: new TriageChannelPoster(options), options, calls };
}

const input = { channel: 'needs-you', content: 'Needs a human', deliveryKey: 'triage-test:123' };

test('posts to each configured channel with stable signing inputs', async t => {
  const { poster, calls } = await fixture(t);
  assert.equal(poster.configured('needs-you'), true);
  assert.deepEqual(await poster.post(input), { event_id: 'event-id', accepted: true, channel: 'needs-you' });
  await poster.post({ ...input, channel: 'handled', deliveryKey: 'triage-test:456' });
  for (const channel of ['operations', 'tech-radar']) {
    assert.equal(poster.configured(channel), true);
    await poster.post({ ...input, channel, deliveryKey: `triage-test:${channel}` });
  }
  assert.equal(poster.configured('other'), false);
  assert.deepEqual(calls.map(c => c.channelId), ['human-channel', 'observe-channel', 'ops-channel', 'radar-channel']);
  assert.deepEqual(calls[0].event, { id: 'event-id', content: input.content, deliveryKey: input.deliveryKey, at: '2026-10-19T04:00:00.000Z' });
});

test('duplicate delivery is suppressed concurrently and across restarts', async t => {
  const { poster, options, calls } = await fixture(t);
  const results = await Promise.all([poster.post(input), poster.post(input)]);
  assert.deepEqual(results[1], { duplicate: true });
  assert.deepEqual(await new TriageChannelPoster(options).post(input), { duplicate: true });
  assert.equal(calls.length, 1);
});

test('unconfigured channels return 503', async t => {
  const { poster } = await fixture(t, { 'needs-you': '', handled: '' });
  assert.equal(poster.configured('needs-you'), false);
  for (const channel of ['needs-you', 'handled', 'operations', 'tech-radar']) {
    await assert.rejects(poster.post({ ...input, channel }), { statusCode: 503, message: 'triage channel not configured' });
  }
});

test('validates channels, content, and delivery keys without echoing content', async t => {
  const { poster, calls } = await fixture(t);
  for (const invalid of [
    { channel: 'other' }, { content: '' }, { content: '   ' }, { content: 42 }, { content: 'x'.repeat(10001) },
    { deliveryKey: 'short' }, { deliveryKey: 'x'.repeat(201) }, { deliveryKey: 'invalid key here' }, { deliveryKey: null },
  ]) await assert.rejects(poster.post({ ...input, ...invalid }), { statusCode: 400 });
  assert.equal(calls.length, 0);
});

test('failed publishes reuse the exact signed event across restarts', async t => {
  const { options } = await fixture(t);
  let prepared = 0;
  const published = [];
  class LostResponseBuzz {
    prepareMessage() { return { id: `event-${++prepared}` }; }
    async publishPrepared(event) {
      published.push(event);
      if (published.length === 1) throw new Error('response lost');
      return { event_id: event.id };
    }
  }
  const retryOptions = { ...options, BuzzClientImpl: LostResponseBuzz };
  await assert.rejects(new TriageChannelPoster(retryOptions).post(input), /response lost/);
  const pending = JSON.parse(await readFile(options.statePath, 'utf8'));
  assert.deepEqual(pending.pending[input.deliveryKey], { event: published[0], channel: input.channel });
  await new TriageChannelPoster(retryOptions).post(input);
  assert.equal(prepared, 1);
  assert.deepEqual(published[0], published[1]);
  assert.equal(published[0].id, published[1].id);
  assert.deepEqual(JSON.parse(await readFile(options.statePath, 'utf8')), { delivered: [input.deliveryKey], pending: {} });
});

test('legacy array state is honoured as delivered', async t => {
  const { poster, options, calls } = await fixture(t);
  await writeFile(options.statePath, JSON.stringify([input.deliveryKey]));
  assert.deepEqual(await poster.post(input), { duplicate: true });
  assert.equal(calls.length, 0);
});
