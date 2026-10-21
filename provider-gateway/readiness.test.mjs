import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { readiness } from './readiness.mjs';

const env = {
  HERMES_API_URL: 'http://hermes-agent:8642',
  READINESS_PROVIDER: 'azure-openai',
  AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com',
  AZURE_OPENAI_API_KEY: 'test-key',
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('packages the readiness module in the provider image', async () => {
  const dockerfile = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
  const copyInstruction = dockerfile
    .split(/\r?\n/)
    .find((line) => line.trimStart().startsWith('COPY ') && line.includes('server.mjs'));

  assert.ok(copyInstruction, 'Dockerfile must copy server.mjs');
  assert.match(copyInstruction, /\breadiness\.mjs\b/);
  assert.match(copyInstruction, /\bsecurity\.mjs\b/);
});

test('reports ready only when Hermes and the configured provider are ready', async () => {
  const calls = [];
  const result = await readiness({
    env,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/health')) {
        return jsonResponse(200, { status: 'ok', platform: 'hermes-agent' });
      }
      return jsonResponse(200, { data: [{ id: 'gpt-test' }] });
    },
  });

  assert.equal(result.ready, true);
  assert.equal(result.checks.hermes.ok, true);
  assert.equal(result.checks.provider.ok, true);
  assert.equal(calls.length, 2);
  const providerCall = calls.find(({ url }) => url.endsWith('/openai/v1/models'));
  assert.ok(providerCall);
  assert.equal(providerCall.options.headers['api-key'], 'test-key');
});

test('fails closed when the provider rejects its credential', async () => {
  const result = await readiness({
    env,
    fetchImpl: async (url) =>
      url.endsWith('/health')
        ? jsonResponse(200, { status: 'ok', platform: 'hermes-agent' })
        : jsonResponse(401, { error: 'unauthorized' }),
  });

  assert.equal(result.ready, false);
  assert.deepEqual(result.checks.provider, {
    ok: false,
    kind: 'azure-openai',
    status: 401,
    code: 'http_error',
  });
});

test('fails closed when the upstream health response is not Hermes Agent', async () => {
  const result = await readiness({
    env,
    fetchImpl: async (url) =>
      url.endsWith('/health')
        ? jsonResponse(200, { status: 'ok', platform: 'another-service' })
        : jsonResponse(200, { data: [{ id: 'gpt-test' }] }),
  });

  assert.equal(result.ready, false);
  assert.equal(result.checks.hermes.code, 'unexpected_response');
});

test('fails closed when provider configuration is missing', async () => {
  let callCount = 0;
  const result = await readiness({
    env: { HERMES_API_URL: env.HERMES_API_URL },
    fetchImpl: async () => {
      callCount += 1;
      return jsonResponse(200, { status: 'ok', platform: 'hermes-agent' });
    },
  });

  assert.equal(result.ready, false);
  assert.equal(result.provider, 'none');
  assert.equal(result.checks.provider.code, 'missing_config');
  assert.equal(callCount, 1);
});

test('reports a provider timeout without leaking exception details', async () => {
  const result = await readiness({
    env,
    fetchImpl: async (url) => {
      if (url.endsWith('/health')) {
        return jsonResponse(200, { status: 'ok', platform: 'hermes-agent' });
      }
      throw new DOMException('secret-bearing upstream error', 'TimeoutError');
    },
  });

  assert.deepEqual(result.checks.provider, {
    ok: false,
    kind: 'azure-openai',
    code: 'timeout',
  });
  assert.equal(JSON.stringify(result).includes('secret-bearing'), false);
});

test('supports a non-billable OpenRouter credential check', async () => {
  const result = await readiness({
    env: {
      HERMES_API_URL: env.HERMES_API_URL,
      READINESS_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'router-key',
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/health')) {
        return jsonResponse(200, { status: 'ok', platform: 'hermes-agent' });
      }
      assert.equal(url, 'https://openrouter.ai/api/v1/auth/key');
      assert.equal(options.headers.authorization, 'Bearer router-key');
      return jsonResponse(200, { data: { label: 'key' } });
    },
  });

  assert.equal(result.ready, true);
  assert.equal(result.provider, 'openrouter');
});
