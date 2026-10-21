import { execFile } from 'node:child_process';
import http from 'node:http';
import { access, appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelType, Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { Octokit } from '@octokit/rest';
import { installConditionalRequests } from './github-conditional-requests.mjs';
import {
  importedIssueTaskIsMissing,
  importedIssueTaskTitle,
  isIncidentHubIssue,
  isLegacyImportedIssueTaskTitle,
  priorityForGithubIssue,
  reconcileGithubIssueTasks,
  collectCiAutofixRetirementEvidence,
} from './github-task-sync.mjs';
import { loadProjectRegistry, mergeLifecycleIssueProjects, runRegistryReconciler } from './project-registry-reconciler.mjs';
import { listWorkProjection } from './work-projection-client.mjs';
import { issueDescription, refreshIssueDescription, descriptionBelongsToIssue, adoptImportedIssueTasks } from './github-issue-description.mjs';

const execFileAsync = promisify(execFile);

const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const DISCORD_CATEGORY_NAME = process.env.DISCORD_CATEGORY_NAME || 'HERMES';
const ENABLE_MESSAGE_CONTENT = process.env.DISCORD_ENABLE_MESSAGE_CONTENT === 'true';
const REGISTRY_PATH = process.env.PROJECT_REGISTRY_PATH || '/workspace/projects/projects.json';
const STATE_PATH = process.env.PROJECT_STATE_PATH || '/workspace/projects/project-state.json';
const PROJECT_ROOT = process.env.PROJECT_ROOT || '/workspace/projects';
const POLL_MS = Number(process.env.PROJECT_REGISTRY_POLL_MS || 30_000);
const AUTO_SYNC_REPOS = process.env.PROJECT_AUTO_SYNC_REPOS !== 'false';
const REPO_SYNC_INTERVAL_MS = Number(process.env.PROJECT_REPO_SYNC_INTERVAL_MS || 6 * 60 * 60 * 1000);
const ISSUE_SYNC_INTERVAL_MS = Number(process.env.PROJECT_ISSUE_SYNC_INTERVAL_MS || 15 * 60 * 1000);
const REGISTRY_RECONCILE_INTERVAL_MS = Number(process.env.PROJECT_REGISTRY_RECONCILE_INTERVAL_MS || ISSUE_SYNC_INTERVAL_MS);
const ISSUE_SYNC_ENABLED = process.env.PROJECT_ISSUE_SYNC_ENABLED !== 'false';
const ISSUE_SYNC_LIMIT_PER_REPO = Number(process.env.PROJECT_ISSUE_SYNC_LIMIT_PER_REPO || 25);
// The project-registry reconciler reads the canonical registry synced into this
// repo. PROJECT_REGISTRY_PATH is already bound above to the project-bots list
// (projects.json), so this uses a distinct env var and defaults to the shipped
// config/project-registry.json resolved relative to this service directory.
const REGISTRY_RECONCILER_PATH = process.env.REGISTRY_RECONCILER_PATH
  || fileURLToPath(new URL('../config/project-registry.json', import.meta.url));
const REGISTRY_RECONCILER_MODE = process.env.REGISTRY_RECONCILER_MODE || 'observe';
const TICKET_LOOP_DIGEST_PATH = process.env.TICKET_LOOP_DIGEST_PATH || '/workspace/projects/gatekeeper-digest.jsonl';
const WORKSPACE_BASE_URL = (process.env.WORKSPACE_BASE_URL || 'http://hermes-workspace:3000').replace(/\/+$/, '');
const HERMES_PASSWORD = process.env.HERMES_PASSWORD || '';
const LEDGER_URL = (process.env.LEDGER_URL || 'http://ledger:8794').replace(/\/+$/, '');
const LEDGER_READ_TOKEN = process.env.LEDGER_READ_TOKEN || '';
const WORK_PROJECTION_TIMEOUT_MS = Number(process.env.WORK_PROJECTION_TIMEOUT_MS || 5000);
const FORGE_PROJECTION_MODE = process.env.FORGE_PROJECTION_MODE || 'observe';
if (!['off', 'observe', 'dispatch'].includes(FORGE_PROJECTION_MODE)) {
  throw new Error('FORGE_PROJECTION_MODE must be off, observe, or dispatch');
}

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const PROVIDER_BASE_URL = (process.env.PROVIDER_BASE_URL || 'http://provider-gateway:8787/v1').replace(/\/+$/, '');
const PROVIDER_GATEWAY_API_KEY = process.env.PROVIDER_GATEWAY_API_KEY || '';
const DEFAULT_PLANNER_MODEL = process.env.PROJECT_BOT_PLANNER_MODEL || process.env.STEWARD_MODEL_LARGE || process.env.STEWARD_MODEL || '';
const DEFAULT_EXECUTOR_MODEL = process.env.PROJECT_BOT_EXECUTOR_MODEL || process.env.STEWARD_MODEL || '';
const DEFAULT_UTILITY_MODEL = process.env.PROJECT_BOT_UTILITY_MODEL || process.env.STEWARD_MODEL_SMALL || process.env.STEWARD_MODEL || '';
const MODEL_TIMEOUT_MS = Number(process.env.PROJECT_MODEL_TIMEOUT_MS || 600_000);

const octokit = new Octokit({ auth: GITHUB_TOKEN || undefined });
installConditionalRequests(octokit, { log: (m) => console.log(m) });
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    ...(ENABLE_MESSAGE_CONTENT ? [GatewayIntentBits.MessageContent] : []),
  ],
  partials: [Partials.Channel],
});

