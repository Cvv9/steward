import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('./public/app/page-projects-ops.jsx', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('function wdRepoName'), source.indexOf('function IncidentHubProjectStatus')), context);
const { matchIncidentHubProject, incidentHubStatusLabel } = context;
const row = { projectId: 'health-1', github: { owner: 'org', name: 'api' }, state: 'healthy' };
const snapshot = { configured: true, projects: [row] };
const project = { repos: { api: 'Org/API.git' } };
test('health links match explicit IDs or a unique repository', () => {
  assert.equal(matchIncidentHubProject(project, snapshot), row);
  assert.equal(matchIncidentHubProject({ incidentHubProjectId: row.projectId }, snapshot), row);
});
test('missing explicit links and intentional unlink never silently fall back', () => {
  assert.equal(matchIncidentHubProject({ ...project, incidentHubProjectId: 'missing' }, snapshot), null);
  assert.equal(matchIncidentHubProject({ ...project, incidentHubProjectId: '' }, snapshot), null);
});
test('loading, outage, missing source and ambiguous sources have distinct statuses', () => {
  assert.equal(incidentHubStatusLabel(project, null), 'Checking health…');
  assert.equal(incidentHubStatusLabel(project, { error: 'offline' }), 'Health unavailable');
  assert.equal(incidentHubStatusLabel(project, { configured: false }), 'Health not configured');
  assert.equal(incidentHubStatusLabel({ incidentHubProjectId: 'missing' }, snapshot), 'Health source missing');
  const multiple = { configured: true, projects: [row, { ...row, projectId: 'health-2' }] };
  assert.equal(matchIncidentHubProject(project, multiple), null);
  assert.equal(incidentHubStatusLabel(project, multiple), 'Choose health source');
  assert.equal(incidentHubStatusLabel({ repos: {} }, snapshot), 'Health not linked');
});
test('Edit submits the saved identity and retains link selection', () => {
  assert.match(source, /editingId \? \{ id: editingId \}/);
  assert.match(source, /setIncidentHubProjectId\(p.incidentHubProjectId \?\? null\)/);
});
