import crypto from "node:crypto";
import { queryTerms } from "./query-terms.mjs";

import { safeIdentifier } from "./security.mjs";

const MAX_FACTS = 25_000;
const MAX_DOCUMENTS = 10_000;
const MAX_TEXT = 64_000;
const FORBIDDEN_KEYS = /(^|_)(secret|password|passwd|token|private[_-]?key|credential|connection[_-]?string|authorization|cookie|environment|env)(_|$)/i;

function bounded(value, max = MAX_TEXT) { return String(value ?? "").slice(0, max); }
function iso(value, field) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) throw Object.assign(new Error(`${field} must be an ISO timestamp`), { statusCode: 400 });
  return date.toISOString();
}

function sanitize(value, depth = 0) {
  if (depth > 8) throw Object.assign(new Error("source snapshot nesting is too deep"), { statusCode: 400 });
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return bounded(value, 8_000);
  if (Array.isArray(value)) return value.slice(0, 2_000).map((item) => sanitize(item, depth + 1));
  if (typeof value !== "object") return bounded(value);
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 2_000)) {
    if (FORBIDDEN_KEYS.test(key)) throw Object.assign(new Error(`source snapshot contains forbidden sensitive field: ${key}`), { statusCode: 400 });
    output[bounded(key, 120)] = sanitize(item, depth + 1);
  }
  return output;
}

export function normalizeSnapshot(sourceId, input, { now = new Date() } = {}) {
  const id = safeIdentifier(sourceId);
  if (!id || id !== sourceId || id.length > 120) throw Object.assign(new Error("invalid source identifier"), { statusCode: 400 });
  const capturedAt = iso(input?.capturedAt || now.toISOString(), "capturedAt");
  const nowMs = now.getTime();
  const capturedAtMs = new Date(capturedAt).getTime();
  if (capturedAtMs > nowMs + 5 * 60_000) throw Object.assign(new Error("capturedAt is too far in the future"), { statusCode: 400 });
  const ttlSeconds = Math.min(Math.max(Number(input?.ttlSeconds || 3600), 60), 30 * 24 * 3600);
  const expiresAt = input?.expiresAt ? iso(input.expiresAt, "expiresAt") : new Date(new Date(capturedAt).getTime() + ttlSeconds * 1000).toISOString();
  const expiresAtMs = new Date(expiresAt).getTime();
  if (expiresAtMs <= capturedAtMs) throw Object.assign(new Error("expiresAt must be after capturedAt"), { statusCode: 400 });
  if (expiresAtMs > Math.min(capturedAtMs, nowMs) + 30 * 24 * 3600_000) throw Object.assign(new Error("expiresAt exceeds the maximum retention window"), { statusCode: 400 });
  const facts = Array.isArray(input?.facts) ? input.facts.slice(0, MAX_FACTS).map((fact, index) => ({
    id: safeIdentifier(fact?.id || `${id}-fact-${index}`, 180),
    type: safeIdentifier(fact?.type || "fact", 80),
    name: bounded(fact?.name || fact?.id || `Fact ${index + 1}`, 500),
    attributes: sanitize(fact?.attributes || {}),
    relationships: (Array.isArray(fact?.relationships) ? fact.relationships : []).slice(0, 500).map((edge) => ({
      type: safeIdentifier(edge?.type || "related-to", 80),
      target: bounded(edge?.target, 500),
    })).filter((edge) => edge.target),
    sourceRef: bounded(fact?.sourceRef || input?.sourceUrl || "", 2_000),
  })).filter((fact) => fact.id && fact.type) : [];
  const documents = Array.isArray(input?.documents) ? input.documents.slice(0, MAX_DOCUMENTS).map((document, index) => ({
    id: safeIdentifier(document?.id || `${id}-document-${index}`, 180),
    title: bounded(document?.title || document?.id || `Document ${index + 1}`, 500),
    content: bounded(document?.content || ""),
    url: bounded(document?.url || "", 2_000),
    updatedAt: document?.updatedAt ? iso(document.updatedAt, "document.updatedAt") : capturedAt,
    type: safeIdentifier(document?.type || "document", 80),
    attributes: sanitize(document?.attributes || {}),
  })).filter((document) => document.id) : [];
  const snapshot = {
    schemaVersion: 1,
    sourceId: id,
    kind: safeIdentifier(input?.kind || "external", 80),
    environment: safeIdentifier(input?.environment || "unknown", 80),
    producer: bounded(input?.producer || "unknown", 300),
    sourceUrl: bounded(input?.sourceUrl || "", 2_000),
    capturedAt,
    expiresAt,
    facts,
    documents,
    metadata: sanitize(input?.metadata || {}),
    complete: input?.complete !== false,
  };
  snapshot.checksum = crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  snapshot.snapshotId = `${capturedAt.replace(/[^0-9]/g, "").slice(0, 14)}-${snapshot.checksum.slice(0, 16)}`;
  return snapshot;
}

export function sourceFreshness(state, now = new Date()) {
  if (!state?.snapshotId) return { ...state, status: state?.status === "failed" ? "failed" : "missing", fresh: false };
  const fresh = new Date(state.expiresAt).getTime() > now.getTime() && state.status !== "incomplete" && state.status !== "failed";
  const status = new Date(state.expiresAt).getTime() <= now.getTime() ? "stale" : state.status || "current";
  return { ...state, status, fresh };
}

function scoreText(value, terms) {
  const text = String(value || "").toLowerCase();
  return terms.reduce((score, term) => score + (text.includes(term) ? (term.length >= 8 ? 6 : term.length >= 5 ? 4 : 2) : 0), 0);
}

export function searchSnapshot(snapshot, query, { limit = 30 } = {}) {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const results = [];
  for (const fact of snapshot.facts || []) {
    const score = scoreText(`${fact.type} ${fact.name} ${JSON.stringify(fact.attributes)} ${JSON.stringify(fact.relationships)}`, terms);
    if (score) results.push({ type: "source-fact", score, sourceId: snapshot.sourceId, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, fact });
  }
  for (const document of snapshot.documents || []) {
    const score = scoreText(`${document.title} ${document.content} ${JSON.stringify(document.attributes)}`, terms);
    if (score) results.push({ type: "source-document", score, sourceId: snapshot.sourceId, snapshotId: snapshot.snapshotId, capturedAt: snapshot.capturedAt, expiresAt: snapshot.expiresAt, document: { ...document, content: document.content.slice(0, 8_000), truncated: document.content.length > 8_000 } });
  }
  return results.sort((a, b) => b.score - a.score).slice(0, Math.min(Math.max(Number(limit) || 30, 1), 100));
}
