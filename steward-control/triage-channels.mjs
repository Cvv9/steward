import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BuzzClient } from './buzz-client.mjs';

export class TriageChannelPoster {
  constructor({ relayUrl, privateKey, channels, statePath, BuzzClientImpl = BuzzClient, now = () => new Date() }) {
    Object.assign(this, { relayUrl, privateKey, channels, statePath, BuzzClientImpl, now });
    this.pending = Promise.resolve();
  }

  configured(channel) {
    return Boolean(['needs-you', 'handled', 'operations', 'tech-radar'].includes(channel) && this.channels[channel] && this.relayUrl && this.privateKey);
  }

  async post({ channel, content, deliveryKey }) {
    const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
    if (!['needs-you', 'handled', 'operations', 'tech-radar'].includes(channel)) fail('invalid triage channel');
    if (typeof content !== 'string' || !content.trim() || content.length > 10000) fail('invalid triage content');
    if (typeof deliveryKey !== 'string' || !/^[A-Za-z0-9:._#\/-]{8,200}$/.test(deliveryKey)) fail('invalid delivery key');
    if (!this.configured(channel)) fail('triage channel not configured', 503);
    const operation = this.pending.then(async () => {
      let state;
      try { state = JSON.parse(await readFile(this.statePath, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; state = []; }
      if (Array.isArray(state)) state = { delivered: state, pending: {} };
      if (!state || !Array.isArray(state.delivered) || !state.pending || typeof state.pending !== 'object' || Array.isArray(state.pending)) throw new Error('invalid triage delivery state');
      if (state.delivered.includes(deliveryKey)) return { duplicate: true };
      const save = async () => {
        state.delivered = state.delivered.slice(-2000);
        state.pending = Object.fromEntries(Object.entries(state.pending).slice(-200));
        await mkdir(path.dirname(this.statePath), { recursive: true });
        const temporary = `${this.statePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(state));
        await rename(temporary, this.statePath);
      };
      const client = new this.BuzzClientImpl({ relayUrl: this.relayUrl, privateKey: this.privateKey, channelId: this.channels[channel] });
      let event;
      if (state.pending[deliveryKey]?.channel === channel) {
        event = state.pending[deliveryKey].event;
      } else {
        event = await client.prepareMessage(content, deliveryKey, this.now().toISOString());
        delete state.pending[deliveryKey];
        state.pending = { ...state.pending, [deliveryKey]: { event, channel } };
        await save();
      }
      const result = await client.publishPrepared(event);
      delete state.pending[deliveryKey];
      state.delivered.push(deliveryKey);
      await save();
      return { event_id: result.event_id || event.id, accepted: true, channel };
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}
