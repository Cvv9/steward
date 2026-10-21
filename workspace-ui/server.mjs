import { integrationStatus } from "./integration-status.mjs";
// Static server + reverse proxy for the redesigned Steward Workspace UI.
// Serves public/ and proxies the backend APIs:
//   - /api/repos, /api/projects*, /api/news, /api/session -> project-manager (GitHub repos / tracked projects / news feed)
//   - /dash/*                                    -> Hermes Agent dashboard (9119), bearer-injected,
//                                                   gated by the same session cookie (config/models/analytics)
//   - everything else under /api/* and /v1/*     -> Hermes workspace BFF (chat, agents, dashboard, ...)
// SSE streams (/api/send-stream, /api/chat-events, /api/events) pass through unbuffered.
// When an upstream is unreachable the proxy returns 503 and the client falls back to design data.
import http from 'node:http';
import https from 'node:https';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createIncidentHubClient } from './incident-hub-client.mjs';
import { dashboardAuthHeaders } from './dashboard-auth.mjs';
import { createProjectIntelligenceClient, createProjectIntelligenceRouter } from './project-intelligence-client.mjs';
import {
  createKanbanPayload,
  flattenKanbanBoard,
  applyKanbanUpdate,
  shouldPatchCreatedTask,
  updateKanbanPayload,
} from './kanban-adapter.mjs';
import { createWorkRouter } from './work-projection-client.mjs';

