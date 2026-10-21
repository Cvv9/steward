const READ_QUERY_KEYS = new Set(['project', 'phase', 'attention', 'active', 'limit', 'cursor']);
const UI_ACTIONS = new Set(['submit', 'deny', 'cancel']);
const PRIVILEGED_ACTIONS = new Set(['approve', 'steer']);

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readRequestJson(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('request body too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON'), { statusCode: 400 });
  }
}

async function readResponseJson(response, maxBytes) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw Object.assign(new Error('upstream response too large'), { statusCode: 502 });
      }
      chunks.push(Buffer.from(value));
    }
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('upstream returned invalid JSON'), { statusCode: 502 });
  }
}

function actionValidation(body) {
  const action = String(body?.action || '');
  if (PRIVILEGED_ACTIONS.has(action)) {
    throw Object.assign(new Error(`${action} requires the verified Buzz or Steward approval channel`), { statusCode: 403 });
  }
  if (!UI_ACTIONS.has(action)) throw Object.assign(new Error('unsupported workspace action'), { statusCode: 400 });
  if (!/^[0-9a-f]{64}$/.test(String(body?.expectedProjectionVersion || ''))) {
    throw Object.assign(new Error('expectedProjectionVersion is required'), { statusCode: 400 });
  }
}

export function createWorkRouter({
  authCheck,
  ledgerUrl,
  ledgerToken,
  stewardUrl,
  stewardToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = 5000,
  maxRequestBytes = 64 * 1024,
  maxResponseBytes = 1024 * 1024,
} = {}) {
  const ledgerRoot = String(ledgerUrl || '').replace(/\/+$/, '');
  const stewardRoot = String(stewardUrl || '').replace(/\/+$/, '');

  async function upstream(target, token, options = {}) {
    if (!target || !token) throw Object.assign(new Error('work upstream is not configured'), { statusCode: 503 });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(10, Number(timeoutMs) || 5000));
    try {
      const response = await fetchImpl(target, {
        method: options.method || 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(options.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: controller.signal,
      });
      return { status: response.status, body: await readResponseJson(response, maxResponseBytes) };
    } catch (error) {
      if (error?.name === 'AbortError') throw Object.assign(new Error('work upstream timed out'), { statusCode: 503 });
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return async function workRouter(req, res, url) {
    const pathname = url.pathname;
    const isList = pathname === '/api/work/items' && req.method === 'GET';
    const itemMatch = /^\/api\/work\/items\/([^/]+)$/.exec(pathname);
    const isStatus = pathname === '/api/work/status' && req.method === 'GET';
    const isAction = pathname === '/api/work/actions' && req.method === 'POST';
    const evidenceMatch = /^\/work\/evidence\/(STW-[0-9]{8}-[A-F0-9]{8})$/.exec(pathname);
    const isEvidence = Boolean(evidenceMatch && req.method === 'GET');
    if (!isList && !(itemMatch && req.method === 'GET') && !isStatus && !isAction && !isEvidence) return false;

    if (!(await authCheck(req))) {
      json(res, 401, { error: 'unauthorized' });
      return true;
    }
    try {
      let result;
      if (isEvidence) {
        result = await upstream(`${stewardRoot}/integrations/steward/v1/tasks/${evidenceMatch[1]}`, stewardToken);
        if (result.status !== 200) { json(res, result.status, result.body); return true; }
        const task = result.body.task || result.body;
        const text = [
          `Task evidence — ${task.id}`,
          `Status: ${task.status}`,
            task.buzz?.rootEventId ? `Current conversation: ${task.buzz.rootEventId}` : 'Conversation delivery is pending.',
            ...(task.buzzThreadHistory || []).map(thread => `Previous conversation retained: ${thread.rootEventId} (${thread.reason})`),
          task.retryOf ? `Fresh attempt linked to: ${task.retryOf}` : '',
          '', 'PERMISSION REQUEST', task.approval?.action || 'No approval is currently requested.',
          task.approval?.risk || '',
          task.approval?.id ? `Current decision: ${task.approval.id}` : '',
          '', 'PREPARED PATCH PREVIEW (bounded; may omit content)' , task.approval?.diff || 'No prepared patch is available.',
            `Complete publication tree digest: ${task.approval?.contentDigest || 'unavailable; a fresh approval is required'}`,
            'The approval is bound to the complete Git tree, including new file contents. This page displays a bounded preview.',
          '', 'VERIFICATION', task.verification || 'No completion verification is recorded.',
          '', 'This view is read-only. Use the current decision in the task’s Buzz thread to approve or dismiss.',
        ].filter(line => line !== undefined).join('\n');
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; frame-ancestors 'self'" });
        res.end(text); return true;
      } else if (isList) {
        const query = new URLSearchParams();
        for (const [key, value] of url.searchParams) if (READ_QUERY_KEYS.has(key)) query.append(key, value);
        result = await upstream(`${ledgerRoot}/api/work/items${query.size ? `?${query}` : ''}`, ledgerToken);
      } else if (itemMatch) {
        const ref = decodeURIComponent(itemMatch[1]);
        result = await upstream(`${ledgerRoot}/api/work/items/${encodeURIComponent(ref)}`, ledgerToken);
      } else if (isStatus) {
        result = await upstream(`${ledgerRoot}/api/work/status`, ledgerToken);
      } else {
        const body = await readRequestJson(req, maxRequestBytes);
        actionValidation(body);
        result = await upstream(`${stewardRoot}/integrations/steward/v1/work-actions`, stewardToken, { method: 'POST', body });
      }
      json(res, result.status, result.body);
    } catch (error) {
      json(res, Number(error?.statusCode || 503), { error: String(error?.message || 'work upstream unavailable').slice(0, 500) });
    }
    return true;
  };
}
