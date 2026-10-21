import crypto from "node:crypto";

export function requiredPassword(env = process.env) {
  const password = String(env.HERMES_PASSWORD || "");
  if (!password) throw new Error("HERMES_PASSWORD is required");
  return password;
}

export function safeEqualText(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createSession(secret, { now = Date.now(), ttlMs = 8 * 60 * 60 * 1000 } = {}) {
  const value = `${crypto.randomBytes(24).toString("base64url")}.${now + ttlMs}`;
  const mac = crypto.createHmac("sha256", secret).update(value).digest("base64url");
  return `${value}.${mac}`;
}

export function verifySession(token, secret, now = Date.now()) {
  const [nonce, expires, mac, ...extra] = String(token || "").split(".");
  if (!nonce || !expires || !mac || extra.length) return false;
  const value = `${nonce}.${expires}`;
  const expected = crypto.createHmac("sha256", secret).update(value).digest("base64url");
  return safeEqualText(mac, expected) && Number.isSafeInteger(Number(expires)) && Number(expires) > now;
}

export class LoginLimiter {
  constructor({ maxAttempts = 5, windowMs = 60_000, blockMs = 5 * 60_000 } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
    this.clients = new Map();
  }

  allowed(client, now = Date.now()) {
    const entry = this.clients.get(client);
    if (!entry) return true;
    if (entry.blockedUntil > now) return false;
    if (now - entry.startedAt >= this.windowMs) {
      this.clients.delete(client);
      return true;
    }
    return entry.attempts < this.maxAttempts;
  }

  failed(client, now = Date.now()) {
    let entry = this.clients.get(client);
    if (!entry || now - entry.startedAt >= this.windowMs) {
      entry = { attempts: 0, startedAt: now, blockedUntil: 0 };
    }
    entry.attempts += 1;
    if (entry.attempts >= this.maxAttempts) entry.blockedUntil = now + this.blockMs;
    this.clients.set(client, entry);
  }

  succeeded(client) {
    this.clients.delete(client);
  }
}
