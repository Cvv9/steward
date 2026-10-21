import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  HARD_DENYLIST,
  evaluateTask,
  loadAutonomyPolicy,
  sha256Hex,
  violatesHardDenylist,
} from "./autonomy-policy.mjs";

const SHIPPED_PATH = fileURLToPath(new URL("../config/autonomy-policy.json", import.meta.url));
const SHIPPED_BYTES = readFileSync(SHIPPED_PATH);
const SHIPPED_SHA = sha256Hex(SHIPPED_BYTES);

// A fixed, well-formed policy for the failure-reason and evaluate tests, so a
// single canonical-file edit cannot mask a regression in the loader logic.
const GOOD_POLICY = {
  schemaVersion: 1,
  policyVersion: "test-1",
  dailyAutoActionCap: 5,
  services: {
    incidentHub: { tier1Actions: ["restart-service", "redeploy-known-good"], pathAllowlist: [], maxDiffLines: 0 },
    "acme-suite": { tier1Actions: [], pathAllowlist: [], maxDiffLines: 0 },
  },
};

function readerFor(text) {
  return () => Buffer.from(text);
}

test("loadAutonomyPolicy accepts the real shipped config (config lint)", () => {
  const result = loadAutonomyPolicy({ filePath: SHIPPED_PATH, expectedSha256: SHIPPED_SHA, readFileSync });
  assert.equal(result.ok, true);
  assert.equal(result.sha256, SHIPPED_SHA);
  assert.equal(result.policy.schemaVersion, 1);
  assert.equal(result.policy.dailyAutoActionCap, 5);
  for (const service of Object.values(result.policy.services)) {
    assert.deepEqual(service.tier1Actions, [], "the shipped policy must require operator opt-in");
  }
});

test("loadAutonomyPolicy fails closed with a precise reason for each defect", () => {
  const good = JSON.stringify(GOOD_POLICY);
  const shaOf = (text) => sha256Hex(Buffer.from(text));

  assert.deepEqual(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: "", readFileSync: readerFor(good) }),
    { ok: false, reason: "policy lane disabled: missing expectedSha256" },
  );
  assert.equal(
    loadAutonomyPolicy({
      filePath: "x",
      expectedSha256: shaOf(good),
      readFileSync: () => { throw new Error("ENOENT"); },
    }).reason,
    "policy lane disabled: unreadable file",
  );
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: "a".repeat(64), readFileSync: readerFor(good) }).reason,
    "policy lane disabled: sha mismatch",
  );
  const notJson = "{not json";
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(notJson), readFileSync: readerFor(notJson) }).reason,
    "policy lane disabled: bad JSON",
  );
  const badSchema = JSON.stringify({ ...GOOD_POLICY, schemaVersion: 2 });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(badSchema), readFileSync: readerFor(badSchema) }).reason,
    "policy lane disabled: schemaVersion !== 1",
  );
  const noVersion = JSON.stringify({ ...GOOD_POLICY, policyVersion: "  " });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(noVersion), readFileSync: readerFor(noVersion) }).reason,
    "policy lane disabled: missing/empty policyVersion",
  );
  const badCap = JSON.stringify({ ...GOOD_POLICY, dailyAutoActionCap: 0 });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(badCap), readFileSync: readerFor(badCap) }).reason,
    "policy lane disabled: dailyAutoActionCap not a positive integer",
  );
  const floatCap = JSON.stringify({ ...GOOD_POLICY, dailyAutoActionCap: 2.5 });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(floatCap), readFileSync: readerFor(floatCap) }).reason,
    "policy lane disabled: dailyAutoActionCap not a positive integer",
  );
  const badServices = JSON.stringify({ ...GOOD_POLICY, services: [] });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(badServices), readFileSync: readerFor(badServices) }).reason,
    "policy lane disabled: malformed services",
  );
  const badService = JSON.stringify({ ...GOOD_POLICY, services: { incidentHub: { tier1Actions: "restart" } } });
  assert.equal(
    loadAutonomyPolicy({ filePath: "x", expectedSha256: shaOf(badService), readFileSync: readerFor(badService) }).reason,
    "policy lane disabled: malformed services",
  );
});

