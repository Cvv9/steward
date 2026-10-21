const urls = {
  agent: (process.env.HERMES_AGENT_URL || 'http://hermes-agent:8642').replace(/\/$/, ''),
  workspace: (process.env.HERMES_WORKSPACE_URL || 'http://hermes-workspace:3000').replace(/\/$/, ''),
  workspaceUi: (process.env.WORKSPACE_UI_URL || 'http://workspace-ui:8791').replace(/\/$/, ''),
  projectManager: (process.env.PROJECT_MANAGER_URL || 'http://project-manager:8790').replace(/\/$/, ''),
  providerGateway: (process.env.PROVIDER_GATEWAY_URL || 'http://provider-gateway:8787').replace(/\/$/, ''),
};

const providerToken = process.env.PROVIDER_GATEWAY_API_KEY || 'hermes-compat-provider-key';
const attempts = boundedInteger(process.env.HERMES_COMPAT_ATTEMPTS, 30, 1, 60);
const retryDelayMs = boundedInteger(process.env.HERMES_COMPAT_RETRY_DELAY_MS, 1_500, 100, 10_000);
const requestTimeoutMs = boundedInteger(process.env.HERMES_COMPAT_REQUEST_TIMEOUT_MS, 5_000, 500, 30_000);

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, parsed));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function excerpt(value, limit = 300) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    redirect: 'follow',
    ...options,
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
  const text = await response.text();
  return { response, text };
}

function parseJson(label, text) {
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('expected a JSON object');
    }
    return value;
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error.message}; body=${excerpt(text)}`);
  }
}

function requireStatus(label, response, expected) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  if (!statuses.includes(response.status)) {
    throw new Error(`${label} returned HTTP ${response.status}; expected ${statuses.join(' or ')}`);
  }
}

async function retry(label, check) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const detail = await check();
      console.log(`ok - ${label}${detail ? ` (${detail})` : ''}`);
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 1 || attempt % 5 === 0 || attempt === attempts) {
        console.warn(`retry ${attempt}/${attempts} - ${label}: ${error.message}`);
      }
      if (attempt < attempts) await delay(retryDelayMs);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${lastError?.message || 'unknown error'}`);
}

async function responsiveRoot(label, baseUrl) {
  const { response, text } = await request(`${baseUrl}/`);
  if (response.status < 200 || response.status >= 400) {
    throw new Error(`HTTP ${response.status}; body=${excerpt(text)}`);
  }
  if (!text.trim()) throw new Error('response body was empty');
  return `HTTP ${response.status}`;
}

async function main() {
  console.log('Running Hermes compatibility smoke checks with non-production credentials.');

  await retry('Hermes Agent health contract', async () => {
    const { response, text } = await request(`${urls.agent}/health`);
    requireStatus('Hermes Agent /health', response, 200);
    const body = parseJson('Hermes Agent /health', text);
    if (body.status !== 'ok') throw new Error(`expected status="ok", got ${JSON.stringify(body.status)}`);
    if (body.platform !== 'hermes-agent') {
      throw new Error(`expected platform="hermes-agent", got ${JSON.stringify(body.platform)}`);
    }
    return `${body.platform}:${body.status}`;
  });

  await retry('Hermes Workspace HTTP response', () => responsiveRoot('Hermes Workspace', urls.workspace));
  await retry("Steward's Workspace UI HTTP response", () => responsiveRoot("Steward's Workspace UI", urls.workspaceUi));
  await retry('project-manager HTTP response', () => responsiveRoot('project-manager', urls.projectManager));

  await retry('provider-gateway health response', async () => {
    const { response, text } = await request(`${urls.providerGateway}/health`);
    requireStatus('provider-gateway /health', response, 200);
    parseJson('provider-gateway /health', text);
    return 'HTTP 200 JSON';
  });

  await retry('provider-gateway authenticated model catalogue', async () => {
    const { response, text } = await request(`${urls.providerGateway}/v1/models`, {
      headers: { authorization: `Bearer ${providerToken}` },
    });
    requireStatus('provider-gateway /v1/models', response, 200);
    const body = parseJson('provider-gateway /v1/models', text);
    if (!Array.isArray(body.data)) throw new Error('expected an OpenAI-compatible data array');
    return `${body.data.length} models`;
  });

  await retry('provider-gateway readiness fails closed without provider credentials', async () => {
    const { response, text } = await request(`${urls.providerGateway}/ready`);
    requireStatus('provider-gateway /ready', response, [503, 424]);
    const body = parseJson('provider-gateway /ready', text);
    if (body.ready !== false) throw new Error(`expected ready=false, got ${JSON.stringify(body.ready)}`);
    return `HTTP ${response.status}, ready=false`;
  });

  console.log('Hermes compatibility smoke checks passed.');
}

main().catch((error) => {
  console.error(`Hermes compatibility smoke checks failed: ${error.message}`);
  process.exitCode = 1;
});
