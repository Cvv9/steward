import assert from 'node:assert/strict';
import test from 'node:test';
import { IntelligenceService } from './service.mjs';
import { INDEX_VERSION } from './parser.mjs';

const repo = 'acme/example';
const sha = 'a'.repeat(40);
function fixture(state, generation = {sha, generation: 1, indexVersion: INDEX_VERSION, drift: []}) {
  return new IntelligenceService({
    store: {repository: () => state, loadGeneration: async () => generation},
    catalog: [{repo, projectId: 'EXAMPLE'}], indexer: {}, git: {},
  });
}

test('a matching SHA cannot certify an obsolete or absent parser version', () => {
  for (const indexVersion of [INDEX_VERSION - 1, undefined]) {
    const service = fixture({indexedSha: sha, remoteSha: sha, status: 'current', indexVersion});
    assert.equal(service.freshness(repo).fresh, false);
  }
  assert.equal(fixture({indexedSha: sha, remoteSha: sha, status: 'current', indexVersion: INDEX_VERSION}).freshness(repo).fresh, true);
});

test('historical drift stays readable but cannot borrow the current generation freshness', async () => {
  const historical = {sha: 'b'.repeat(40), generation: 1, indexVersion: INDEX_VERSION, drift: [{kind: 'historical'}]};
  const service = fixture({indexedSha: sha, remoteSha: sha, status: 'current', indexVersion: INDEX_VERSION}, historical);
  const result = await service.drift(repo, historical.sha);
  assert.equal(result.freshness.fresh, false);
  assert.equal(result.sha, historical.sha);
  assert.deepEqual(result.findings, historical.drift);
});

test('drift requires the loaded generation parser version as well as current state', async () => {
  const service = fixture({indexedSha: sha, remoteSha: sha, status: 'current', indexVersion: INDEX_VERSION}, {sha, generation: 1, indexVersion: INDEX_VERSION - 1, drift: []});
  assert.equal((await service.drift(repo, sha)).freshness.fresh, false);
});