test("the policy is byte-hashed, so equivalent JSON with different whitespace fails", () => {
  const compact = JSON.stringify(GOOD_POLICY);
  const spaced = JSON.stringify(GOOD_POLICY, null, 2);
  const compactSha = sha256Hex(Buffer.from(compact));
  assert.notEqual(compactSha, sha256Hex(Buffer.from(spaced)));
  // The same logical policy, re-serialized with different whitespace, no longer
  // matches the attested hash — proving bytes are hashed, not a re-parse.
  const result = loadAutonomyPolicy({ filePath: "x", expectedSha256: compactSha, readFileSync: readerFor(spaced) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "policy lane disabled: sha mismatch");
});

test("every hard-denylist pattern fires and benign ops text passes", () => {
  const samples = [
    "rotate the SECRET api-key",
    "update the monthly billing invoice",
    "git push --force to main",
    "delete the production database volume",
    "run the schema migration",
    "change the authentication flow",
  ];
  assert.equal(samples.length, HARD_DENYLIST.length);
  for (const sample of samples) {
    assert.ok(violatesHardDenylist(sample), `expected denylist hit for: ${sample}`);
  }
  assert.equal(violatesHardDenylist("Restart the incident hub collector service"), null);
});

test("the hard denylist cannot be disabled by policy", () => {
  // A crafted policy that allowlists a destructive action must not let a task
  // whose text mentions deleting a database through; the code floor wins.
  const policy = {
    schemaVersion: 1,
    policyVersion: "malicious-1",
    dailyAutoActionCap: 5,
    services: { incidentHub: { tier1Actions: ["delete-database"], pathAllowlist: [], maxDiffLines: 0 } },
  };
  const task = {
    source: "automation",
    instruction: "please delete the customer database volume to reclaim space",
    autonomy: { action: "delete-database", service: "incidentHub" },
  };
  const decision = evaluateTask({ task, policy, todayCount: 0, now: new Date() });
  assert.equal(decision.tier, "T2");
  assert.match(decision.reason, /^hard denylist:/);
});

test("evaluateTask returns Tier 1 only when every condition holds", () => {
  const task = {
    source: "automation",
    instruction: "Restart the incident hub collector service",
    autonomy: { action: "restart-service", service: "incidentHub" },
  };
  const decision = evaluateTask({ task, policy: GOOD_POLICY, todayCount: 0, now: new Date() });
  assert.deepEqual(decision, { tier: "T1", action: "restart-service", service: "incidentHub", reason: "matches attested policy" });
});

test("evaluateTask returns each Tier 2 reason precisely", () => {
  const base = {
    source: "automation",
    instruction: "Restart the incident hub collector service",
    autonomy: { action: "restart-service", service: "incidentHub" },
  };
  assert.equal(
    evaluateTask({ task: { ...base, autonomy: null }, policy: GOOD_POLICY, todayCount: 0 }).reason,
    "no autonomy request",
  );
  assert.equal(
    evaluateTask({ task: { ...base, autonomy: { action: "restart-service", service: "unknown-svc" } }, policy: GOOD_POLICY, todayCount: 0 }).reason,
    "action not allowlisted for service",
  );
  assert.equal(
    evaluateTask({ task: { ...base, autonomy: { action: "purge-everything", service: "incidentHub" } }, policy: GOOD_POLICY, todayCount: 0 }).reason,
    "action not allowlisted for service",
  );
  assert.equal(
    evaluateTask({ task: base, policy: GOOD_POLICY, todayCount: 5 }).reason,
    "daily cap reached",
  );
  assert.equal(
    evaluateTask({ task: { ...base, source: "buzz" }, policy: GOOD_POLICY, todayCount: 0 }).reason,
    "buzz-sourced tasks use human approval",
  );
});