let projects = [];
let state = {};
let provisioning = false;
let repoSyncing = false;
let issueSyncing = false;
let registryReconciling = false;
let workspaceSessionCookie = '';

function slugify(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/['"]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function normalizeRepos(project) {
  const repos = project.repos || project.githubRepos || project.githubRepo || [];
  if (typeof repos === 'string') return { monorepo: repos };
  if (Array.isArray(repos)) {
    return Object.fromEntries(repos.map((repo, index) => [index === 0 ? 'monorepo' : `repo-${index + 1}`, repo]));
  }
  return repos;
}

function splitRepo(repo) {
  const [owner, name] = String(repo || '').split('/');
  if (!owner || !name) throw new Error(`Invalid repo '${repo}'. Expected owner/name.`);
  return { owner, repo: name };
}

function publicRepoUrl(repoFullName) {
  return `https://github.com/${repoFullName}.git`;
}

function githubAuthHeaderArgs() {
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString('base64')}`;
  return ['-c', `http.https://github.com/.extraheader=${header}`];
}

// child_process errors embed the full argv (including the auth header) in
// err.message/err.cmd, and those strings reach Discord replies, the state
// file, and logs. Scrub the token and its base64 form before rethrowing.
function redactGitSecrets(text) {
  let out = String(text || '');
  if (GITHUB_TOKEN) {
    out = out.split(GITHUB_TOKEN).join('***');
    out = out.split(Buffer.from(`x-access-token:${GITHUB_TOKEN}`).toString('base64')).join('***');
  }
  return out;
}

async function runAuthedGit(args, opts) {
  try {
    return await execFileAsync('git', args, opts);
  } catch (err) {
    throw new Error(redactGitSecrets(err.message));
  }
}

function normalizeRepoIdentity(value) {
  return String(value || '')
    .trim()
    .replace(/^git@github\.com:/i, 'github.com/')
    .replace(/^https?:\/\/(?:[^/@]+@)?github\.com\//i, 'github.com/')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

function remoteMatchesRepo(remoteUrl, repoFullName) {
  return normalizeRepoIdentity(remoteUrl) === normalizeRepoIdentity(`github.com/${repoFullName}`);
}

function projectKey(project) {
  return project.id || slugify(project.name);
}

async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`Could not load ${file}: ${err.message}`);
    return fallback;
  }
}

async function saveState() {
  await mkdir(path.dirname(STATE_PATH), { recursive: true });
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2));
}

async function loadProjects() {
  let fileConfig = await loadJson(REGISTRY_PATH, null);
  if (fileConfig === null) {
    const registry = await loadJson(REGISTRY_RECONCILER_PATH, { projects: {} });
    fileConfig = Object.entries(registry.projects || {}).map(([id, project]) => ({ id, name: id, enabled: true, repos: normalizeRepos(project) }));
    await writeFile(REGISTRY_PATH, JSON.stringify(fileConfig, null, 2));
  }
  const envConfig = process.env.PROJECT_BOTS_JSON ? JSON.parse(process.env.PROJECT_BOTS_JSON) : [];
  const next = [...(Array.isArray(fileConfig) ? fileConfig : []), ...(Array.isArray(envConfig) ? envConfig : [])]
    .filter((project) => project?.enabled !== false)
    .map((project) => ({
      ...project,
      id: projectKey(project),
      name: project.name || projectKey(project),
      repos: normalizeRepos(project),
      prefix: project.prefix || '!',
      plannerModel: project.plannerModel || DEFAULT_PLANNER_MODEL,
      executorModel: project.executorModel || DEFAULT_EXECUTOR_MODEL,
      utilityModel: project.utilityModel || DEFAULT_UTILITY_MODEL,
    }))
    .filter((project) => project.id && project.name);
  projects = next;
  return next;
}

