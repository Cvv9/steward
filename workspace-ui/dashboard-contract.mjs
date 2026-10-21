import { dashboardAuthHeaders } from './dashboard-auth.mjs';

const baseUrl = (process.env.HERMES_DASHBOARD_URL || 'http://hermes-agent:9119').replace(/\/$/, '');
const username = process.env.HERMES_DASHBOARD_USERNAME || 'admin';
const password = process.env.HERMES_DASHBOARD_PASSWORD || '';
const legacyToken = process.env.HERMES_DASHBOARD_TOKEN || '';
const workspaceBaseUrl = (process.env.WORKSPACE_UI_CONTRACT_URL || 'http://127.0.0.1:8791').replace(/\/$/, '');
const workspacePassword = process.env.WORKSPACE_UI_PASSWORD || '';
const timeoutMs = 10_000;

function requireObject(label, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} did not return a JSON object`);
  return value;
}

async function jsonRequest(requestBaseUrl, pathname, headers) {
  const response = await fetch(`${requestBaseUrl}${pathname}`, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${pathname} returned HTTP ${response.status}: ${text.replace(/\s+/g, ' ').slice(0, 240)}`);
  try { return JSON.parse(text); }
  catch (error) { throw new Error(`${pathname} returned invalid JSON: ${error.message}`); }
}

async function main() {
  if (!password) throw new Error('HERMES_DASHBOARD_PASSWORD is not configured');
  if (!workspacePassword) throw new Error('WORKSPACE_UI_PASSWORD is not configured');
  const login = await fetch(`${baseUrl}/auth/password-login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'basic', username, password, next: '/' }), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!login.ok) throw new Error(`dashboard login returned HTTP ${login.status}`);
  const setCookies = typeof login.headers.getSetCookie === 'function' ? login.headers.getSetCookie() : [login.headers.get('set-cookie')].filter(Boolean);
  const cookie = setCookies.map((value) => String(value).split(';')[0].trim()).filter(Boolean).join('; ');
  if (!cookie) throw new Error('dashboard login returned no session cookie');
  const authHeaders = dashboardAuthHeaders(cookie, legacyToken);
  const sessions = requireObject('/api/sessions', await jsonRequest(baseUrl, '/api/sessions?limit=1&offset=0&order=recent', authHeaders));
  if (!Array.isArray(sessions.sessions)) throw new Error('/api/sessions omitted the sessions array');
  const usage = requireObject('/api/analytics/usage', await jsonRequest(baseUrl, '/api/analytics/usage?days=30', authHeaders));
  if (!Array.isArray(usage.daily)) throw new Error('/api/analytics/usage omitted the daily array');
  requireObject('/api/analytics/usage totals', usage.totals);

  const workspaceLogin = await fetch(`${workspaceBaseUrl}/api/auth`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: workspacePassword }), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!workspaceLogin.ok) throw new Error(`workspace login returned HTTP ${workspaceLogin.status}`);
  const workspaceCookies = typeof workspaceLogin.headers.getSetCookie === 'function' ? workspaceLogin.headers.getSetCookie() : [workspaceLogin.headers.get('set-cookie')].filter(Boolean);
  const workspaceCookie = workspaceCookies.map((value) => String(value).split(';')[0].trim()).filter(Boolean).join('; ');
  if (!workspaceCookie) throw new Error('workspace login returned no session cookie');
  const workspaceHeaders = { cookie: workspaceCookie };
  const intelligence = requireObject('/api/project-intelligence/overview', await jsonRequest(workspaceBaseUrl, '/api/project-intelligence/overview', workspaceHeaders));
  requireObject('/api/project-intelligence/overview repositories', intelligence.repositories);
  requireObject('/api/project-intelligence/overview sources', intelligence.sources);
  const skills = await jsonRequest(workspaceBaseUrl, '/dash/api/skills?tab=installed&limit=200&summary=search', workspaceHeaders);
  const skillRows = Array.isArray(skills) ? skills : skills?.skills;
  if (!Array.isArray(skillRows)) throw new Error('/dash/api/skills did not return a skills array');
  console.log(`Workspace contract passed: ${sessions.sessions.length} sampled session(s), ${usage.daily.length} usage day(s), ${skillRows.length} skill(s), and Project Intelligence metadata.`);
}

main().catch((error) => { console.error(`Dashboard contract failed: ${error.message}`); process.exitCode = 1; });
