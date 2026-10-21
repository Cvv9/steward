const HEALTH_STATES = new Set([
  'disabled', 'maintenance', 'critical', 'degraded', 'readiness-unverified',
  'not-applicable', 'unknown', 'healthy',
]);

function integer(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function text(value, max = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function safeDashboardUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

function normalizeEndpoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const service = text(raw.service, 80);
  if (!service) return null;
  const current = raw.currentCheck && typeof raw.currentCheck === 'object' ? raw.currentCheck : {};
  return {
    service,
    state: ['unknown', 'healthy', 'down'].includes(current.state) ? current.state : 'unknown',
    readiness: ['unverified', 'verified', 'failed'].includes(current.readiness) ? current.readiness : 'unverified',
    ...(Number.isSafeInteger(current.lastCheckedAt) ? { lastCheckedAt: current.lastCheckedAt } : {}),
  };
}

function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object' || !raw.project || typeof raw.project !== 'object') return null;
  const projectId = text(raw.project.projectId, 160);
  const slug = text(raw.project.slug, 160);
  if (!projectId || !slug) return null;
  const github = raw.project.github && typeof raw.project.github === 'object'
    ? {
        repositoryId: integer(raw.project.github.repositoryId, 0),
        owner: text(raw.project.github.owner, 100),
        name: text(raw.project.github.name, 100),
      }
    : null;
  const safeGithub = github?.repositoryId && github.owner && github.name ? github : undefined;
  return {
    projectId,
    slug,
    displayName: text(raw.project.displayName, 80) || slug,
    state: HEALTH_STATES.has(raw.state) ? raw.state : 'unknown',
    openIncidentCount: integer(raw.openIncidentCount),
    endpoints: Array.isArray(raw.endpoints) ? raw.endpoints.map(normalizeEndpoint).filter(Boolean).slice(0, 100) : [],
    ...(safeGithub ? { github: safeGithub } : {}),
  };
}

export function normalizeIncidentHubOverview(payload, dashboardUrl = '') {
  const data = payload?.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.projects)) {
    throw new Error('INCIDENT_HUB_CONTRACT_MISMATCH');
  }
  const projects = data.projects.map(normalizeProject).filter(Boolean);
  return {
    configured: true,
    generatedAt: Number.isSafeInteger(data.generatedAt) ? data.generatedAt : Date.now(),
    dashboardUrl: safeDashboardUrl(dashboardUrl),
    counts: {
      projects: integer(data.counts?.projects, projects.length),
      endpoints: integer(data.counts?.endpoints),
      openIncidents: integer(data.counts?.openIncidents),
      acknowledgedIncidents: integer(data.counts?.acknowledgedIncidents),
      regressedIncidents: integer(data.counts?.regressedIncidents),
      downEndpoints: integer(data.counts?.downEndpoints),
      unknownEndpoints: integer(data.counts?.unknownEndpoints),
    },
    projects,
  };
}

export function createIncidentHubClient({ baseUrl, token, dashboardUrl, fetchImpl = fetch, timeoutMs = 6000, cacheMs = 30000 }) {
  const apiBase = String(baseUrl || '').replace(/\/+$/, '');
  const bearer = String(token || '');
  let cached = null;
  let cachedUntil = 0;

  return async function incidentHubOverview() {
    if (!apiBase || !bearer) {
      return { configured: false, reason: 'not-configured', dashboardUrl: safeDashboardUrl(dashboardUrl), counts: {}, projects: [] };
    }
    if (cached && cachedUntil > Date.now()) return cached;

    let target;
    try {
      target = new URL(`${apiBase}/v1/overview`);
      if (target.protocol !== 'https:' && target.hostname !== '127.0.0.1' && target.hostname !== 'localhost') {
        throw new Error('INCIDENT_HUB_URL_MUST_USE_HTTPS');
      }
    } catch (err) {
      throw new Error(err.message === 'INCIDENT_HUB_URL_MUST_USE_HTTPS' ? err.message : 'INCIDENT_HUB_URL_INVALID');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(target, {
        headers: { accept: 'application/json', authorization: `Bearer ${bearer}` },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`INCIDENT_HUB_UPSTREAM_${response.status}`);
      const result = normalizeIncidentHubOverview(await response.json(), dashboardUrl);
      cached = result;
      cachedUntil = Date.now() + cacheMs;
      return result;
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error('INCIDENT_HUB_UPSTREAM_TIMEOUT');
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  };
}
