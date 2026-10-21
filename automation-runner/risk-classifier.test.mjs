import assert from 'node:assert/strict';
import test from 'node:test';

import { planRiskClassification, resolveRiskClassifierMode, runRiskClassifier } from './risk-classifier.mjs';

test('defaults to observe and never promotes unknown values', () => {
  assert.equal(resolveRiskClassifierMode(), 'observe');
  assert.equal(resolveRiskClassifierMode('junk'), 'observe');
  assert.equal(resolveRiskClassifierMode('dispatch'), 'dispatch');
});

test('only confirmed, unblocked triage tickets become human-gated ready tickets', () => {
  const actions = planRiskClassification([
    { repo: 'a/b', number: 1, labels: ['loop:triage', 'triage:confirmed'] },
    { repo: 'a/b', number: 2, labels: ['loop:triage'] },
    { repo: 'a/b', number: 3, labels: ['loop:triage', 'triage:confirmed', 'needs-human'] },
  ]);
  assert.deepEqual(actions, [{ repo: 'a/b', number: 1, tier: 'T2', add: ['risk:t2', 'loop:ready'], remove: ['loop:triage'] }]);
});

test('observe writes nothing; dispatch adds before removing the prior loop label', async () => {
  const calls = [];
  const octokit = { issues: {
    listForRepo: async () => ({ data: [{ number: 1, labels: [{ name: 'loop:triage' }, { name: 'triage:confirmed' }] }] }),
    addLabels: async (args) => calls.push(['add', args]),
    removeLabel: async (args) => calls.push(['remove', args]),
  } };
  const registry = { projects: { x: { repos: ['a/b'] } } };
  await runRiskClassifier({ octokit, registry, mode: 'observe' });
  assert.equal(calls.length, 0);
  const result = await runRiskClassifier({ octokit, registry, mode: 'dispatch' });
  assert.equal(result.classified, 1);
  assert.deepEqual(calls.map(([kind]) => kind), ['add', 'remove']);
  assert.deepEqual(calls[0][1].labels, ['risk:t2', 'loop:ready']);
  assert.equal(calls[1][1].name, 'loop:triage');
});
