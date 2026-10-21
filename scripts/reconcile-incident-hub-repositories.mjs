import { readFile, writeFile, copyFile, rename, stat, chown, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { pathToFileURL } from 'node:url';

const normalize = value => String(value).replace(/^https?:\/\/github.com\//i, '').replace(/^git@github.com:/i, '').replace(/\.git$/i, '').toLowerCase();
export function reconcile(projects, repositories) {
  if (!Array.isArray(projects) || !Array.isArray(repositories) || !repositories.length) throw Error('Invalid registry or policy');
  const result = structuredClone(projects);
  for (const repo of repositories) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid repository');
    const matches = result.filter(p => Object.values(p.repos || {}).some(r => normalize(r) === normalize(repo)));
    if (matches.some(p => p.enabled === false)) throw Error('Reviewed repository is disabled in execution registry');
    if (matches.length) continue;
    const [owner, name] = repo.split('/');
    const id = `incident-hub-${owner}-${name}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (result.some(p => p.id === id)) throw Error('Project identity collision');
    result.push({ id, name, organization: owner, enabled: true, repos: { source: repo } });
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [registryPath, policyPath] = process.argv.slice(2);
  if (!registryPath || !policyPath) throw Error('Usage: reconcile-incident-hub-repositories.mjs <projects.json> <policy.json>');
  const original = await readFile(registryPath, 'utf8');
  const projects = JSON.parse(original);
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  const result = reconcile(projects, policy.repositories);
  if (result.length !== projects.length) {
    await copyFile(registryPath, `${registryPath}.before-incident-hub-restore`, constants.COPYFILE_EXCL).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const temporary = `${registryPath}.incident-hub-next`;
    // Preserve the existing volume ownership and mode for non-root services.
    await copyFile(registryPath, temporary);
    await writeFile(temporary, JSON.stringify(result, null, 2) + '\n');
    const metadata = await stat(registryPath);
    await chown(temporary, metadata.uid, metadata.gid);
    await chmod(temporary, metadata.mode & 0o777);
    if (await readFile(registryPath, 'utf8') !== original) throw Error('Registry changed during reconciliation');
    await rename(temporary, registryPath);
  }
  console.log(JSON.stringify({ existingProjects: projects.length, addedProjects: result.length - projects.length }));
}