async function discordRequest(method, route, body) {
  const response = await fetch(`https://discord.com/api/v10${route}`, {
    method,
    headers: {
      authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Discord ${method} ${route} ${response.status}: ${JSON.stringify(payload).slice(0, 800)}`);
  return payload;
}

async function ensureCategory(channels) {
  const existing = channels.find((channel) => channel.type === ChannelType.GuildCategory && channel.name === DISCORD_CATEGORY_NAME);
  if (existing) return existing;
  return discordRequest('POST', `/guilds/${DISCORD_GUILD_ID}/channels`, {
    name: DISCORD_CATEGORY_NAME,
    type: ChannelType.GuildCategory,
  });
}

async function ensureProjectChannel(project, channels, category) {
  const key = projectKey(project);
  const current = state[key] || {};
  if (current.channelId && channels.some((channel) => channel.id === current.channelId)) return current.channelId;

  const desiredName = project.channelName || `hermes-${slugify(project.name)}`;
  const existing = channels.find((channel) => channel.type === ChannelType.GuildText && channel.name === desiredName);
  if (existing) {
    state[key] = { ...current, channelId: existing.id, channelName: existing.name };
    await saveState();
    return existing.id;
  }

  const created = await discordRequest('POST', `/guilds/${DISCORD_GUILD_ID}/channels`, {
    name: desiredName,
    type: ChannelType.GuildText,
    parent_id: category.id,
    topic: `Hermes project automation for ${project.name}`,
  });
  state[key] = { ...current, channelId: created.id, channelName: created.name };
  await saveState();
  console.log(`[${project.name}] created Discord channel #${created.name}`);
  return created.id;
}

async function ensureProjectWebhook(project, channelId) {
  const key = projectKey(project);
  const current = state[key] || {};
  if (current.webhookId) return current.webhookId;

  const webhooks = await discordRequest('GET', `/channels/${channelId}/webhooks`);
  const webhookName = project.webhookName || `Hermes ${project.name}`;
  const existing = webhooks.find((webhook) => webhook.name === webhookName);
  if (existing) {
    state[key] = { ...current, webhookId: existing.id };
    await saveState();
    return existing.id;
  }

  const created = await discordRequest('POST', `/channels/${channelId}/webhooks`, { name: webhookName });
  state[key] = { ...current, webhookId: created.id };
  await saveState();
  console.log(`[${project.name}] created Discord webhook ${created.id}`);
  return created.id;
}

function projectDir(project) {
  const organization = slugify(project.organization || (Array.isArray(project.organizations) ? project.organizations.join('-') : ''));
  const projectName = slugify(project.name);
  return organization ? path.join(PROJECT_ROOT, organization, projectName) : path.join(PROJECT_ROOT, projectName);
}

function repoDir(project, label) {
  return path.join(projectDir(project), slugify(label));
}

function repoFingerprint(project) {
  return JSON.stringify(Object.entries(project.repos || {}).sort(([a], [b]) => a.localeCompare(b)));
}

async function pathExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function originUrl(repoPath) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', `safe.directory=${repoPath}`, '-C', repoPath, 'config', '--get', 'remote.origin.url'],
      { timeout: 30_000 },
    );
    return stdout.trim();
  } catch {
    return '';
  }
}

