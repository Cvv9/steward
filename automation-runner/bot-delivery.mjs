import { createHash } from 'node:crypto';

export function chunkForBot(content) {
  const chunks = String(content || '').match(/[\s\S]{1,9000}/g) || ['(empty)'];
  const capped = chunks.slice(0, 8);
  if (chunks.length > 8) {
    const remaining = chunks.slice(8).join('').length;
    capped[capped.length - 1] = `${capped[capped.length - 1].slice(0, 9000 - 80)}\n… (truncated: ${remaining} more characters — full output in automation-runs)`;
  }
  return capped;
}

export function opsDeliveryKey(deliveryId, index) {
  return `ops:${createHash('sha256').update(String(deliveryId || '')).digest('hex').slice(0, 24)}:${index}`;
}

// Transport callbacks keep orchestration independent of configuration and network I/O.
export async function deliverToTransports({ botChunks = [], discordChunks = [], postBot, postDiscord, warn = () => {} }) {
  const deliveries = { buzz: 0, discord: 0 };
  let botError;
  let botSkipped = false;
  try {
    for (const [index, chunk] of botChunks.entries()) {
      const result = await postBot(chunk, index);
      if (result.skipped) {
        botSkipped = true;
        break;
      }
      deliveries.buzz += 1;
    }
  } catch (error) {
    botError = error;
    if (deliveries.buzz > 0) {
      warn(`postChatNotifications: partial bot delivery (${deliveries.buzz}/${botChunks.length} chunks): ${error.message}`);
    }
  }
  if (postDiscord) {
    for (const [index, chunk] of discordChunks.entries()) {
      await postDiscord(chunk, index);
      deliveries.discord += 1;
    }
  }
  const chunks = botChunks.length || discordChunks.length;
  if (deliveries.buzz > 0 || deliveries.discord > 0) {
    return {
      ok: true, chunks, deliveries,
      ...(botError ? { botError: botError.message } : {}),
      ...(botSkipped ? { botSkipped: 'operations channel not configured' } : {}),
    };
  }
  if (botError) throw botError;
  if (botSkipped) return { skipped: 'operations channel not configured' };
  return { ok: true, chunks, deliveries };
}