const PORT = Number(process.env.PORT || 8791);
const HERMES_BFF_URL = (process.env.HERMES_BFF_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const PROJECT_MANAGER_URL = (process.env.PROJECT_MANAGER_URL || 'http://127.0.0.1:8790').replace(/\/$/, '');
const INCIDENT_HUB_API_URL = (process.env.INCIDENT_HUB_API_URL || '').replace(/\/$/, '');
const INCIDENT_HUB_API_TOKEN = process.env.INCIDENT_HUB_API_TOKEN || '';
const INCIDENT_HUB_DASHBOARD_URL = process.env.INCIDENT_HUB_DASHBOARD_URL || '';
// The Hermes Agent dashboard (FastAPI, :9119) owns the comprehensive config/model/analytics
// endpoints (/api/config, /api/model/*, /api/analytics/*) that the BFF does NOT proxy. We reach
// them under the /dash/* prefix with the dashboard bearer token injected, behind the cookie gate.
const HERMES_DASHBOARD_URL = (process.env.HERMES_DASHBOARD_URL || 'http://127.0.0.1:9119').replace(/\/$/, '');
const HERMES_DASHBOARD_TOKEN = process.env.HERMES_DASHBOARD_TOKEN || process.env.CLAUDE_DASHBOARD_TOKEN || process.env.API_SERVER_KEY || '';
// Dashboard v0.17+ requires a logged-in session COOKIE for most endpoints (the
// Bearer session-token only authorizes a few public ones). We log in once with
// the configured basic-auth creds via POST /auth/password-login and forward the
// resulting hermes_session_* cookies on every /dash request (re-login on 401).
const HERMES_DASHBOARD_USERNAME = process.env.HERMES_DASHBOARD_USERNAME || 'admin';
const HERMES_DASHBOARD_PASSWORD = process.env.HERMES_DASHBOARD_PASSWORD || '';
const LEDGER_URL = (process.env.LEDGER_URL || 'http://ledger:8794').replace(/\/+$/, '');
const LEDGER_READ_TOKEN = process.env.LEDGER_READ_TOKEN || '';
const STEWARD_CONTROL_URL = (process.env.STEWARD_CONTROL_URL || 'http://steward-control:8792').replace(/\/+$/, '');
const STEWARD_WORK_ACTION_TOKEN = process.env.STEWARD_WORK_ACTION_TOKEN || process.env.STEWARD_CONTROL_API_TOKEN || '';
const WORK_PROJECTION_TIMEOUT_MS = Number(process.env.WORK_PROJECTION_TIMEOUT_MS || 5000);
// Direct model routing: the hermes runtime executes every agent session on ONE
// global model, so per-agent model choice is implemented HERE — sends whose
// model is a provider-gateway id skip the BFF and hit the gateway directly.
// Their exchanges persist in a local store and are merged into /api/history.
const PROVIDER_GATEWAY_URL = (process.env.PROVIDER_GATEWAY_URL || '').replace(/\/$/, '');
const PROVIDER_GATEWAY_API_KEY = process.env.PROVIDER_GATEWAY_API_KEY || '';
const OPS_CHAT_DIR = process.env.OPS_CHAT_DIR || path.join(process.cwd(), '.ops-chats');
const OPS_CONTEXT_MESSAGES = 24;  // history window sent to the model
const OPS_STORE_MAX = 400;        // per-session persistence cap
const PUBLIC_DIR = new URL('./public/', import.meta.url);
const incidentHubOverview = createIncidentHubClient({
  baseUrl: INCIDENT_HUB_API_URL,
  token: INCIDENT_HUB_API_TOKEN,
  dashboardUrl: INCIDENT_HUB_DASHBOARD_URL,
});
const projectIntelligence = createProjectIntelligenceClient();

function isGatewayModel(m) {
  return typeof m === 'string' && (
    m === 'claude-cli' || m === 'claude-cli-chat' || m === 'codex-cli' || m === 'gemini-cli'
    || m.startsWith('claude-cli-chat/') || m.startsWith('codex-cli/')
    || m.startsWith('openrouter/') || m.startsWith('azure-openai/')
  );
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.jsx': 'text/babel; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.mp4': 'video/mp4',
};

// Content Security Policy for the HTML shell. It names only the origins that
// public/index.html actually loads from: React + Babel from unpkg, xterm from
// jsDelivr, and Google Fonts. 'unsafe-inline' is unavoidable here: the app ships
// as JSX compiled in the browser by @babel/standalone, which injects the compiled
// output as inline <script> tags, and the theme bootstrap runs inline before
// first paint. Every subresource on the CDN origins is also SRI-pinned.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://unpkg.com https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "media-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');
const HTML_HEADERS = {
  'content-type': TYPES['.html'],
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

function send(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, { 'content-length': payload.length, ...headers });
  res.end(payload);
}

function sendJson(res, status, payload, headers = {}) {
  send(res, status, JSON.stringify(payload), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
}

// project-manager owns these exact API paths; everything else /api/* is the Hermes BFF.
function isProjectManagerPath(p) {
  return p === '/api/session' || p === '/api/repos' || p === '/api/news' || p.startsWith('/api/news/') || p === '/api/projects' || p.startsWith('/api/projects/');
}

// opts: { rewriteUrl?: string (replaces req.url), extraHeaders?: {} }
// SECURITY: the upstream host is ALWAYS pinned to baseUrl. We parse the requested
// path against a throwaway origin and copy only pathname+search onto baseUrl, so a
// protocol-relative ("//evil.com/x") or backslash ("/\evil.com") request path can
// never redirect the proxy — and therefore the injected Authorization bearer or the
// forwarded session cookie — to an attacker-controlled host.
function proxy(req, res, baseUrl, opts = {}) {
  if (!baseUrl) { send(res, 503, JSON.stringify({ error: 'upstream not configured' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  let target;
  try {
    target = new URL(baseUrl);
    const reqUrl = new URL(opts.rewriteUrl || req.url, 'http://pinned.invalid');
    target.pathname = reqUrl.pathname;
    target.search = reqUrl.search;
  } catch { send(res, 502, JSON.stringify({ error: 'bad proxy target' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  const client = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host, ...(opts.extraHeaders || {}) };
  const upstream = client.request(target, { method: req.method, headers }, (up) => {
    // pass through status + headers verbatim (preserves Set-Cookie + text/event-stream)
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', (err) => {
    if (res.headersSent) { res.destroy(); return; }
    send(res, 503, JSON.stringify({ error: `upstream unreachable: ${err.code || err.message}` }), { 'content-type': 'application/json; charset=utf-8' });
  });
  // A route that inspected the body already consumed the request stream —
  // it hands the buffered bytes over instead.
  if (opts.bodyBuffer !== undefined) upstream.end(opts.bodyBuffer);
  else req.pipe(upstream);
}

// Verify the request's session cookie against the BFF's own gate before letting
// /dash/* reach the dashboard (those routes bypass the BFF, so they must be
// gated here too). Short-cached by cookie to avoid hammering the BFF. Fails
// closed (denies) when the BFF is unreachable.
const _authCache = new Map(); // cookie -> { ok, exp }
function bffAuthCheck(req) {
  const cookie = req.headers.cookie || '';
  const now = Date.now();
  const hit = _authCache.get(cookie);
  if (hit && hit.exp > now) return Promise.resolve(hit.ok);
  return new Promise((resolve) => {
    let target;
    try { target = new URL('/api/auth-check', HERMES_BFF_URL); } catch { resolve(false); return; }
    const client = target.protocol === 'https:' ? https : http;
    const r = client.request(target, { method: 'GET', headers: { host: target.host, cookie } }, (up) => {
      let body = '';
      up.on('data', (c) => { body += c; });
      up.on('end', () => {
        let ok = false;
        // Fail CLOSED: only allow when the BFF EXPLICITLY says auth is satisfied
        // (authenticated) or not required. A malformed/partial body denies.
        try { const d = JSON.parse(body); ok = !!d && (d.authenticated === true || d.authRequired === false); } catch { ok = false; }
        if (_authCache.size > 1000) _authCache.clear(); // bound the cache (TTL-based; cleared wholesale when large)
        _authCache.set(cookie, { ok, exp: now + 15000 });
        resolve(ok);
      });
    });
    r.on('error', () => resolve(false));
    r.setTimeout(5000, () => { r.destroy(); resolve(false); });
    r.end();
  });
}

const projectIntelligenceRoute = createProjectIntelligenceRouter({
  client: projectIntelligence,
  authCheck: bffAuthCheck,
  sendJson,
});
const workRouter = createWorkRouter({
  authCheck: bffAuthCheck,
  ledgerUrl: LEDGER_URL,
  ledgerToken: LEDGER_READ_TOKEN,
  stewardUrl: STEWARD_CONTROL_URL,
  stewardToken: STEWARD_WORK_ACTION_TOKEN,
  timeoutMs: WORK_PROJECTION_TIMEOUT_MS,
});

// ── Direct-routed ops chat (per-agent model via the provider gateway) ───────
function opsStorePath(sessionKey) {
  // encodeURIComponent leaves no path separators, so the store stays flat.
  return path.join(OPS_CHAT_DIR, `${encodeURIComponent(sessionKey)}.json`);
}

async function opsLoad(sessionKey) {
  try { return JSON.parse(await readFile(opsStorePath(sessionKey), 'utf8')) || []; }
  catch { return []; }
}

async function opsAppend(sessionKey, entries) {
  const list = (await opsLoad(sessionKey)).concat(entries).slice(-OPS_STORE_MAX);
  await mkdir(OPS_CHAT_DIR, { recursive: true });
  await writeFile(opsStorePath(sessionKey), JSON.stringify(list), 'utf8');
  return list;
}

// Fetch the hermes-side history for a session (the BFF owns it), forwarding
// the caller's cookie. Returns [] when unreachable — direct chat still works.
async function bffHistory(sessionKey, cookie) {
  try {
    const target = new URL(`/api/history?sessionKey=${encodeURIComponent(sessionKey)}&limit=50`, HERMES_BFF_URL);
    const res = await fetch(target, { headers: { cookie: cookie || '' } });
    if (!res.ok) return [];
    const body = await res.json();
    const raw = (body && (body.messages || body)) || [];
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

function messageText(m) {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((c) => (typeof c === 'string' ? c : (c && c.text) || '')).join('');
  return m.text || '';
}

// GET /api/history interception: hermes history + locally stored direct
// exchanges, in the shape the client already parses ({messages: [...]}).
async function opsHistory(req, res, url) {
  const sessionKey = url.searchParams.get('sessionKey') || '';
  const local = await opsLoad(sessionKey);
  if (!local.length) { proxy(req, res, HERMES_BFF_URL); return; }
  if (!(await bffAuthCheck(req))) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  const remote = await bffHistory(sessionKey, req.headers.cookie);
  send(res, 200, JSON.stringify({ messages: [...remote, ...local.map((m) => ({ role: m.role, content: m.content }))] }), { 'content-type': 'application/json; charset=utf-8' });
}

// POST /api/send-stream interception for gateway models: build the message
// context (system prompt + hermes history + direct history), call the gateway,
// re-emit the BFF's SSE shape (event: chunk {text} → done) and persist.
async function opsSendStream(req, res, body) {
  if (!PROVIDER_GATEWAY_URL) { send(res, 503, JSON.stringify({ error: 'PROVIDER_GATEWAY_URL not configured' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  if (!(await bffAuthCheck(req))) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  const sessionKey = String(body.sessionKey || 'main');
  const message = String(body.message || '').trim();
  if (!message) { send(res, 400, JSON.stringify({ error: 'message required' }), { 'content-type': 'application/json; charset=utf-8' }); return; }

  const [remote, local] = await Promise.all([bffHistory(sessionKey, req.headers.cookie), opsLoad(sessionKey)]);
  const context = [...remote.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: messageText(m) })), ...local]
    .filter((m) => m.content)
    .slice(-OPS_CONTEXT_MESSAGES);
  const messages = [
    ...(body.system ? [{ role: 'system', content: String(body.system) }] : []),
    ...context,
    { role: 'user', content: message },
  ];

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const emit = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ } };

  let assistantText = '';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 620000); // above the gateway's own 600s CLI kill
    req.on('close', () => { clearTimeout(timer); ctrl.abort(); });
    const upstream = await fetch(`${PROVIDER_GATEWAY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(PROVIDER_GATEWAY_API_KEY ? { authorization: `Bearer ${PROVIDER_GATEWAY_API_KEY}` } : {}),
      },
      body: JSON.stringify({ model: body.model, messages, stream: true, ...(body.effort ? { reasoning_effort: body.effort } : {}) }),
      signal: ctrl.signal,
    });
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      throw new Error(`gateway ${upstream.status}: ${text.slice(0, 300)}`);
    }
    // Parse the gateway's OpenAI-style SSE chunks and re-emit as {text} deltas.
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of upstream.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data);
            if (j.error) throw new Error(String(j.error));
            const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
            if (delta) { assistantText += delta; emit('chunk', { text: delta }); }
          } catch (err) {
            if (err instanceof SyntaxError) continue; // partial/non-JSON keepalive
            throw err;
          }
        }
      }
    }
    clearTimeout(timer);
    if (!assistantText) throw new Error('empty model response');
    await opsAppend(sessionKey, [
      { role: 'user', content: message, ts: Date.now() },
      { role: 'assistant', content: assistantText, ts: Date.now(), model: body.model },
    ]);
    emit('done', {});
  } catch (err) {
    // Persist the user turn even on failure so the transcript matches what the
    // user saw; surface the error to the tile.
    if (!assistantText) { try { await opsAppend(sessionKey, [{ role: 'user', content: message, ts: Date.now() }]); } catch { /* */ } }
    emit('error', { message: err.message || String(err) });
  }
  try { res.end(); } catch { /* */ }
}

// Authenticated JSON call to the hermes dashboard (cookie preferred, bearer
// retained for older images, one re-login retry on 401) — the request/response
// version of dashProxy. Hermes v0.19 rejects an otherwise valid cookie when a
// stale dashboard bearer is sent alongside it, so the auth modes are exclusive.
async function dashFetch(pathname, { method = 'GET', body } = {}) {
  const target = new URL(HERMES_DASHBOARD_URL);
  target.pathname = pathname;
  const call = async (cookie) => fetch(target, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...dashboardAuthHeaders(cookie, HERMES_DASHBOARD_TOKEN),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let up = await call(_dashCookie || '');
  if (up.status === 401 && HERMES_DASHBOARD_PASSWORD) up = await call(await ensureDashCookie(true));
  if (!up.ok) {
    const responseText = await up.text().catch(() => '');
    let detail = responseText;
    try {
      const parsed = JSON.parse(responseText);
      detail = parsed?.detail || parsed?.error || responseText;
    } catch { /* keep the bounded text response */ }
    const suffix = String(detail || '').trim().slice(0, 500);
    const error = new Error(`dashboard ${method} ${pathname} -> ${up.status}${suffix ? `: ${suffix}` : ''}`);
    error.statusCode = up.status;
    throw error;
  }
  return up.json();
}

// GET/POST /api/ops/delegation — the model/effort subagents (delegate_task
// children) run on. Hermes stores this in its global config's `delegation`
// slot; PUT /api/config replaces the whole config, so we read-modify-write
// server-side (the same flow the dashboard's own settings page uses).
async function opsDelegation(req, res) {
  if (!(await bffAuthCheck(req))) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  try {
    if (req.method === 'GET') {
      const cfg = await dashFetch('/api/config');
      const d = (cfg && (cfg.config || cfg).delegation) || {};
      send(res, 200, JSON.stringify({ model: d.model || '', provider: d.provider || '', effort: d.reasoning_effort || '' }), { 'content-type': 'application/json; charset=utf-8' });
      return;
    }
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* below */ }
      const model = typeof body.model === 'string' ? body.model : '';
      const effort = ['low', 'medium', 'high', 'xhigh', ''].includes(body.effort) ? body.effort : '';
      // Gateway models resolve through the provider-gateway custom provider;
      // empty model = inherit the parent agent's provider+model.
      const provider = model ? (isGatewayModel(model) ? 'provider-gateway' : String(body.provider || '')) : '';
      const raw = await dashFetch('/api/config');
      const cfg = (raw && raw.config) || raw || {};
      cfg.delegation = { ...(cfg.delegation || {}), model, provider, reasoning_effort: effort };
      await dashFetch('/api/config', { method: 'PUT', body: { config: cfg } });
      send(res, 200, JSON.stringify({ ok: true, model, provider, effort }), { 'content-type': 'application/json; charset=utf-8' });
      return;
    }
    send(res, 405, JSON.stringify({ error: 'method not allowed' }), { 'content-type': 'application/json; charset=utf-8' });
  } catch (err) {
    send(res, 502, JSON.stringify({ error: err.message || String(err) }), { 'content-type': 'application/json; charset=utf-8' });
  }
}

// GET /api/ops/models — the gateway's model list for the per-agent pickers.
async function opsModels(req, res) {
  if (!PROVIDER_GATEWAY_URL) { send(res, 200, JSON.stringify({ models: [] }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  if (!(await bffAuthCheck(req))) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
  try {
    const up = await fetch(`${PROVIDER_GATEWAY_URL}/v1/models`, {
      headers: PROVIDER_GATEWAY_API_KEY ? { authorization: `Bearer ${PROVIDER_GATEWAY_API_KEY}` } : {},
    });
    const body = await up.json();
    const ids = ((body && body.data) || []).map((m) => m && m.id).filter(Boolean);
    send(res, 200, JSON.stringify({ models: ids }), { 'content-type': 'application/json; charset=utf-8' });
  } catch (err) {
    send(res, 503, JSON.stringify({ error: err.message || 'gateway unreachable', models: [] }), { 'content-type': 'application/json; charset=utf-8' });
  }
}

// ── Dashboard session cookie (Hermes Agent dashboard v0.17+) ───────────────
// Most /dash endpoints (model/options, system/stats, logs, sessions/stats, …)
// reject the Bearer session-token with 401 {reason:"no_cookie"} and require a
// real login session. We obtain one with the basic-auth creds and cache it.
let _dashCookie = '';
let _dashCookieExp = 0;
let _dashLoginInFlight = null;

async function dashboardLogin() {
  if (!HERMES_DASHBOARD_PASSWORD) throw new Error('HERMES_DASHBOARD_PASSWORD not configured');
  const target = new URL('/auth/password-login', HERMES_DASHBOARD_URL); // host pinned to the dashboard
  const res = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'basic', username: HERMES_DASHBOARD_USERNAME, password: HERMES_DASHBOARD_PASSWORD, next: '/' }),
  });
  if (!res.ok) throw new Error(`dashboard login ${res.status}`);
  const set = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  const cookie = set.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
  if (!cookie) throw new Error('dashboard login returned no cookie');
  _dashCookie = cookie;
  _dashCookieExp = Date.now() + 11 * 60 * 60 * 1000; // refresh before the 12h access-token expiry
  return cookie;
}

function ensureDashCookie(force = false) {
  if (!force && _dashCookie && Date.now() < _dashCookieExp) return Promise.resolve(_dashCookie);
  if (!_dashLoginInFlight) _dashLoginInFlight = dashboardLogin().finally(() => { _dashLoginInFlight = null; });
  return _dashLoginInFlight;
}

// Cookie-authenticated proxy to the dashboard. /dash responses are small JSON
// (not SSE), so we buffer the body and can transparently re-login + retry once
// on 401. The upstream host is ALWAYS pinned to HERMES_DASHBOARD_URL — only the
// request's pathname+search are copied over (same SSRF guard as proxy()).
async function dashProxy(req, res, rewriteUrl) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  let target;
  try {
    target = new URL(HERMES_DASHBOARD_URL);
    const reqUrl = new URL(rewriteUrl, 'http://pinned.invalid');
    target.pathname = reqUrl.pathname;
    target.search = reqUrl.search;
  } catch { send(res, 502, JSON.stringify({ error: 'bad dashboard target' }), { 'content-type': 'application/json; charset=utf-8' }); return; }

  const call = async (cookie) => {
    const headers = {
      accept: req.headers.accept || 'application/json',
      ...dashboardAuthHeaders(cookie, HERMES_DASHBOARD_TOKEN),
      ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
    };
    return fetch(target, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
  };

  let up;
  try {
    // Try the cached cookie (or Bearer-only on a pre-v0.17 dashboard that still
    // honors it); only on 401 do we log in for a fresh session cookie and retry.
    // This keeps the proxy working against BOTH the old (Bearer) and new (cookie)
    // dashboard auth — important during a rolling deploy / image bump.
    up = await call(_dashCookie || '');
    if (up.status === 401 && HERMES_DASHBOARD_PASSWORD) {
      const cookie = await ensureDashCookie(true);
      up = await call(cookie);
    }
  } catch (err) {
    send(res, 503, JSON.stringify({ error: `dashboard unreachable: ${err.code || err.message}` }), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }
  const buf = Buffer.from(await up.arrayBuffer());
  const headers = {};
  up.headers.forEach((v, k) => { if (!/^(transfer-encoding|content-encoding|content-length|connection)$/i.test(k)) headers[k] = v; });
  send(res, up.status, buf, headers);
}

function isClaudeTasksPath(pathname) {
  return pathname === '/api/claude-tasks' || /^\/api\/claude-tasks\/[^/]+$/.test(pathname);
}

async function readRequestJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON'), { statusCode: 400 });
  }
}

// Compatibility surface for the redesigned workspace and project-bots.
// Hermes moved Kanban from the BFF's /api/claude-tasks endpoint to the
// dashboard plugin API. Keep one authenticated adapter here so callers never
// need to scrape a dashboard token or handle its login cookie themselves.
async function claudeTasksCompat(req, res, url) {
  if (!(await bffAuthCheck(req))) {
    send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }

  const idMatch = /^\/api\/claude-tasks\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && !idMatch) {
    const board = await dashFetch('/api/plugins/kanban/board');
    send(res, 200, JSON.stringify({ tasks: flattenKanbanBoard(board) }), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }

  if (req.method === 'POST' && !idMatch) {
    const { payload, requestedStatus } = createKanbanPayload(await readRequestJson(req));
    if (!payload.title) {
      send(res, 400, JSON.stringify({ error: 'title is required' }), { 'content-type': 'application/json; charset=utf-8' });
      return;
    }
    let created = await dashFetch('/api/plugins/kanban/tasks', { method: 'POST', body: payload });
    if (created?.task?.id && shouldPatchCreatedTask(requestedStatus, created.task)) {
      created = await dashFetch(`/api/plugins/kanban/tasks/${encodeURIComponent(created.task.id)}`, {
        method: 'PATCH',
        body: { status: requestedStatus },
      });
    }
    send(res, 201, JSON.stringify(created), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }

  if (req.method === 'PATCH' && idMatch) {
    const taskPath = `/api/plugins/kanban/tasks/${encodeURIComponent(idMatch[1])}`;
    const patch = updateKanbanPayload(await readRequestJson(req));

    const updated = await applyKanbanUpdate(dashFetch, taskPath, patch);
    send(res, 200, JSON.stringify(updated), { 'content-type': 'application/json; charset=utf-8' });
    return;
  }

  send(res, 405, JSON.stringify({ error: 'method not allowed' }), { 'content-type': 'application/json; charset=utf-8' });
}

async function serveStatic(req, res, url) {
  const name = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  // Resolve against PUBLIC_DIR and require the result to stay inside it. String
  // checks on `name` are not enough: new URL() percent-decodes a SECOND time, so
  // a double-encoded `%252e%252e` slips past a literal '..' check and then
  // resolves to `../..`. Containment on the resolved href is the real guard.
  const target = new URL(name, PUBLIC_DIR);
  if (!target.href.startsWith(PUBLIC_DIR.href)) { send(res, 400, 'Bad path'); return; }
  const ext = path.extname(target.pathname);
  try {
    const body = await readFile(target);
    send(res, 200, body, ext === '.html' ? HTML_HEADERS : { 'content-type': TYPES[ext] || 'application/octet-stream' });
  } catch {
    if (!ext) {
      try { send(res, 200, await readFile(new URL('index.html', PUBLIC_DIR)), HTML_HEADERS); return; } catch { /* */ }
    }
    send(res, 404, 'Not found', { 'content-type': 'text/plain; charset=utf-8' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    if (await projectIntelligenceRoute(req, res, url)) {
      return;
    } else if (await workRouter(req, res, url)) {
      return;
    } else if (p === '/api/integrations/status' && req.method === 'GET') {
      if (!(await bffAuthCheck(req))) { sendJson(res, 401, { error: 'unauthorized' }); return; }
      sendJson(res, 200, await integrationStatus({ stewardUrl: STEWARD_CONTROL_URL, stewardToken: STEWARD_WORK_ACTION_TOKEN, incidentHubUrl: INCIDENT_HUB_API_URL, incidentHubToken: INCIDENT_HUB_API_TOKEN }));
    } else if (p === '/api/incident-hub/overview' && req.method === 'GET') {
      const allowed = await bffAuthCheck(req);
      if (!allowed) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
      try {
        send(res, 200, JSON.stringify(await incidentHubOverview()), {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
        });
      } catch (err) {
        const code = /^INCIDENT_HUB_[A-Z0-9_]+$/.test(err.message) ? err.message : 'INCIDENT_HUB_UNREACHABLE';
        send(res, 503, JSON.stringify({ error: code }), {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
        });
      }
    } else if (isClaudeTasksPath(p)) {
      await claudeTasksCompat(req, res, url);
    } else if (p === '/dash' || p.startsWith('/dash/')) {
      // Dashboard config/model/analytics — gate by session cookie, then forward
      // to :9119 with the bearer token, stripping the /dash prefix.
      const allowed = await bffAuthCheck(req);
      if (!allowed) { send(res, 401, JSON.stringify({ error: 'unauthorized' }), { 'content-type': 'application/json; charset=utf-8' }); return; }
      const rewriteUrl = req.url.replace(/^\/dash/, '') || '/';
      await dashProxy(req, res, rewriteUrl);
    } else if (p === '/api/ops/models' && req.method === 'GET') {
      await opsModels(req, res);
    } else if (p === '/api/ops/delegation') {
      await opsDelegation(req, res);
    } else if (p === '/api/history' && req.method === 'GET') {
      await opsHistory(req, res, url);
    } else if (p === '/api/send-stream' && req.method === 'POST') {
      // Per-agent model routing: gateway models are served here; everything
      // else forwards to the BFF exactly as before (body already consumed).
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyBuffer = Buffer.concat(chunks);
      let body = {};
      try { body = JSON.parse(bodyBuffer.toString('utf8') || '{}'); } catch { /* forward as-is */ }
      if (isGatewayModel(body.model)) await opsSendStream(req, res, body);
      else proxy(req, res, HERMES_BFF_URL, { bodyBuffer });
    } else if (p.startsWith('/api/') || p.startsWith('/v1/')) {
      if (isProjectManagerPath(p) && !(await bffAuthCheck(req))) {
        send(res, 401, JSON.stringify({ error: 'unauthorized' }), {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
        });
        return;
      }
      proxy(req, res, isProjectManagerPath(p) ? PROJECT_MANAGER_URL : HERMES_BFF_URL);
    } else {
      await serveStatic(req, res, url);
    }
  } catch (err) {
    send(res, 500, JSON.stringify({ error: err.message }), { 'content-type': 'application/json; charset=utf-8' });
  }
});

server.listen(PORT, () => {
  console.log(`workspace-ui on http://localhost:${PORT}`);
  console.log(`  /api/* + /v1/*        -> ${HERMES_BFF_URL}`);
  console.log(`  /api/repos|projects   -> ${PROJECT_MANAGER_URL}`);
  console.log(`  /api/incident-hub/overview -> ${INCIDENT_HUB_API_URL ? 'Incident Hub control API' : 'not configured'}`);
  console.log(`  /api/project-intelligence/* -> ${process.env.PROJECT_INTELLIGENCE_URL || 'http://project-intelligence:8793'}`);
  console.log(`  /api/work/* -> ${LEDGER_URL} + ${STEWARD_CONTROL_URL}`);
  console.log(`  /dash/*  (auth-gated) -> ${HERMES_DASHBOARD_URL}`);
});