async function syncRepo(project, label, repoFullName) {
  if (!GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not set');
  splitRepo(repoFullName);
  const targetProjectDir = projectDir(project);
  const targetRepoDir = repoDir(project, label);
  await mkdir(targetProjectDir, { recursive: true });

  const publicUrl = publicRepoUrl(repoFullName);
  const authArgs = githubAuthHeaderArgs();
  if (await pathExists(path.join(targetRepoDir, '.git'))) {
    const remoteUrl = await originUrl(targetRepoDir);
    if (remoteUrl && !remoteMatchesRepo(remoteUrl, repoFullName)) {
      throw new Error(`${label} path ${targetRepoDir} points to ${remoteUrl}, expected ${publicUrl}`);
    }
    await runAuthedGit(
      [...authArgs, '-c', `safe.directory=${targetRepoDir}`, '-C', targetRepoDir, 'pull', '--ff-only'],
      { timeout: 120_000 },
    );
    return `${label}: pulled ${repoFullName}`;
  }
  if (await pathExists(targetRepoDir)) throw new Error(`${label} path ${targetRepoDir} exists but is not a Git repository`);
  await runAuthedGit([...authArgs, 'clone', publicUrl, targetRepoDir], { timeout: 300_000 });
  return `${label}: cloned ${repoFullName}`;
}

async function syncProjectRepos(project) {
  const entries = Object.entries(project.repos || {});
  if (!entries.length) return ['No repos configured.'];
  const results = [];
  for (const [label, repo] of entries) {
    results.push(await syncRepo(project, label, repo));
  }
  return results;
}

async function needsRepoSync(project, current) {
  const fingerprint = repoFingerprint(project);
  if (current.repoSyncFingerprint !== fingerprint) return true;
  for (const label of Object.keys(project.repos || {})) {
    if (!(await pathExists(path.join(repoDir(project, label), '.git')))) return true;
  }
  return false;
}

async function syncProjectReposIfNeeded(project) {
  if (!AUTO_SYNC_REPOS) return;
  const current = state[project.id] || {};
  if (!(await needsRepoSync(project, current))) return;
  const results = await syncProjectRepos(project);
  state[project.id] = {
    ...current,
    repoSyncFingerprint: repoFingerprint(project),
    repoSyncedAt: new Date().toISOString(),
    repoSyncResults: results,
    repoSyncError: undefined,
  };
  await saveState();
  console.log(`[${project.name}] synced project repos: ${results.join('; ')}`);
}

async function syncProjectReposScheduled(project) {
  if (!AUTO_SYNC_REPOS) return;
  const results = await syncProjectRepos(project);
  state[project.id] = {
    ...(state[project.id] || {}),
    repoSyncFingerprint: repoFingerprint(project),
    repoSyncedAt: new Date().toISOString(),
    repoSyncResults: results,
    repoSyncError: undefined,
  };
  await saveState();
  console.log(`[${project.name}] scheduled repo sync: ${results.join('; ')}`);
}

async function scheduledRepoSync() {
  if (repoSyncing || issueSyncing || provisioning) return;
  repoSyncing = true;
  try {
    await loadProjects();
    state = await loadJson(STATE_PATH, {});
    if (!GITHUB_TOKEN) {
      console.warn('GITHUB_TOKEN is not set; cannot run scheduled repo sync.');
      return;
    }
    for (const project of projects) {
      try {
        await syncProjectReposScheduled(project);
      } catch (err) {
        state[project.id] = {
          ...(state[project.id] || {}),
          repoSyncError: err.message,
          repoSyncFailedAt: new Date().toISOString(),
        };
        await saveState();
        console.error(`[${project.name}] scheduled repo sync failed:`, err);
      }
    }
  } finally {
    repoSyncing = false;
  }
}

async function provisionProjects() {
  if (provisioning || issueSyncing || repoSyncing) return;
  provisioning = true;
  try {
    await loadProjects();
    state = await loadJson(STATE_PATH, {});
    if (!projects.length) {
      console.log(`No projects configured. Add entries to ${REGISTRY_PATH}.`);
      return;
    }
    if (GITHUB_TOKEN) {
      for (const project of projects) {
        try {
          await syncProjectReposIfNeeded(project);
        } catch (err) {
          state[project.id] = {
            ...(state[project.id] || {}),
            repoSyncError: err.message,
            repoSyncFailedAt: new Date().toISOString(),
          };
          await saveState();
          console.error(`[${project.name}] repo sync failed:`, err);
        }
      }
    } else if (AUTO_SYNC_REPOS) {
      console.warn('GITHUB_TOKEN is not set; cannot auto-sync project repositories.');
    }
    if (!DISCORD_BOT_TOKEN || !DISCORD_GUILD_ID) {
      return;
    }

    const channels = await discordRequest('GET', `/guilds/${DISCORD_GUILD_ID}/channels`);
    const category = await ensureCategory(channels);
    const freshChannels = await discordRequest('GET', `/guilds/${DISCORD_GUILD_ID}/channels`);
    for (const project of projects) {
      const channelId = await ensureProjectChannel(project, freshChannels, category);
      await ensureProjectWebhook(project, channelId);
      state[project.id] = { ...(state[project.id] || {}), channelId, provisionedAt: new Date().toISOString() };
    }
    await saveState();
  } catch (err) {
    console.error('Project provisioning failed:', err);
  } finally {
    provisioning = false;
  }
}

async function ensureWorkspaceSession(force = false) {
  if (workspaceSessionCookie && !force) return workspaceSessionCookie;
  if (!HERMES_PASSWORD) throw new Error('HERMES_PASSWORD is not set');
  const response = await fetch(`${WORKSPACE_BASE_URL}/api/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: HERMES_PASSWORD }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`workspace auth ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  const setCookie = response.headers.get('set-cookie') || '';
  const sessionCookie = setCookie.split(';').find((part) => part.trim().startsWith('claude-auth='));
  if (!sessionCookie) throw new Error('workspace auth did not return a claude-auth cookie');
  workspaceSessionCookie = sessionCookie.trim();
  return workspaceSessionCookie;
}

async function workspaceJson(pathname, options = {}) {
  const cookie = await ensureWorkspaceSession();
  const headers = {
    ...(options.headers || {}),
    cookie,
  };
  let response = await fetch(`${WORKSPACE_BASE_URL}${pathname}`, { ...options, headers });
  let body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    const refreshed = await ensureWorkspaceSession(true);
    response = await fetch(`${WORKSPACE_BASE_URL}${pathname}`, {
      ...options,
      headers: { ...(options.headers || {}), cookie: refreshed },
    });
    body = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(`workspace ${pathname} ${response.status}: ${JSON.stringify(body).slice(0, 500)}`);
  return body;
}

function issueTaskPayload(project, label, repoFullName, issue) {
  const labels = issue.labels?.map((item) => item.name || item).filter(Boolean) || [];
  const description = issueDescription(repoFullName, issue);
  return {
    title: importedIssueTaskTitle(repoFullName, issue.number, issue.title),
    description,
    column: 'backlog',
    priority: priorityForGithubIssue(issue),
    assignee: null,
    tags: ['github', ...(isIncidentHubIssue(issue) ? ['incidentHub'] : []), slugify(project.name), slugify(label), ...labels.map(slugify).filter(Boolean)].slice(0, 12),
    created_by: 'project-bots',
    idempotency_key: `github:${repoFullName}#${issue.number}`,
  };
}

async function refreshImportedIssueTask(task, project, label, repoFullName, issue) {
  const currentTitle = task?.title ?? task?.name;
  if (!task?.id) return;
  const patch = {};
  if (isLegacyImportedIssueTaskTitle(currentTitle, project.name, label, issue.number)) {
    patch.title = importedIssueTaskTitle(repoFullName, issue.number, issue.title);
  }
  const description = refreshIssueDescription(task.description, repoFullName, issue);
  if (description !== String(task.description || '')) patch.description = description;
  if (!Object.keys(patch).length) return;
  try {
    await workspaceJson(`/api/claude-tasks/${encodeURIComponent(task.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
    Object.assign(task, patch);
  } catch (err) {
    // Refreshing source details must never block authoritative
    // issue import or reconciliation. It will be retried on the next sync.
    console.warn(`[${project.name}] could not refresh imported issue card ${task.id}: ${err.message}`);
  }
}

async function listRepoIssues(repoFullName) {
  const { owner, repo } = splitRepo(repoFullName);
  const { data } = await octokit.issues.listForRepo({
    owner,
    repo,
    state: 'open',
    per_page: ISSUE_SYNC_LIMIT_PER_REPO,
    sort: 'updated',
    direction: 'desc',
  });
  return data.filter((issue) => !issue.pull_request);
}

// Backstop against duplicate imports: if project-state.json is lost or reset,
// the githubIssueTasks map is empty and every open issue would re-import as a
// duplicate Kanban card. Before creating, look for an existing task carrying
// the "<repo>#<n> · <url>" marker that issueTaskPayload writes into every
// imported description, and re-adopt it into state instead. The cache lives
// for one sync pass (reset in scheduledIssueSync); a failed listing aborts the
// pass rather than risking duplicates.
let existingTasksCache = null;
async function listWorkspaceTasks() {
  if (!existingTasksCache) {
    const body = await workspaceJson('/api/claude-tasks?include_done=true');
    // Fail CLOSED: this backstop only prevents duplicates if the listing is
    // trustworthy. workspaceJson swallows a 200-non-JSON into {}, and upstream
    // shape drift could return something else — either way an empty cache would
    // make us re-create every card. Only accept a real task array (an empty
    // board is fine: [] or {tasks:[]}); anything else aborts this issue's import.
    const list = Array.isArray(body) ? body : (Array.isArray(body?.tasks) ? body.tasks : null);
    if (list === null) throw new Error(`unexpected /api/claude-tasks shape; aborting import to avoid duplicates: ${JSON.stringify(body).slice(0, 120)}`);
    existingTasksCache = list;
  }
  return existingTasksCache;
}

async function findExistingIssueTask(repoFullName, issueNumber) {
  const tasks = await listWorkspaceTasks();
  // Match the canonical source identity, never a quote inside another issue.
  return tasks.find((t) => descriptionBelongsToIssue(t?.description, repoFullName, issueNumber)) || null;
}

async function importIssueTask(project, label, repoFullName, issue) {
  const key = `${repoFullName}#${issue.number}`;
  const current = state[project.id] || {};
  const imported = current.githubIssueTasks || {};
  const prior = imported[key] || null;
  if (prior?.taskId) {
    const tasks = await listWorkspaceTasks();
    if (!importedIssueTaskIsMissing(tasks, key, prior)) {
      await refreshImportedIssueTask(
        tasks.find((task) => String(task?.id) === String(prior.taskId)),
        project,
        label,
        repoFullName,
        issue,
      );
      return null;
    }
    console.warn(`[${project.name}] recreating missing Kanban card ${prior.taskId} for ${key}`);
  }
  const existing = await findExistingIssueTask(repoFullName, issue.number);
  if (existing) {
    await refreshImportedIssueTask(existing, project, label, repoFullName, issue);
    state[project.id] = {
      ...current,
      githubIssueTasks: {
        ...imported,
        [key]: {
          taskId: existing.id || null,
          issueUrl: issue.html_url,
          repo: repoFullName,
          issueNumber: issue.number,
          importedAt: new Date().toISOString(),
          updatedAt: issue.updated_at,
          adopted: true,
          taskMissing: false,
        },
      },
    };
    await saveState();
    return null;
  }
  const payload = issueTaskPayload(project, label, repoFullName, issue);
  const { task } = await workspaceJson('/api/claude-tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (existingTasksCache) existingTasksCache.push({ ...payload, id: task?.id });
  state[project.id] = {
    ...current,
    githubIssueTasks: {
      ...imported,
      [key]: {
        taskId: task?.id || null,
        issueUrl: issue.html_url,
        repo: repoFullName,
        issueNumber: issue.number,
        importedAt: new Date().toISOString(),
        updatedAt: issue.updated_at,
        taskMissing: false,
        ...(prior?.taskId ? { recreatedFromTaskId: prior.taskId, recreatedAt: new Date().toISOString() } : {}),
      },
    },
  };
  await saveState();
  return `${key} -> ${task?.id || 'task'}`;
}

async function syncProjectIssues(project, workItems, lifecycleRepositories) {
  const entries = Object.entries(project.repos || {});
  // Recover mappings before the open-only listing: already-closed issues would
  // otherwise never be rediscovered after project-state is lost or reset.
  const prior = state[project.id] || {};
  state[project.id] = {
    ...prior,
    githubIssueTasks: adoptImportedIssueTasks(await listWorkspaceTasks(), prior.githubIssueTasks, entries.map(([, repo]) => repo)),
  };
  const imported = [];
  for (const [label, repoFullName] of entries) {
    const issues = await listRepoIssues(repoFullName);
    for (const issue of issues) {
      const result = await importIssueTask(project, label, repoFullName, issue);
      if (result) imported.push(result);
    }
  }
  const current = state[project.id] || {};
  const tasks = await listWorkspaceTasks();
  const reconciled = await reconcileGithubIssueTasks({
    imported: current.githubIssueTasks || {},
    tasks,
    workItems,
    lifecycleRepositories,
    projectionMode: FORGE_PROJECTION_MODE,
    getIssue: async ({ repoFullName, issueNumber }) => {
      const { owner, repo } = splitRepo(repoFullName);
      const { data } = await octokit.issues.get({ owner, repo, issue_number: issueNumber });
      return data;
    },
    closeIssue: async ({ repoFullName, issueNumber }, decision = {}) => {
      const { owner, repo } = splitRepo(repoFullName);
      const { data } = await octokit.issues.update({
        owner,
        repo,
        issue_number: issueNumber,
        state: 'closed',
        state_reason: decision.stateReason || 'completed',
      });
      return data;
    },
    commentIssue: async ({ repoFullName, issueNumber }, body) => {
      const { owner, repo } = splitRepo(repoFullName);
      await octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body });
    },
    getWorkflowRun: async ({ repoFullName, runId }) => {
      const { owner, repo } = splitRepo(repoFullName);
      const { data } = await octokit.actions.getWorkflowRun({ owner, repo, run_id: runId });
      return data;
    },
    getCiRetirementEvidence: ({ metadata }) => collectCiAutofixRetirementEvidence({ octokit, metadata }),
    listWorkflowRuns: async ({ repoFullName, workflowId, branch }) => {
      const { owner, repo } = splitRepo(repoFullName);
      const { data } = await octokit.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowId,
        branch,
        per_page: 100,
      });
      return data.workflow_runs || [];
    },
    branchExists: async ({ repoFullName, branch }) => {
      const { owner, repo } = splitRepo(repoFullName);
      try {
        await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
        return true;
      } catch (err) {
        if (err?.status === 404) return false;
        throw err;
      }
    },
    updateTask: (taskId, patch) => workspaceJson(`/api/claude-tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  });
  state[project.id] = {
    ...current,
    githubIssueTasks: reconciled.imported,
    issueSyncedAt: new Date().toISOString(),
    issueSyncError: undefined,
    issueReconcileErrors: reconciled.errors,
    issueReconcileChecked: reconciled.checked,
    issueTasksMovedToDone: reconciled.moved,
    issuesClosedFromDoneTasks: reconciled.issuesClosed,
    forgeProjectionMode: FORGE_PROJECTION_MODE,
    forgeProjectionChanges: reconciled.projected,
    forgeProjectionIntendedChanges: reconciled.intendedChanges,
    forgeLaneMismatches: reconciled.laneMismatches,
    forgeProjectionMissing: reconciled.projectionMissing,
    issuesClosedFromCiRecovery: reconciled.recovered,
    issuesClosedAsObsolete: reconciled.retired,
    issueTasksMovedToDoneFromCiRecovery: reconciled.recoveryTasksMoved,
  };
  await saveState();
  const changes = [
    imported.length ? `imported ${imported.join('; ')}` : 'no new issues',
    reconciled.moved ? `moved ${reconciled.moved} closed issue task(s) to done` : 'no newly closed issue tasks',
    reconciled.issuesClosed ? `closed ${reconciled.issuesClosed} issue(s) from done tasks` : 'no newly completed GitHub issues',
    reconciled.recovered ? `closed ${reconciled.recovered} issue(s) after CI recovery` : 'no CI recovery closures',
    reconciled.retired ? `retired ${reconciled.retired} obsolete CI issue(s)` : '',
    reconciled.errors.length ? `${reconciled.errors.length} reconciliation error(s)` : '',
    reconciled.laneMismatches ? `${reconciled.laneMismatches} Forge lane mismatch(es)` : '',
    reconciled.projected ? `projected ${reconciled.projected} Forge card update(s)` : '',
  ].filter(Boolean).join('; ');
  console.log(`[${project.name}] issue sync complete: ${changes}`);
}

async function scheduledIssueSync() {
  if (issueSyncing || provisioning || repoSyncing || !ISSUE_SYNC_ENABLED) return;
  issueSyncing = true;
  existingTasksCache = null; // re-list workspace tasks once per sync pass
  try {
    await loadProjects();
    const lifecycleRegistry = loadProjectRegistry(REGISTRY_RECONCILER_PATH);
    const lifecycleRepositories = new Set(lifecycleRegistry.repoToSlug.keys());
    const issueProjects = mergeLifecycleIssueProjects(projects, lifecycleRegistry);
    state = await loadJson(STATE_PATH, {});
    if (!GITHUB_TOKEN) {
      console.warn('GITHUB_TOKEN is not set; cannot sync GitHub issues.');
      return;
    }
    if (!HERMES_PASSWORD) {
      console.warn('HERMES_PASSWORD is not set; cannot create Kanban tasks from GitHub issues.');
      return;
    }
    // Projection-enabled modes fail closed. An unavailable or malformed Ledger
    // must never silently restore the old Forge-done -> GitHub-close behavior.
    let workItems;
    if (FORGE_PROJECTION_MODE !== 'off') {
      try {
        workItems = await listWorkProjection({
          baseUrl: LEDGER_URL,
          token: LEDGER_READ_TOKEN,
          timeoutMs: WORK_PROJECTION_TIMEOUT_MS,
        });
      } catch (error) {
        const failedAt = new Date().toISOString();
        for (const project of issueProjects) {
          state[project.id] = {
            ...(state[project.id] || {}),
            issueSyncError: `Work Projection unavailable: ${error.message}`,
            issueSyncFailedAt: failedAt,
            forgeProjectionMode: FORGE_PROJECTION_MODE,
          };
        }
        await saveState();
        console.error('Issue sync stopped before mutation because Work Projection is unavailable:', error.message);
        return;
      }
    }
    for (const project of issueProjects) {
      try {
        await syncProjectIssues(project, workItems, lifecycleRepositories);
      } catch (err) {
        state[project.id] = {
          ...(state[project.id] || {}),
          issueSyncError: err.message,
          issueSyncFailedAt: new Date().toISOString(),
        };
        await saveState();
        console.error(`[${project.name}] issue sync failed:`, err);
      }
    }
  } finally {
    issueSyncing = false;
  }
}

// Add-only project-registry reconciler. Runs on the same cadence as the
// github-task-sync issue reconciliation (ISSUE_SYNC_INTERVAL_MS). It uses the
// registry's own repo list, not the project-bots sync list, and launches in
// observe mode by default (no GitHub writes until promoted to dispatch).
async function scheduledRegistryReconcile() {
  if (registryReconciling) return;
  registryReconciling = true;
  try {
    if (!GITHUB_TOKEN) {
      console.warn('GITHUB_TOKEN is not set; cannot run the project registry reconciler.');
      return;
    }
    const result = await runRegistryReconciler({
      octokit,
      registryPath: REGISTRY_RECONCILER_PATH,
      mode: REGISTRY_RECONCILER_MODE,
      appendAlert: async (entry) => {
        await mkdir(path.dirname(TICKET_LOOP_DIGEST_PATH), { recursive: true });
        await appendFile(TICKET_LOOP_DIGEST_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
      },
      log: (message) => console.log(message),
    });
    if (result?.skipped) return;
    console.log(`[registry-reconciler] ${result.mode}: ${result.report.scanned} scanned, ${result.report.labeled} labeled, ${result.report.flagged} flagged`);
  } catch (err) {
    console.error('Project registry reconciler failed:', err);
  } finally {
    registryReconciling = false;
  }
}

async function callModel(model, messages) {
  let response;
  try {
    response = await fetch(`${PROVIDER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${PROVIDER_GATEWAY_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model, messages }),
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(`model call timed out after ${MODEL_TIMEOUT_MS}ms`);
    }
    throw err;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`provider ${response.status}: ${JSON.stringify(body).slice(0, 600)}`);
  return body.choices?.[0]?.message?.content || '';
}

async function listIssues(project, stateValue = 'open') {
  const repo = Object.values(project.repos || {})[0];
  if (!repo) return [];
  const { owner, repo: repoName } = splitRepo(repo);
  const { data } = await octokit.issues.listForRepo({
    owner,
    repo: repoName,
    state: stateValue,
    per_page: 12,
    sort: 'updated',
    direction: 'desc',
  });
  return data.filter((issue) => !issue.pull_request);
}

async function getIssue(project, issueNumber) {
  const repo = Object.values(project.repos || {})[0];
  if (!repo) throw new Error('No repo configured for this project');
  const { owner, repo: repoName } = splitRepo(repo);
  const { data } = await octokit.issues.get({ owner, repo: repoName, issue_number: issueNumber });
  return data;
}

function issueLine(issue) {
  const labels = issue.labels?.map((label) => label.name || label).filter(Boolean).join(', ');
  return `#${issue.number} ${issue.title}${labels ? ` [${labels}]` : ''}\n${issue.html_url}`;
}

async function summarizeIssues(project, issues) {
  if (!issues.length) return 'No open GitHub issues found.';
  const compact = issues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    labels: issue.labels?.map((label) => label.name || label),
    body: String(issue.body || '').slice(0, 1200),
  }));
  return callModel(project.utilityModel, [
    { role: 'system', content: 'Summarize GitHub issues into concise Discord project updates. Group by priority if obvious.' },
    { role: 'user', content: JSON.stringify(compact, null, 2) },
  ]);
}

