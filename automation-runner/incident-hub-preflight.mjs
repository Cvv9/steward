// Read-only deployment gate. Never submits a task, comments, or approves work.
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';

export async function checkIncidentHubWorkflow(env, fetchImpl = fetch, readRegistry = readFile) {
  const checks = [];
  const add = (name, ok) => checks.push({ name, ok: Boolean(ok) });
  const repos = [...new Set(String(env.AUTOMATION_INCIDENT_HUB_REPOS || '').split(',').map(x => x.trim()).filter(Boolean))];
  add('dispatch-enabled', env.AUTOMATION_INCIDENT_HUB_MODE === 'dispatch');
  add('repository-allowlist', repos.length > 0 && repos.every(x => /^[\w.-]+\/[\w.-]+$/.test(x)));
  try {
    const projects = JSON.parse(await readRegistry(env.PROJECT_REGISTRY_PATH || '/workspace/projects/projects.json', 'utf8'));
    const normalize = value => String(value).replace(/^https?:\/\/github.com\//i, '').replace(/^git@github.com:/i, '').replace(/\.git$/i, '').toLowerCase();
    const registered = new Set(projects.filter(p => p.enabled !== false).flatMap(p => Object.values(p.repos || {}).map(normalize)));
    add('steward-repository-coverage', repos.length > 0 && repos.every(r => registered.has(normalize(r))));
  } catch { add('steward-repository-coverage', false); }
  for (const key of ['GITHUB_TOKEN', 'INCIDENT_HUB_API_TOKEN', 'STEWARD_CONTROL_API_TOKEN']) add(key, env[key]);
  const get = async (name, url, token, validate) => {
    try {
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      add(name, response.ok && validate(await response.json()));
    } catch { add(name, false); }
  };
  const hub = String(env.INCIDENT_HUB_API_URL || '').replace(/\/$/, '');
  const steward = String(env.STEWARD_CONTROL_URL || '').replace(/\/$/, '');
  if (hub.startsWith('https://') && env.INCIDENT_HUB_API_TOKEN) {
    await get('incident-hub-projects', `${hub}/v1/projects`, env.INCIDENT_HUB_API_TOKEN, b => Array.isArray(b?.data?.items));
  } else add('incident-hub-projects', false);
  if (steward && env.STEWARD_CONTROL_API_TOKEN) {
    await get('steward-health', `${steward}/integrations/steward/health`, env.STEWARD_CONTROL_API_TOKEN, b => b?.status === 'ok');
    await get('steward-authentication', `${steward}/integrations/steward/v1/registry-cleanups`, env.STEWARD_CONTROL_API_TOKEN, b => Array.isArray(b?.items));
  } else add('steward-authentication', false);
  if (env.GITHUB_TOKEN && checks.find(c => c.name === 'repository-allowlist')?.ok) {
    for (const repo of repos) {
      await get(`github:${repo}`, `https://api.github.com/repos/${repo}/issues?labels=incident%3Adispatchable&per_page=1`, env.GITHUB_TOKEN, Array.isArray);
    }
  }
  return { ready: checks.every(c => c.ok), repositoryCount: repos.length, checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkIncidentHubWorkflow(process.env);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ready ? 0 : 1;
}
