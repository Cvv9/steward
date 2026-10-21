import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkForBot, deliverToTransports, opsDeliveryKey } from './bot-delivery.mjs';

test('bot chunks use 9000 characters and preserve content', () => {
  for (const length of [1, 9000, 9001, 72000]) {
    const content = 'x'.repeat(length);
    const chunks = chunkForBot(content);
    assert.equal(chunks.join(''), content);
    assert.ok(chunks.every(chunk => chunk.length <= 9000));
    assert.ok(chunks.length <= 8);
  }
  assert.deepEqual(chunkForBot(''), ['(empty)']);
});

test('bot chunks cap at eight and include a truncation note', () => {
  const chunks = chunkForBot('x'.repeat(81000));
  assert.equal(chunks.length, 8);
  assert.ok(chunks.every(chunk => chunk.length <= 9000));
  assert.match(chunks[7], /truncated: 9000 more characters — full output in automation-runs/);
});

test('Operations keys use the delivery ID hash and chunk index', () => {
  const key = opsDeliveryKey('hello', 0);
  assert.equal(key, 'ops:2cf24dba5fb0a30e26e83b2a:0');
  assert.equal(opsDeliveryKey('hello', 1), 'ops:2cf24dba5fb0a30e26e83b2a:1');
  assert.equal(key, opsDeliveryKey('hello', 0));
  assert.notEqual(key, opsDeliveryKey('changed', 0));
  assert.match(key, /^[A-Za-z0-9:._#\/-]{8,200}$/);
});

test('bot rejection still delivers every Discord chunk and reports the bot error', async () => {
  const error = new Error('Steward triage post 500');
  const discordCalls = [];
  let botCalls = 0;
  const result = await deliverToTransports({
    botChunks: ['bot one', 'bot two'],
    discordChunks: ['discord one', 'discord two', 'discord three'],
    postBot: async () => { botCalls += 1; throw error; },
    postDiscord: async (chunk, index) => { discordCalls.push([chunk, index]); },
  });
  assert.equal(botCalls, 1);
  assert.deepEqual(discordCalls, [['discord one', 0], ['discord two', 1], ['discord three', 2]]);
  assert.deepEqual(result, {
    ok: true, chunks: 2, deliveries: { buzz: 0, discord: 3 }, botError: error.message,
  });
});

test('bot rejection without Discord rethrows the original error', async () => {
  const error = new Error('connection refused');
  await assert.rejects(deliverToTransports({
    botChunks: ['one'],
    postBot: async () => { throw error; },
  }), (actual) => actual === error);
});

test('skipped bot delivery with Discord succeeds and reports the skip', async () => {
  const discordCalls = [];
  let botCalls = 0;
  const result = await deliverToTransports({
    botChunks: ['one', 'two'], discordChunks: ['discord'],
    postBot: async () => { botCalls += 1; return { skipped: 'channel not configured' }; },
    postDiscord: async (chunk) => { discordCalls.push(chunk); },
  });
  assert.equal(botCalls, 1);
  assert.deepEqual(discordCalls, ['discord']);
  assert.deepEqual(result, {
    ok: true, chunks: 2, deliveries: { buzz: 0, discord: 1 },
    botSkipped: 'operations channel not configured',
  });
});

test('successful bot delivery without Discord succeeds', async () => {
  const calls = [];
  const result = await deliverToTransports({
    botChunks: ['one', 'two'],
    postBot: async (chunk, index) => { calls.push([chunk, index]); return { ok: true }; },
  });
  assert.deepEqual(calls, [['one', 0], ['two', 1]]);
  assert.deepEqual(result, { ok: true, chunks: 2, deliveries: { buzz: 2, discord: 0 } });
});

test('partial bot failure counts as delivered, stops the bot loop and warns', async () => {
  const warnings = [];
  let calls = 0;
  const result = await deliverToTransports({
    botChunks: ['one', 'two', 'three'],
    postBot: async () => {
      calls += 1;
      if (calls === 2) throw new Error('timeout');
      return { ok: true };
    },
    warn: (message) => warnings.push(message),
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, {
    ok: true, chunks: 3, deliveries: { buzz: 1, discord: 0 }, botError: 'timeout',
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /partial bot delivery.*1\/3.*timeout/);
});

test('skipped bot delivery without Discord returns the existing skip shape', async () => {
  assert.deepEqual(await deliverToTransports({
    botChunks: ['one'], postBot: async () => ({ skipped: 'channel not configured' }),
  }), { skipped: 'operations channel not configured' });
});

test('Discord errors still throw even after successful bot delivery', async () => {
  const error = new Error('Discord 401');
  await assert.rejects(deliverToTransports({
    botChunks: ['one'], discordChunks: ['one'],
    postBot: async () => ({ ok: true }),
    postDiscord: async () => { throw error; },
  }), (actual) => actual === error);
});