async function planIssue(project, issue) {
  return callModel(project.plannerModel, [
    {
      role: 'system',
      content: 'You are a project planner. Convert a GitHub issue into an actionable task plan with dependencies, risks, and next steps.',
    },
    { role: 'user', content: `Project: ${project.name}\nRepos: ${JSON.stringify(project.repos)}\nIssue #${issue.number}: ${issue.title}\n\n${issue.body || ''}` },
  ]);
}

async function sendLong(channel, content) {
  const text = String(content || '').trim() || '(empty)';
  const chunks = text.match(/[\s\S]{1,1900}/g) || ['(empty)'];
  for (const chunk of chunks.slice(0, 5)) await channel.send(chunk);
}

function usage(project) {
  return [
    `**${project.name} commands**`,
    '`!status` - show repo and model routing',
    '`!repos` - list mapped repos',
    '`!sync` - clone or pull mapped repos into the VM project folder',
    '`!issues` - list recent open GitHub issues from the primary repo',
    '`!digest` - summarize recent open GitHub issues',
    '`!plan <issue-number>` - turn one GitHub issue into an actionable plan',
  ].join('\n');
}

async function handleMessage(project, message) {
  if (message.author.bot) return;
  const channelId = state[project.id]?.channelId || project.channelId;
  if (channelId && message.channelId !== channelId) return;
  if (!message.content.startsWith(project.prefix)) return;

  const [command, ...args] = message.content.slice(project.prefix.length).trim().split(/\s+/);
  try {
    if (!command || command === 'help') return sendLong(message.channel, usage(project));
    if (command === 'status') {
      return sendLong(
        message.channel,
        [
          `Project: ${project.name}`,
          `Folder: ${path.join(PROJECT_ROOT, slugify(project.name))}`,
          `Planner: ${project.plannerModel}`,
          `Executor: ${project.executorModel}`,
          `Utility: ${project.utilityModel}`,
        ].join('\n'),
      );
    }
    if (command === 'repos') return sendLong(message.channel, Object.entries(project.repos || {}).map(([k, v]) => `${k}: ${v}`).join('\n') || 'No repos configured.');
    if (command === 'sync') return sendLong(message.channel, (await syncProjectRepos(project)).join('\n'));
    if (command === 'issues') {
      const issues = await listIssues(project);
      return sendLong(message.channel, issues.length ? issues.map(issueLine).join('\n\n') : 'No open issues found.');
    }
    if (command === 'digest') return sendLong(message.channel, await summarizeIssues(project, await listIssues(project)));
    if (command === 'plan') {
      const issueNumber = Number(args[0]);
      if (!Number.isInteger(issueNumber)) return sendLong(message.channel, `Usage: ${project.prefix}plan <issue-number>`);
      return sendLong(message.channel, await planIssue(project, await getIssue(project, issueNumber)));
    }
    return sendLong(message.channel, `Unknown command. Try ${project.prefix}help.`);
  } catch (err) {
    console.error(`[${project.name}] command failed`, err);
    return sendLong(message.channel, `Command failed: ${err.message}`);
  }
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Project bot controller logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, async (message) => {
  for (const project of projects) await handleMessage(project, message);
});

