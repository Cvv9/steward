import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import { isSha, normalizeRepo, redact, verifyGithubSignature } from "./security.mjs";

test("normalizes only bounded GitHub repository identities", () => {
  assert.equal(normalizeRepo("https://github.com/acme/example-suite.git"), "acme/example-suite");
  assert.equal(normalizeRepo("../../etc/passwd"), "");
  assert.equal(isSha("a".repeat(40)), true);
  assert.equal(isSha("a".repeat(39)), false);
});

test("verifies GitHub HMAC signatures and rejects malformed signatures", () => {
  const raw = Buffer.from('{"ok":true}');
  const secret = "unit-test-secret";
  const signature = `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;
  assert.equal(verifyGithubSignature(raw, signature, secret), true);
  const tampered = `${signature.slice(0, 7)}${signature[7] === "0" ? "1" : "0"}${signature.slice(8)}`;
  assert.equal(verifyGithubSignature(raw, tampered, secret), false);
  assert.equal(verifyGithubSignature(raw, "sha1=bad", secret), false);
});

test("redacts raw and Basic-auth encoded GitHub credentials from subprocess errors", () => {
  const token = "github-secret-token";
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  const message = `git failed: raw=${token} header=AUTHORIZATION: basic ${encoded}`;

  const output = redact(message, [token]);

  assert.doesNotMatch(output, /github-secret-token/);
  assert.doesNotMatch(output, new RegExp(encoded));
  assert.match(output, /\[REDACTED\]/);
});
