import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from 'node:crypto';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { decode } from 'nostr-tools/nip19';

import { isEventId, threadRootForEvent } from "./control.mjs";

const execFileAsync = promisify(execFile);

export class BuzzClient {
  constructor({
    binary = "/usr/local/bin/buzz",
    relayUrl,
    privateKey,
    channelId,
    timeoutMs = 20_000,
    fetchImpl = fetch,
    logger = console,
  }) {
    this.binary = binary;
    this.logger = logger;
    this.available = existsSync(binary);
    this.configured = this.available;
    if (!this.available) this.markUnavailable();
    this.relayUrl = relayUrl;
    this.privateKey = privateKey;
    this.channelId = channelId;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  markUnavailable() {
    this.available = false;
    this.configured = false;
    if (!this.warnedUnavailable) {
      this.warnedUnavailable = true;
      this.logger.warn("Buzz integration configured but the buzz CLI is not available on this architecture; build with DOCKER_DEFAULT_PLATFORM=linux/amd64 to enable it");
    }
  }

  assertAvailable() {
    if (!this.available) throw Object.assign(new Error("Buzz CLI is unavailable"), { code: "BUZZ_CLI_UNAVAILABLE" });
  }

  signingKey() {
    if (/^[a-f0-9]{64}$/i.test(this.privateKey || '')) return new Uint8Array(Buffer.from(this.privateKey, 'hex'));
    try { const parsed = decode(this.privateKey); if (parsed.type === 'nsec') return parsed.data; } catch { /* Never include a credential in an error. */ }
    throw new Error('Invalid Buzz signing key');
  }

  async requestJson(route, value) {
    this.assertAvailable();
    const base = new URL(this.relayUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'));
    if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) throw new Error('Buzz requires a trusted HTTPS relay URL');
    const url = `${base.href.replace(/\/$/, '')}${route}`, body = JSON.stringify(value);
    const auth = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['u', url], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')], ['nonce', randomUUID()]] }, this.signingKey());
    const response = await this.fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs), headers: { 'content-type': 'application/json', authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` }, body });
    if (!response.ok) throw new Error(`Buzz request failed (HTTP ${response.status})`);
    const reader = response.body.getReader(); let size = 0; const chunks = [];
    try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 2 * 1024 * 1024) throw new Error('Buzz response exceeded its size limit'); chunks.push(Buffer.from(part.value)); } }
    finally { await reader.cancel(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async invoke(...args) {
    this.assertAvailable();
    const { stdout } = await execFileAsync(this.binary, ["--format", "json", ...args], {
      timeout: this.timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        BUZZ_RELAY_URL: this.relayUrl,
        BUZZ_PRIVATE_KEY: this.privateKey,
      },
    }).catch((error) => {
      if (error.code === "ENOENT") this.markUnavailable();
      throw error;
    });
    return stdout.trim() ? JSON.parse(stdout) : null;
  }

  async findEvent(eventId, timestamp = 0) {
    if (!isEventId(eventId)) throw new Error("invalid Buzz event ID");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const events = await this.requestJson('/query', [{ ids: [eventId], kinds: [9, 40002, 40003, 40008, 45003], '#h': [this.channelId], limit: 1 }]);
      const event = Array.isArray(events) ? events.find((item) => item.id === eventId) : null;
      if (event) {
        if (!verifyEvent(event) || !event.tags.some(tag => tag[0] === 'h' && tag[1] === this.channelId)) throw new Error('Buzz returned an invalid or cross-channel event');
        return event;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    throw Object.assign(new Error(`Buzz event ${eventId} was not found in the control channel`), { code: 'BUZZ_ROOT_MISSING' });
  }

  async prepareReply(rootEventId, content, deliveryKey, createdAt) {
    const root = await this.findEvent(rootEventId);
    return this.prepareMessage(content, deliveryKey, createdAt, { kind: [9, 40002].includes(root.kind) ? root.kind : 9, tags: [['e', rootEventId, '', 'root'], ['e', rootEventId, '', 'reply']] });
  }

  prepareMessage(content, deliveryKey, createdAt, { kind = 9, tags = [] } = {}) {
    if (String(content).length > 10000) throw new Error('Human report exceeds the publication limit');
    return finalizeEvent({ kind, created_at: Math.floor(Date.parse(createdAt) / 1000), content: String(content), tags: [['h', this.channelId], ...tags, ['steward-delivery', deliveryKey]] }, this.signingKey());
  }

  async publishPrepared(event) {
    if (!verifyEvent(event) || event.pubkey !== getPublicKey(this.signingKey()) || ![9, 40002].includes(event.kind) || !event.tags.some(tag => tag[0] === 'h' && tag[1] === this.channelId)) throw new Error('Invalid prepared Buzz event');
    const result = await this.requestJson('/events', event);
    const accepted = Array.isArray(result) ? result[2] : result?.accepted;
    if (accepted !== true) throw new Error('Buzz did not acknowledge the signed message');
    return { event_id: event.id, accepted: true };
  }

  async verifiedCommand(eventId) {
    const event = await this.findEvent(eventId);
    return { event, rootEventId: threadRootForEvent(event) };
  }

  async sendReply(rootEventId, content) {
    if (!isEventId(rootEventId)) throw new Error("invalid Buzz thread root");
    return this.invoke(
      "messages",
      "send",
      "--channel",
      this.channelId,
      "--reply-to",
      rootEventId,
      "--content",
      String(content).slice(0, 12_000),
    );
  }

  async sendMessage(content) {
    const result = await this.invoke(
      "messages",
      "send",
      "--channel",
      this.channelId,
      "--content",
      String(content).slice(0, 12_000),
    );
    const eventId = result?.id
      || result?.event_id
      || result?.eventId
      || result?.event?.id
      || result?.message?.id
      || "";
    if (!isEventId(eventId)) throw new Error("Buzz send did not return an event ID");
    return { ...result, id: eventId };
  }
}
