import crypto from "node:crypto";

export function timingSafeText(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function bearer(header) {
  const match = /^Bearer[ \t]+(.+)$/i.exec(String(header || "").trim());
  return match ? match[1].trim() : "";
}

export function verifyGithubSignature(raw, signature, secret) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/i.test(String(signature || ""))) return false;
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(raw).digest("hex")}`;
  return timingSafeText(String(signature).toLowerCase(), expected);
}

export function normalizeRepo(value) {
  let text = String(value || "").trim();
  text = text.replace(/^https?:\/\/github\.com\//i, "").replace(/^git@github\.com:/i, "");
  text = text.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) return "";
  return text;
}

export function safeIdentifier(value, max = 120) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
}

export function isSha(value) {
  return /^[a-f0-9]{40}$/i.test(String(value || ""));
}

export function redact(value, secrets = []) {
  let text = String(value?.message || value || "");
  for (const secret of secrets.filter(Boolean)) {
    text = text.replaceAll(secret, "[REDACTED]");
    text = text.replaceAll(Buffer.from(`x-access-token:${secret}`).toString("base64"), "[REDACTED]");
  }
  return text.slice(0, 4_000);
}
