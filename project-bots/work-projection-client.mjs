function upstreamError(message, statusCode = 502) {
  return Object.assign(new Error(String(message || 'Work Projection request failed').slice(0, 500)), { statusCode });
}

function requiredSourcesFresh(item) {
  const sources = item?.derived?.freshness || {};
  return ["github", "steward"].every((source) => sources[source])
    && Object.values(sources).every((status) => status && status.available !== false && status.stale !== true);
}

export async function listWorkProjection({
  baseUrl,
  token,
  timeoutMs = 5000,
  maxItems = 2000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const root = String(baseUrl || '').replace(/\/+$/, '');
  const bearer = String(token || '');
  if (!root || !bearer) throw upstreamError('Work Projection is not configured', 503);

  const statusController = new AbortController();
  const statusTimer = setTimeout(() => statusController.abort(), Math.max(10, Number(timeoutMs) || 5000));
  try {
    const response = await fetchImpl(`${root}/api/work/status`, { headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' }, signal: statusController.signal });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw upstreamError(body?.error || `Work Projection status HTTP ${response.status}`, response.status);
    const sources = body?.sources || {};
    if (!["github", "steward"].every((source) => sources[source]) || !Object.values(sources).every((status) => status && status.available !== false && status.stale !== true)) {
      throw upstreamError('Work Projection required sources are stale or unavailable', 503);
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw upstreamError('Work Projection status request timed out', 504);
    throw error;
  } finally {
    clearTimeout(statusTimer);
  }

  const items = [];
  let cursor = null;
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(10, Number(timeoutMs) || 5000));
    try {
      const response = await fetchImpl(`${root}/api/work/items?${query}`, {
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw upstreamError(body?.error || `Work Projection HTTP ${response.status}`, response.status);
      if (!body || !Array.isArray(body.items)) throw upstreamError('Work Projection returned an invalid page');
      for (const item of body.items) {
        if (!item || typeof item.key !== 'string' || !/^[0-9a-f]{64}$/.test(String(item.projectionVersion || ''))) {
          throw upstreamError('Work Projection returned an invalid work item');
        }
        if (!requiredSourcesFresh(item)) throw upstreamError('Work Projection required sources are stale or unavailable', 503);
        items.push(item);
        if (items.length > maxItems) throw upstreamError(`Work Projection exceeded the ${maxItems} item safety limit`, 503);
      }
      cursor = body.nextCursor || null;
      if (!cursor) return items;
    } catch (error) {
      if (error?.name === 'AbortError') throw upstreamError('Work Projection request timed out', 504);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw upstreamError('Work Projection exceeded the pagination safety limit', 503);
}
