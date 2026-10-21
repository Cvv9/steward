const DEFAULT_TIMEOUT_MS = 3000;
const MIN_TIMEOUT_MS = 250;
const MAX_TIMEOUT_MS = 10000;

function timeoutMs(env) {
  const configured = Number(env.READINESS_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(configured)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, configured));
}

function providerKind(env) {
  const configured = String(env.READINESS_PROVIDER || env.STEWARD_PROVIDER || String(env.STEWARD_MODEL || '').split('/')[0] || '').trim().toLowerCase();
  if (configured === 'azure' || configured === 'azure-foundry') return 'azure-openai';
  if (configured) return configured;
  if (env.OPENAI_COMPATIBLE_BASE_URL && env.OPENAI_COMPATIBLE_API_KEY) return 'openai-compatible';
  if (env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_ENDPOINT) return 'azure-openai';
  if (env.OPENROUTER_API_KEY) return 'openrouter';
  return 'none';
}

function failureCode(error) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'timeout';
  return 'request_failed';
}

async function responseJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function checkHermes(env, fetchImpl, timeout) {
  const baseUrl = String(env.HERMES_API_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, code: 'missing_config' };

  try {
    const response = await fetchImpl(`${baseUrl}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeout),
    });
    const body = await responseJson(response);
    const ok = response.ok && body?.status === 'ok' && body?.platform === 'hermes-agent';
    return {
      ok,
      status: response.status,
      ...(ok ? {} : { code: response.ok ? 'unexpected_response' : 'http_error' }),
    };
  } catch (error) {
    return { ok: false, code: failureCode(error) };
  }
}

async function checkAzureOpenAI(env, fetchImpl, timeout) {
  const endpoint = String(env.AZURE_OPENAI_ENDPOINT || '').replace(/\/+$/, '');
  const apiKey = env.AZURE_OPENAI_API_KEY;
  if (!endpoint || !apiKey) return { ok: false, kind: 'azure-openai', code: 'missing_config' };

  try {
    // The v1 model catalog is authenticated but does not run billable inference.
    // A successful non-empty response proves DNS/TLS, provider reachability, and
    // that the configured credential is accepted.
    const response = await fetchImpl(`${endpoint}/openai/v1/models`, {
      method: 'GET',
      headers: { 'api-key': apiKey },
      signal: AbortSignal.timeout(timeout),
    });
    const body = await responseJson(response);
    const ok = response.ok && Array.isArray(body?.data) && body.data.length > 0;
    return {
      ok,
      kind: 'azure-openai',
      status: response.status,
      ...(ok ? {} : { code: response.ok ? 'unexpected_response' : 'http_error' }),
    };
  } catch (error) {
    return { ok: false, kind: 'azure-openai', code: failureCode(error) };
  }
}

async function checkOpenRouter(env, fetchImpl, timeout) {
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) return { ok: false, kind: 'openrouter', code: 'missing_config' };

  try {
    const response = await fetchImpl('https://openrouter.ai/api/v1/auth/key', {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeout),
    });
    const body = await responseJson(response);
    const ok = response.ok && body !== null;
    return {
      ok,
      kind: 'openrouter',
      status: response.status,
      ...(ok ? {} : { code: response.ok ? 'unexpected_response' : 'http_error' }),
    };
  } catch (error) {
    return { ok: false, kind: 'openrouter', code: failureCode(error) };
  }
}

async function checkProvider(env, fetchImpl, timeout, kind) {
  if (kind === 'openai-compatible') {
    if (!env.OPENAI_COMPATIBLE_BASE_URL || !env.OPENAI_COMPATIBLE_API_KEY) return { ok: false, kind, code: 'missing_config' };
    try {
      const response = await fetchImpl(`${env.OPENAI_COMPATIBLE_BASE_URL.replace(/\/+$/, '')}/models`, {
        headers: { authorization: `Bearer ${env.OPENAI_COMPATIBLE_API_KEY}` },
        signal: AbortSignal.timeout(timeout),
      });
      const body = await responseJson(response);
      const model = String(env.STEWARD_MODEL || '').replace(/^openai-compatible\//, '');
      const ok = response.ok && Array.isArray(body?.data) && (model ? body.data.some((m) => m.id === model) : body.data.length > 0);
      return { ok, kind, status: response.status, ...(ok ? {} : { code: response.ok ? 'model_not_found' : 'http_error' }) };
    } catch (error) { return { ok: false, kind, code: failureCode(error) }; }
  }
  if (kind === 'azure-openai') return checkAzureOpenAI(env, fetchImpl, timeout);
  if (kind === 'openrouter') return checkOpenRouter(env, fetchImpl, timeout);
  return { ok: false, kind, code: kind === 'none' ? 'missing_config' : 'unsupported_provider' };
}

export async function readiness({ env = process.env, fetchImpl = fetch } = {}) {
  const timeout = timeoutMs(env);
  const kind = providerKind(env);
  const [hermes, provider] = await Promise.all([
    checkHermes(env, fetchImpl, timeout),
    checkProvider(env, fetchImpl, timeout, kind),
  ]);
  const ready = hermes.ok && provider.ok;

  return {
    ready,
    service: 'hermes-agent',
    provider: kind,
    checks: { hermes, provider },
  };
}
