// Dry-run by default. --apply makes a timestamped backup before an atomic write.
// Stop project-manager while applying so API writes cannot race this migration.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { consolidateProjects } from './project-records.mjs';
const file = process.env.PROJECT_REGISTRY_PATH || '/workspace/projects/projects.json';
const source = await readFile(file, 'utf8');
const before = JSON.parse(source);
const after = consolidateProjects(before);
console.log(JSON.stringify({ before: before.length, after: after.length, projects: after.map(p => ({ id: p.id, name: p.name, repos: Object.keys(p.repos || {}).length, incidentHubProjectId: p.incidentHubProjectId })) }));
if (process.argv.includes('--apply') && before.length !== after.length) {
  const backup = `${file}.before-dedup-${Date.now()}.bak`;
  await writeFile(backup, source, { flag: 'wx', mode: 0o600 });
  if (await readFile(file, 'utf8') !== source) throw new Error('Registry changed during reconciliation. Retry while project-manager is stopped.');
  const tmp = `${file}.dedup-${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(after, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(tmp, file);
  console.log(`Saved consolidated registry. Backup: ${backup}`);
}
