export function configuredCompatibleModels(env = process.env) {
  return [...new Set(String(env.OPENAI_COMPATIBLE_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean))];
}

// Preserve OpenAI tool calls, usage, and streaming deltas for Hermes tools.
export async function callOpenAICompatible(body, { env = process.env, fetchImpl = fetch, signal } = {}) {
  const baseUrl = String(env.OPENAI_COMPATIBLE_BASE_URL || '').replace(/\/+$/, '');
  if (!baseUrl) throw new Error('OPENAI_COMPATIBLE_BASE_URL is not set');
  if (!env.OPENAI_COMPATIBLE_API_KEY) throw new Error('OPENAI_COMPATIBLE_API_KEY is not set');
  const model = String(body.model || '').replace(/^openai-compatible\//, '');
  if (!model || !configuredCompatibleModels(env).includes(model)) {
    throw Object.assign(new Error('OpenAI-compatible model is not configured'), { statusCode: 400 });
  }
  const response = await fetchImpl(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_COMPATIBLE_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, model }),
    signal: signal || AbortSignal.timeout(Number(env.PROVIDER_TIMEOUT_MS || 600000)),
  });
  // Upstream bodies can include credentials; never reflect them into logs/errors.
  if (!response.ok) throw new Error(`OpenAI-compatible provider HTTP ${response.status}`);
  return response;
}
