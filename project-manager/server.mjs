import http from 'node:http';
import { slugify, projectKey, consolidateProjects, projectIdentity, saveProject } from './project-records.mjs';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSession, LoginLimiter, requiredPassword, safeEqualText, verifySession } from './auth.mjs';

const PORT = Number(process.env.PORT || 8790);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const REGISTRY_PATH = process.env.PROJECT_REGISTRY_PATH || '/workspace/projects/projects.json';
const STATE_PATH = process.env.PROJECT_STATE_PATH || '/workspace/projects/project-state.json';
const PROJECT_ROOT = process.env.PROJECT_ROOT || '/workspace/projects/repos';
const NEWS_PATH = process.env.PROJECT_NEWS_PATH || '/workspace/projects/news.json';
const NEWS_TOPICS_PATH = process.env.PROJECT_NEWS_TOPICS_PATH || '/workspace/projects/news-topics.json';
const HERMES_PASSWORD = requiredPassword();
const SESSION_SECRET = process.env.PROJECT_MANAGER_SESSION_SECRET || process.env.API_SERVER_KEY || crypto.randomBytes(32).toString('hex');
const HERMES_SESSION_STORE = process.env.HERMES_SESSION_STORE || '';
const loginLimiter = new LoginLimiter();

function resolveProjectDir(project) {
  const root = path.resolve(PROJECT_ROOT);
  const slug = slugify(project.name || project.id);
  if (!slug) throw new Error('Cannot resolve project folder without a project name.');

  // Mirror project-bots' projectDir(): repos are cloned under an owner segment
  // (PROJECT_ROOT/<organization>/<name>) when the project has one, so deletes
  // must look there too — otherwise the cloned folder is orphaned on disk.
  const organization = slugify(
    project.organization || (Array.isArray(project.organizations) ? project.organizations.join('-') : ''),
  );
  const target = organization ? path.resolve(root, organization, slug) : path.resolve(root, slug);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing to delete unsafe project path: ${target}`);
  }
  return target;
}

function send(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    'content-length': payload.length,
    ...headers,
  });
  res.end(payload);
}

function json(res, status, body) {
  send(res, status, JSON.stringify(body), { 'content-type': 'application/json; charset=utf-8' });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function parseCookies(req) {
  return Object.fromEntries(
    String(req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf('=');
        return [decodeURIComponent(part.slice(0, index)), decodeURIComponent(part.slice(index + 1))];
      }),
  );
}

function isAuthed(req) {
  if (hasValidHermesSession(req)) return true;
  const basic = req.headers.authorization || '';
  if (basic.startsWith('Basic ')) {
    const decoded = Buffer.from(basic.slice(6), 'base64').toString('utf8');
    const password = decoded.includes(':') ? decoded.split(':').slice(1).join(':') : decoded;
    if (safeEqualText(password, HERMES_PASSWORD)) return true;
  }
  const cookie = parseCookies(req).hpm_session || '';
  return verifySession(cookie, SESSION_SECRET);
}

function getCookie(req, name) {
  return parseCookies(req)[name] || '';
}

function hasValidHermesSession(req) {
  if (!HERMES_SESSION_STORE) return false;
  const token = getCookie(req, 'claude-auth');
  if (!token) return false;
  try {
    const store = JSON.parse(readFileSync(HERMES_SESSION_STORE, 'utf8'));
    const expiry = Number(store?.tokens?.[token] || 0);
    return Number.isFinite(expiry) && expiry > Date.now();
  } catch {
    return false;
  }
}

function requireAuth(req, res) {
  if (isAuthed(req)) return true;
  json(res, 401, { error: 'Authentication required' });
  return false;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function deleteProjectFiles(project) {
  const projectDir = resolveProjectDir(project);
  const existed = await pathExists(projectDir);
  await rm(projectDir, { recursive: true, force: true });
  return { path: projectDir, deleted: existed };
}

async function removeProjectState(project) {
  try {
    const state = await readJson(STATE_PATH, {});
    const keys = new Set([project.id, slugify(project.name)].filter(Boolean));
    let changed = false;
    for (const key of keys) {
      if (Object.hasOwn(state, key)) {
        delete state[key];
        changed = true;
      }
    }
    if (changed) await writeJson(STATE_PATH, state);
    return changed;
  } catch (err) {
    console.warn(`Could not prune project state for ${projectKey(project)}: ${err.message}`);
    return false;
  }
}

async function githubFetch(url) {
  if (!GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not configured.');
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'steward-project-manager',
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`GitHub ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  return { body, link: response.headers.get('link') || '' };
}

function nextLink(link) {
  const match = link.match(/<([^>]+)>;\s*rel="next"/);
  return match?.[1] || '';
}