await mkdir(path.dirname(REGISTRY_PATH), { recursive: true });
await loadProjects();
// Internal-only status: never include credentials or repository data.
http.createServer((req, res) => {
  res.writeHead(req.url === '/health' ? 200 : 404, {'content-type':'application/json'});
  res.end(JSON.stringify(req.url === '/health' ? {ok:true, discord:{configured:Boolean(DISCORD_BOT_TOKEN && DISCORD_GUILD_ID), connected:client.isReady()}} : {error:'not found'}));
}).listen(8796, '0.0.0.0');
await provisionProjects();
setInterval(provisionProjects, POLL_MS);
setInterval(scheduledRepoSync, REPO_SYNC_INTERVAL_MS);
setInterval(scheduledIssueSync, ISSUE_SYNC_INTERVAL_MS);
setInterval(scheduledRegistryReconcile, REGISTRY_RECONCILE_INTERVAL_MS);
setTimeout(scheduledIssueSync, 15_000);
setTimeout(scheduledRegistryReconcile, 20_000);

if (!DISCORD_BOT_TOKEN || !DISCORD_GUILD_ID) {
  console.info('Discord: not configured (disabled)');
} else {
  try {
    await client.login(DISCORD_BOT_TOKEN);
  } catch {
    console.warn('Discord login failed; repository sync remains enabled. Check credentials and connectivity.');
  }
}
