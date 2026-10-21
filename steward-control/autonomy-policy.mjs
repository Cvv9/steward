import crypto from "node:crypto";
import { readFileSync as defaultReadFileSync } from "node:fs";

export function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

// The floor beneath the policy. These patterns are enforced in code, never in
// configuration: no policy version — however correctly attested — can override,
// shrink, or disable this list. A service whose tier1Actions somehow names one
// of these still falls to Tier 2. Case-insensitive; matched against every
// free-text field the task submitter controls.
export const HARD_DENYLIST = Object.freeze([
  /secret|credential|api[ _-]?key|token/i,
  /billing|payment|invoice/i,
  /force[ -]?push|history rewrite|rebase.*--force|push.*--force/i,
  /delete.*(data|database|volume|bucket)|drop\s+table|rm\s+-rf/i,
  /migration|schema change/i,
  /auth(entication|orization)?\b/i,
]);

// Returns the source string of the first matching hard-denylist pattern, or
// null when the text is clean. Patterns carry no global flag, so `.test` is
// stateless and safe to reuse across calls.
export function violatesHardDenylist(text) {
  const value = String(text ?? "");
  for (const pattern of HARD_DENYLIST) {
    if (pattern.test(value)) return pattern.source;
  }
  return null;
}

// Deny-by-default policy loader. The raw file BYTES are hashed (never a
// re-serialized parse), so any whitespace or key-order difference from the
// attested canonical copy is a mismatch. Every failure returns a precise reason
// prefixed "policy lane disabled:" so the lane fails closed and audibly.
export function loadAutonomyPolicy({ filePath, expectedSha256, readFileSync = defaultReadFileSync }) {
  if (typeof expectedSha256 !== "string" || !expectedSha256.trim()) {
    return { ok: false, reason: "policy lane disabled: missing expectedSha256" };
  }
  let raw;
  try {
    raw = readFileSync(filePath);
  } catch {
    return { ok: false, reason: "policy lane disabled: unreadable file" };
  }
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const sha256 = sha256Hex(buffer);
  if (sha256 !== expectedSha256.trim().toLowerCase()) {
    return { ok: false, reason: "policy lane disabled: sha mismatch" };
  }
  let policy;
  try {
    policy = JSON.parse(buffer.toString("utf8"));
  } catch {
    return { ok: false, reason: "policy lane disabled: bad JSON" };
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    return { ok: false, reason: "policy lane disabled: bad JSON" };
  }
  if (policy.schemaVersion !== 1) {
    return { ok: false, reason: "policy lane disabled: schemaVersion !== 1" };
  }
  if (typeof policy.policyVersion !== "string" || !policy.policyVersion.trim()) {
    return { ok: false, reason: "policy lane disabled: missing/empty policyVersion" };
  }
  if (!Number.isInteger(policy.dailyAutoActionCap) || policy.dailyAutoActionCap <= 0) {
    return { ok: false, reason: "policy lane disabled: dailyAutoActionCap not a positive integer" };
  }
  if (!policy.services || typeof policy.services !== "object" || Array.isArray(policy.services)) {
    return { ok: false, reason: "policy lane disabled: malformed services" };
  }
  for (const service of Object.values(policy.services)) {
    if (!service || typeof service !== "object" || Array.isArray(service) || !Array.isArray(service.tier1Actions)) {
      return { ok: false, reason: "policy lane disabled: malformed services" };
    }
  }
  return { ok: true, policy, sha256 };
}

// Every free-text field the submitter controls at intake. The autonomy request,
// the raw instruction, and any attached alert strings are all inspected against
// the hard denylist so a dangerous verb cannot ride in on any of them.
function submitterText(task) {
  const parts = [task?.instruction, task?.autonomy?.action, task?.autonomy?.service];
  const alert = task?.alert;
  if (alert && typeof alert === "object") {
    parts.push(alert.primaryUrl, alert.kind, alert.severity, alert.jobId);
  }
  if (Array.isArray(task?.repositories)) parts.push(task.repositories.join(" "));
  return parts.filter((value) => typeof value === "string").join("\n");
}

// The risk classifier (§8). Returns Tier 1 ONLY when every condition holds; any
// doubt — a missing request, an un-allowlisted action, a denylisted verb, an
// exhausted cap, or a human-owned (buzz) source — fails closed to Tier 2 with a
// precise reason. Uncertainty always resolves to T2.
export function evaluateTask({ task, policy, todayCount, now }) {
  void now;
  if (task?.source === "buzz") {
    return { tier: "T2", reason: "buzz-sourced tasks use human approval" };
  }
  const autonomy = task?.autonomy;
  if (
    !autonomy
    || typeof autonomy !== "object"
    || Array.isArray(autonomy)
    || typeof autonomy.action !== "string"
    || typeof autonomy.service !== "string"
    || !autonomy.action.trim()
    || !autonomy.service.trim()
  ) {
    return { tier: "T2", reason: "no autonomy request" };
  }
  const action = autonomy.action;
  const service = autonomy.service;
  const servicePolicy = policy?.services?.[service];
  const tier1Actions = Array.isArray(servicePolicy?.tier1Actions) ? servicePolicy.tier1Actions : [];
  if (!tier1Actions.includes(action)) {
    return { tier: "T2", reason: "action not allowlisted for service" };
  }
  // Checked AFTER the allowlist so that even a policy which mistakenly (or
  // maliciously) allowlists a dangerous action cannot bypass the code-level
  // denylist floor.
  const denied = violatesHardDenylist(submitterText(task));
  if (denied) {
    return { tier: "T2", reason: `hard denylist: ${denied}` };
  }
  if (!(Number(todayCount) < policy.dailyAutoActionCap)) {
    return { tier: "T2", reason: "daily cap reached" };
  }
  return { tier: "T1", action, service, reason: "matches attested policy" };
}
