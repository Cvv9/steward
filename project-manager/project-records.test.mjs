import assert from 'node:assert/strict';
import test from 'node:test';
import { consolidateProjects, saveProject } from './project-records.mjs';

const original = { id: 'example-app', name: 'Example App', repos: { api: 'Org/api', web: 'Org/web' }, enabled: false, plannerModel: 'custom-model', customSetting: { retained: true } };
const duplicate = { ...original, id: 'org-example-app', organization: 'Org', incidentHubProjectId: 'health-1' };

test('consolidates exact duplicates preserving original identity, settings, folder and health', () => {
  const records = [original, duplicate];
  const result = consolidateProjects(records);
  assert.deepEqual(result, [{ ...original, incidentHubProjectId: 'health-1' }]);
  assert.deepEqual(consolidateProjects(result), result);
  assert.equal(records.length, 2);
  assert.equal(original.incidentHubProjectId, undefined);
});
test('repository identity ignores order, labels and GitHub casing', () => {
  assert.equal(consolidateProjects([original, { ...duplicate, name: ' EXAMPLE APP ', repos: { frontend: 'org/WEB.git', backend: 'org/API' } }]).length, 1);
});
test('same names with different repository sets or conflicting health links stay separate', () => {
  assert.equal(consolidateProjects([original, { ...duplicate, repos: { api: 'OtherOrg/api' } }]).length, 2);
  assert.equal(consolidateProjects([{ ...original, incidentHubProjectId: 'health-2' }, duplicate]).length, 2);
  assert.equal(consolidateProjects([{ ...original, incidentHubProjectId: '' }, duplicate]).length, 2);
});
test('editing a legacy ID updates in place and preserves automation metadata', () => {
  const { project, projects } = saveProject([original], { id: original.id, name: 'Renamed', repos: original.repos, incidentHubProjectId: 'health-1' });
  assert.equal(projects.length, 1);
  assert.equal(project.id, original.id);
  assert.equal(project.name, 'Renamed');
  assert.equal(project.enabled, false);
  assert.equal(project.plannerModel, 'custom-model');
  assert.deepEqual(project.customSetting, original.customSetting);
  assert.equal(project.organization, undefined);
});
test('old clients without an ID reuse an exact match instead of duplicating it', () => {
  const result = saveProject([original], { name: original.name, repos: original.repos, incidentHubProjectId: 'health-1' });
  assert.equal(result.projects.length, 1);
  assert.equal(result.project.id, original.id);
});
test('stale duplicate edit targets the retained record and keeps its health on unrelated edits', () => {
  const result = saveProject([original, duplicate], { id: duplicate.id, name: original.name, repos: original.repos });
  assert.equal(result.projects.length, 1);
  assert.equal(result.project.id, original.id);
  assert.equal(result.project.incidentHubProjectId, 'health-1');
});
test('explicit unlink is retained and unknown IDs or colliding new projects cannot overwrite', () => {
  assert.equal(saveProject([duplicate], { id: duplicate.id, name: duplicate.name, repos: duplicate.repos, incidentHubProjectId: '' }).project.incidentHubProjectId, '');
  assert.throws(() => saveProject([original], { ...original, id: 'missing' }), /no longer exists/);
  assert.throws(() => saveProject([duplicate], { name: duplicate.name, repos: { api: 'Org/different' } }), /already exists/);
});
