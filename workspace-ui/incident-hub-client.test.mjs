import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createIncidentHubClient, normalizeIncidentHubOverview } from './incident-hub-client.mjs';

const upstream = {
  data: {
    generatedAt: 1234,
    counts: { projects: 1, endpoints: 1, openIncidents: 2, downEndpoints: 1 },
    projects: [{
      project: {
        projectId: 'project-1', slug: 'project-one', displayName: 'Project One',
        github: { repositoryId: 42, owner: 'owner', name: 'repo', visibility: 'private' },
      },
      state: 'critical',
      openIncidentCount: 2,
      endpoints: [{ service: 'api', url: 'https://secret.example', currentCheck: { state: 'down', readiness: 'failed', lastCheckedAt: 1200 } }],
    }],
  },
};

test('normalizes only the safe Incident Hub overview fields', () => {
  const result = normalizeIncidentHubOverview(upstream, 'https://incident-hub.example/path');
  assert.equal(result.dashboardUrl, 'https://incident-hub.example');
  assert.deepEqual(result.projects[0], {
    projectId: 'project-1', slug: 'project-one', displayName: 'Project One', state: 'critical', openIncidentCount: 2,
    endpoints: [{ service: 'api', state: 'down', readiness: 'failed', lastCheckedAt: 1200 }],
    github: { repositoryId: 42, owner: 'owner', name: 'repo' },
  });
  assert.equal(JSON.stringify(result).includes('secret.example'), false);
});

test('keeps the bearer server-side and caches the snapshot', async () => {
  const calls = [];
  const client = createIncidentHubClient({
    baseUrl: 'https://control.example', token: 'server-secret', dashboardUrl: 'https://incident-hub.example',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), authorization: options.headers.authorization });
      return { ok: true, json: async () => upstream };
    },
  });
  const first = await client();
  const second = await client();
  assert.equal(first, second);
  assert.deepEqual(calls, [{ url: 'https://control.example/v1/overview', authorization: 'Bearer server-secret' }]);
  assert.equal(JSON.stringify(first).includes('server-secret'), false);
});

test('reports an unconfigured connector without making a request', async () => {
  const client = createIncidentHubClient({ fetchImpl: async () => { throw new Error('should not run'); } });
  assert.deepEqual(await client(), { configured: false, reason: 'not-configured', dashboardUrl: '', counts: {}, projects: [] });
});

test('packages every local module imported by the workspace server', async () => {
  const [server, dockerfile] = await Promise.all([
    readFile(new URL('./server.mjs', import.meta.url), 'utf8'),
    readFile(new URL('./Dockerfile', import.meta.url), 'utf8'),
  ]);
  const modules = [...server.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((match) => match[1]);
  for (const modulePath of modules) {
    assert.ok(dockerfile.includes(`COPY ${modulePath} ./`), `Dockerfile must copy ${modulePath}`);
  }
});

test('renders the incident hub fleet overview on the main dashboard', async () => {
  const dashboard = await readFile(new URL('./public/app/page-dashboard.jsx', import.meta.url), 'utf8');
  assert.match(dashboard, /Incident Hub Fleet Health/);
  assert.match(dashboard, /HERMES\.incidentHubOverview\(\)/);
  assert.match(dashboard, /<IncidentHubOverviewCard snapshot=\{incidentHub\}/);
});