async function listRepos() {
  const repos = [];
  let url = 'https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member';
  while (url && repos.length < 1000) {
    const { body, link } = await githubFetch(url);
    for (const repo of body) {
      repos.push({
        fullName: repo.full_name,
        name: repo.name,
        owner: repo.owner?.login,
        private: Boolean(repo.private),
        archived: Boolean(repo.archived),
        fork: Boolean(repo.fork),
        pushedAt: repo.pushed_at,
        updatedAt: repo.updated_at,
        language: repo.language,
        description: repo.description || '',
        htmlUrl: repo.html_url,
      });
    }
    url = nextLink(link);
  }
  return repos;
}

async function routeApi(req, res, url) {
  if (url.pathname === '/api/session' && req.method === 'POST') {
    const client = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    if (!loginLimiter.allowed(client)) {
      res.setHeader?.('retry-after', '300');
      json(res, 429, { error: 'Too many login attempts' });
      return;
    }
    const body = await readBody(req);
    if (safeEqualText(body.password, HERMES_PASSWORD)) {
      loginLimiter.succeeded(client);
      const token = createSession(SESSION_SECRET);
      res.setHeader?.('set-cookie', `hpm_session=${token}; Path=/; Max-Age=28800; HttpOnly; SameSite=Lax; Secure`);
      json(res, 200, { ok: true });
      return;
    }
    loginLimiter.failed(client);
    json(res, 401, { error: 'Invalid password' });
    return;
  }
  if (!requireAuth(req, res)) return;

  if (url.pathname === '/api/repos' && req.method === 'GET') {
    json(res, 200, { repos: await listRepos() });
    return;
  }

  if (url.pathname === '/api/news' && req.method === 'GET') {
    json(res, 200, { news: await readJson(NEWS_PATH, { generatedAt: null, topics: [] }) });
    return;
  }

  if (url.pathname === '/api/news/topics' && req.method === 'GET') {
    const stored = await readJson(NEWS_TOPICS_PATH, { topics: [] });
    json(res, 200, { topics: Array.isArray(stored.topics) ? stored.topics : [] });
    return;
  }

  // The automation-runner watches this file's mtime and re-runs the news-digest
  // job within a minute of a change, so saved topics take effect immediately.
  if (url.pathname === '/api/news/topics' && req.method === 'PUT') {
    const body = await readBody(req);
    const seen = new Set();
    const topics = (Array.isArray(body.topics) ? body.topics : [])
      .map((topic) => String(topic || '').trim().slice(0, 100))
      .filter((topic) => topic && !seen.has(topic.toLowerCase()) && seen.add(topic.toLowerCase()))
      .slice(0, 10);
    if (!topics.length) {
      json(res, 400, { error: 'Provide at least one topic (max 10, 100 chars each).' });
      return;
    }
    await writeJson(NEWS_TOPICS_PATH, { topics, updatedAt: new Date().toISOString() });
    json(res, 200, { topics });
    return;
  }

  if (url.pathname === '/api/projects' && req.method === 'GET') {
    json(res, 200, {
      projects: consolidateProjects(await readJson(REGISTRY_PATH, [])),
      state: await readJson(STATE_PATH, {}),
    });
    return;
  }

  if (url.pathname === '/api/projects' && req.method === 'POST') {
    const input = await readBody(req);
    const records = await readJson(REGISTRY_PATH, []);
    let result;
    try { result = saveProject(records, input); }
    catch (error) { json(res, 400, { error: error.message }); return; }
    const { project, projects } = result;
    await writeJson(REGISTRY_PATH, projects);
    json(res, 200, { project, projects });
    return;
  }

  const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(projectMatch[1]);
    const projects = await readJson(REGISTRY_PATH, []);
    const project = projects.find((item) => projectKey(item) === id);
    if (!project) {
      json(res, 404, { error: 'Project not found' });
      return;
    }
    const files = await deleteProjectFiles(project);
    const stateRemoved = await removeProjectState(project);
    const consolidated = consolidateProjects(projects);
    const unique = consolidated.filter(item => projectIdentity(item) === projectIdentity(project));
    const next = projects.filter(item => projectKey(item) !== id &&
      !(unique.length === 1 && projectIdentity(project) && projectIdentity(item) === projectIdentity(project)));
    await writeJson(REGISTRY_PATH, next);
    json(res, 200, { projects: next, files, stateRemoved });
    return;
  }

  json(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) await routeApi(req, res, url);
    // API-only service since the legacy UI was removed — the Projects UI lives in
    // workspace-ui (forge). Non-API paths get an unauthenticated info line so the
    // automation-runner health probe on '/' stays green.
    else send(res, 200, 'steward-project-manager API. UI: workspace-ui (forge). Endpoints: /api/repos, /api/projects, /api/news, /api/session.\n', { 'content-type': 'text/plain; charset=utf-8' });
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err.message });
  }
});

server.listen(PORT, () => console.log(`project-manager listening on :${server.address().port}`));
