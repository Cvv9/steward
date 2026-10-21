import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { BuzzClient } from './buzz-client.mjs';

const key = new Uint8Array(Buffer.from('1'.repeat(64), 'hex'));
const channel = '00000000-0000-4000-8000-000000000001';
const root = finalizeEvent({ kind: 9, created_at: 1, content: '/steward status', tags: [['h', channel]] }, key);
test('exact event lookup does not depend on the latest channel messages', async () => {
  let query;
  const client = new BuzzClient({ binary: process.execPath, relayUrl: 'https://relay.test', privateKey: '1'.repeat(64), channelId: channel,
    fetchImpl: async (url, options) => { query = JSON.parse(options.body); const auth = JSON.parse(Buffer.from(options.headers.authorization.slice(6), 'base64')); assert.ok(verifyEvent(auth)); assert.equal(auth.kind, 27235); assert.ok(auth.tags.some(t => t[0] === 'payload' && t[1] === createHash('sha256').update(options.body).digest('hex'))); return new Response(JSON.stringify([root])); } });
  assert.equal((await client.findEvent(root.id)).id, root.id);
  assert.deepEqual(query[0].ids, [root.id]); assert.equal(query[0].limit, 1); assert.ok(query[0].kinds.length);
});
test('ambiguous delivery retries the same signed message and event ID', async () => {
  const received = new Set(), bodies = []; let fail = true;
  const client = new BuzzClient({ binary: process.execPath, relayUrl: 'https://relay.test', privateKey: '1'.repeat(64), channelId: channel,
    fetchImpl: async (url, options) => {
      if (url.endsWith('/query')) return new Response(JSON.stringify([root]));
      const event = JSON.parse(options.body); assert.ok(verifyEvent(event)); received.add(event.id); bodies.push(options.body);
      if (fail) { fail = false; throw new Error('response lost after acceptance'); }
      return new Response(JSON.stringify({ accepted: true }));
    } });
  const event = await client.prepareReply(root.id, 'The bounded check finished.', 'delivery-1', new Date().toISOString());
  await assert.rejects(client.publishPrepared(event), /response lost/);
  await client.publishPrepared(JSON.parse(JSON.stringify(event)));
  assert.equal(received.size, 1); assert.equal(bodies[0], bodies[1]);
});
test('cross-channel or invalid signed commands are rejected', async () => {
  const wrong = finalizeEvent({ kind: 9, created_at: 1, content: '/steward approve', tags: [['h', 'other']] }, key);
  const client = new BuzzClient({ binary: process.execPath, relayUrl: 'https://relay.test', privateKey: '1'.repeat(64), channelId: channel, fetchImpl: async () => new Response(JSON.stringify([wrong])) });
  await assert.rejects(client.findEvent(wrong.id), /cross-channel/);
});
