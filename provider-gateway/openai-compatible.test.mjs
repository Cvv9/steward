import assert from 'node:assert/strict';
import test from 'node:test';
import { callOpenAICompatible, configuredCompatibleModels } from './openai-compatible.mjs';
import { readiness } from './readiness.mjs';
const env = { OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:1234/v1/', OPENAI_COMPATIBLE_API_KEY: 'test-secret', OPENAI_COMPATIBLE_MODELS: 'a, org/b,a, ' };

test('compatible catalog trims, deduplicates, and accepts namespaced models', () => {
  assert.deepEqual(configuredCompatibleModels(env), ['a', 'org/b']);
  assert.deepEqual(configuredCompatibleModels({}), []);
});
test('compatible requests preserve tool protocol and upstream response', async () => {
  const body = { model: 'openai-compatible/org/b', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }], temperature: 0.2 };
  const response = Response.json({ choices: [{ message: { tool_calls: [{ id: 'call1' }] } }] });
  assert.equal(await callOpenAICompatible(body, { env, fetchImpl: async (url, opts) => {
    assert.equal(url, 'http://localhost:1234/v1/chat/completions');
    assert.equal(opts.headers.authorization, 'Bearer test-secret');
    assert.deepEqual(JSON.parse(opts.body), { ...body, model: 'org/b' });
    return response;
  } }), response);
});
test('compatible streaming passes through untouched', async () => {
  const result = await callOpenAICompatible({ model: 'openai-compatible/a', stream: true }, { env, fetchImpl: async (_, opts) => {
    assert.equal(JSON.parse(opts.body).stream, true); return new Response('data: [DONE]\n\n');
  } });
  assert.equal(await result.text(), 'data: [DONE]\n\n');
});
test('compatible rejects missing config, unknown models, and upstream errors safely', async () => {
  await assert.rejects(callOpenAICompatible({}, { env: {} }), /BASE_URL/);
  await assert.rejects(callOpenAICompatible({}, { env: { OPENAI_COMPATIBLE_BASE_URL: 'http://test' } }), /API_KEY/);
  await assert.rejects(callOpenAICompatible({ model: 'openai-compatible/other' }, { env }), /not configured/);
  await assert.rejects(callOpenAICompatible({ model: 'openai-compatible/a' }, { env, fetchImpl: async () => new Response('test-secret', { status: 401 }) }), /^Error: OpenAI-compatible provider HTTP 401$/);
});
test('readiness selects compatible provider and probes selected model without inference', async () => {
  const result = await readiness({ env: { ...env, STEWARD_MODEL: 'openai-compatible/a', HERMES_API_URL: 'http://hermes' }, fetchImpl: async (url) => {
    if (url === 'http://hermes/health') return Response.json({ status: 'ok', platform: 'hermes-agent' });
    assert.equal(url, 'http://localhost:1234/v1/models'); return Response.json({ data: [{ id: 'a' }] });
  } });
  assert.equal(result.ready, true); assert.equal(result.provider, 'openai-compatible');
});
