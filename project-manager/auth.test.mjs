import assert from "node:assert/strict";
import test from "node:test";

import { createSession, LoginLimiter, requiredPassword, safeEqualText, verifySession } from "./auth.mjs";

test("project-manager authentication fails closed and compares secrets exactly", () => {
  assert.throws(() => requiredPassword({}), /required/);
  assert.equal(requiredPassword({ HERMES_PASSWORD: "secret" }), "secret");
  assert.equal(safeEqualText("secret", "secret"), true);
  assert.equal(safeEqualText("secret", "secreu"), false);
});

test("sessions are unique, signed, and expire", () => {
  const first = createSession("signing-key", { now: 1000, ttlMs: 5000 });
  const second = createSession("signing-key", { now: 1000, ttlMs: 5000 });
  assert.notEqual(first, second);
  assert.equal(verifySession(first, "signing-key", 5999), true);
  assert.equal(verifySession(first, "wrong-key", 5999), false);
  assert.equal(verifySession(first, "signing-key", 6000), false);
});

test("repeated failed logins are throttled and success clears the client", () => {
  const limiter = new LoginLimiter({ maxAttempts: 2, windowMs: 1000, blockMs: 5000 });
  assert.equal(limiter.allowed("client", 100), true);
  limiter.failed("client", 100);
  limiter.failed("client", 101);
  assert.equal(limiter.allowed("client", 102), false);
  assert.equal(limiter.allowed("client", 5102), true);
  limiter.failed("client", 5200);
  limiter.succeeded("client");
  assert.equal(limiter.allowed("client", 5201), true);
});
