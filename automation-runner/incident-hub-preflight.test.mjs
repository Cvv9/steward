import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIncidentHubWorkflow } from './incident-hub-preflight.mjs';

const env = { AUTOMATION_INCIDENT_HUB_MODE: 'dispatch', AUTOMATION_INCIDENT_HUB_REPOS: 'Owner/repo', GITHUB_TOKEN: 'secret-github', INCIDENT_HUB_API_TOKEN: 'secret-incident-hub', STEWARD_CONTROL_API_TOKEN: 'secret-steward', INCIDENT_HUB_API_URL: 'https://incident-hub.example/api', STEWARD_CONTROL_URL: 'http://steward-control:8792' };
test('detects the disabled production configuration without leaking credentials', async () => {
  const result = await checkIncidentHubWorkflow({ ...env, AUTOMATION_INCIDENT_HUB_MODE: 'off', AUTOMATION_INCIDENT_HUB_REPOS: '' }, async () => Response.json({}));
  assert.equal(result.ready, false);
  assert.deepEqual(result.checks.slice(0, 2).map(c => c.ok), [false, false]);
  assert.ok(!JSON.stringify(result).includes('secret-'));
});
test('checks authenticated read paths only', async () => {
  const urls = [];
  const result = await checkIncidentHubWorkflow(env, async (url, options) => {
    urls.push(url);
    assert.equal(options.method, undefined);
    if (url.includes('/v1/projects')) return Response.json({ data: { items: [] } });
    if (url.endsWith('/health')) return Response.json({ status: 'ok' });
    if (url.endsWith('/registry-cleanups')) return Response.json({ items: [] });
    return Response.json([]);
  }, async () => JSON.stringify([{ repos: { source: 'Owner/repo' } }]));
  assert.equal(result.ready, true);
  assert.equal(urls.length, 4);
});
test('missing execution registry coverage blocks readiness even when APIs work', async () => {
  const result = await checkIncidentHubWorkflow(env, async url => Response.json(url.includes('/v1/projects') ? {data:{items:[]}} : url.endsWith('/health') ? {status:'ok'} : url.endsWith('/registry-cleanups') ? {items:[]} : []), async () => '[]');
  assert.equal(result.ready, false);
  assert.equal(result.checks.find(c => c.name === 'steward-repository-coverage').ok, false);
});
test('rejects denied upstream access and malformed allowlists', async () => {
  const result = await checkIncidentHubWorkflow({ ...env, AUTOMATION_INCIDENT_HUB_REPOS: '../bad/repo' }, async () => new Response('{}', { status: 403 }));
  assert.equal(result.ready, false);
  assert.ok(!result.checks.some(c => c.name.startsWith('github:')));
});
