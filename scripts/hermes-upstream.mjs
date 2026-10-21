#!/usr/bin/env node

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const lockPath = join(root, 'upstream', 'hermes-images.lock.json');
const composePath = join(root, 'docker-compose.yml');
const dockerfilePath = join(root, 'hermes-workspace', 'Dockerfile');
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const supportedPlatforms = ['linux/amd64', 'linux/arm64'];

function fail(message) {
  throw new Error(message);
}

function readLock() {
  return JSON.parse(readFileSync(lockPath, 'utf8'));
}

function imageRef(image) {
  return `${image.repository}:${image.channel}@${image.indexDigest}`;
}

function validateSourceOverride(image) {
  const source = image.sourceOverride;
  if (source === undefined) return;
  if (!source || typeof source !== 'object' || Array.isArray(source)) fail('Invalid Agent source override.');
  if (source.source !== 'https://github.com/NousResearch/hermes-agent') fail('Invalid Agent source override repository.');
  for (const field of ['baseRevision', 'revision']) {
    if (!revisionPattern.test(source[field] || '')) fail(`Invalid Agent sourceOverride.${field}.`);
  }
  for (const field of ['baseArchiveDigest', 'archiveDigest']) {
    if (!digestPattern.test(source[field] || '')) fail(`Invalid Agent sourceOverride.${field}.`);
  }
  if (source.baseRevision !== image.sourceRevision) fail('Agent source override base does not match its immutable image revision.');
}

function sourceArgs(image) {
  const source = image.sourceOverride;
  return {
    HERMES_AGENT_BASE_REVISION: source?.baseRevision || '',
    HERMES_AGENT_BASE_ARCHIVE_DIGEST: source?.baseArchiveDigest || '',
    HERMES_AGENT_SOURCE_REVISION: source?.revision || '',
    HERMES_AGENT_SOURCE_ARCHIVE_DIGEST: source?.archiveDigest || '',
  };
}

function validateImage(name, image) {
  if (!image || typeof image !== 'object') fail(`Missing images.${name} in Hermes lock.`);
  if (!/^(docker\.io|ghcr\.io)\/[a-z0-9._/-]+$/i.test(image.repository || '')) {
    fail(`Invalid images.${name}.repository: ${image.repository}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(image.channel || '')) fail(`Invalid images.${name}.channel.`);
  if (!digestPattern.test(image.indexDigest || '')) fail(`Invalid images.${name}.indexDigest.`);
  if (!revisionPattern.test(image.sourceRevision || '')) fail(`Invalid images.${name}.sourceRevision.`);
  if (name === 'agent') validateSourceOverride(image);
  for (const platform of supportedPlatforms) {
    if (!digestPattern.test(image.platformDigests?.[platform] || '')) {
      fail(`Invalid images.${name}.platformDigests[${platform}].`);
    }
  }
}

function expectedCompose(lock) {
  return {
    agent: imageRef(lock.images.agent),
    workspace: imageRef(lock.images.workspace),
  };
}

function verify() {
  const lock = readLock();
  if (lock.schemaVersion !== 1) fail(`Unsupported Hermes lock schema ${lock.schemaVersion}.`);
  validateImage('agent', lock.images?.agent);
  validateImage('workspace', lock.images?.workspace);

  const compose = readFileSync(composePath, 'utf8');
  const expected = expectedCompose(lock);
  const agent = compose.match(/^\s*agent-image:\s*&hermes-agent-image\s+(\S+)\s*$/m)?.[1];
  const workspace = compose.match(/^\s*workspace-image:\s*&hermes-workspace-image\s+(\S+)\s*$/m)?.[1];
  if (agent !== expected.agent) fail(`Compose agent lock drift: expected ${expected.agent}, found ${agent || 'nothing'}.`);
  if (workspace !== expected.workspace) fail(`Compose workspace lock drift: expected ${expected.workspace}, found ${workspace || 'nothing'}.`);

  for (const [name, value] of Object.entries(sourceArgs(lock.images.agent))) {
    const found = compose.match(new RegExp(`^\\s*${name}:\\s*"([^"\\n]*)"\\s*$`, 'm'))?.[1];
    if (found !== value) fail(`Compose Agent source pin drift for ${name}.`);
  }
  const agentDockerfile = readFileSync(join(root, 'hermes-agent', 'Dockerfile'), 'utf8');
  if (!/^ARG HERMES_AGENT_BASE_IMAGE\r?\nFROM \$\{HERMES_AGENT_BASE_IMAGE\}/m.test(agentDockerfile)) {
    fail('Hermes Agent Dockerfile must receive its immutable base through HERMES_AGENT_BASE_IMAGE.');
  }
  for (const name of Object.keys(sourceArgs(lock.images.agent))) {
    if (!agentDockerfile.includes(`ARG ${name}\n`)) fail(`Agent Dockerfile is missing source argument ${name}.`);
  }
  if (!agentDockerfile.includes('/opt/hermes/.venv/bin/python /tmp/apply-source-override.py')) {
    fail('Agent Dockerfile must verify and apply the locked source override.');
  }

  const dockerfile = readFileSync(dockerfilePath, 'utf8');
  if (!/^ARG HERMES_WORKSPACE_BASE_IMAGE\r?\nFROM \$\{HERMES_WORKSPACE_BASE_IMAGE\}/m.test(dockerfile)) {
    fail('Hermes Workspace Dockerfile must receive its immutable base through HERMES_WORKSPACE_BASE_IMAGE.');
  }
  if (/^FROM\s+.*hermes-workspace:(latest|main)(?:\s|$)/mi.test(dockerfile)) {
    fail('Hermes Workspace Dockerfile contains an unpinned upstream FROM.');
  }
  console.log('Hermes upstream lock is valid and materialized in Compose.');
}

function inspectImage(image) {
  const trackedRef = `${image.repository}:${image.channel}`;
  const result = spawnSync(
    'docker',
    ['buildx', 'imagetools', 'inspect', trackedRef, '--format', '{{json .}}'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) fail(`Could not inspect ${trackedRef}:\n${result.stderr || result.stdout}`);

  const data = JSON.parse(result.stdout);
  const indexDigest = data.manifest?.digest;
  if (!digestPattern.test(indexDigest || '')) fail(`Registry returned an invalid index digest for ${trackedRef}.`);

  const platformDigests = {};
  for (const platform of supportedPlatforms) {
    const [os, architecture] = platform.split('/');
    const descriptor = data.manifest?.manifests?.find(
      (item) => item.platform?.os === os && item.platform?.architecture === architecture,
    );
    if (!digestPattern.test(descriptor?.digest || '')) fail(`Registry did not publish ${platform} for ${trackedRef}.`);
    platformDigests[platform] = descriptor.digest;
  }

  const productionImage = data.image?.['linux/amd64'];
  const labels = productionImage?.config?.Labels || productionImage?.config?.labels || {};
  let sourceRevision = labels['org.opencontainers.image.revision'];
  if (!revisionPattern.test(sourceRevision || '')) {
    const history = productionImage?.history || [];
    const shaArg = [...history].reverse().find((item) => /ARG HERMES_GIT_SHA=[0-9a-f]{40}/.test(item.created_by || ''));
    sourceRevision = shaArg?.created_by?.match(/ARG HERMES_GIT_SHA=([0-9a-f]{40})/)?.[1];
  }
  if (!revisionPattern.test(sourceRevision || '')) fail(`Registry metadata did not include a source revision for ${trackedRef}.`);

  return {
    ...image,
    indexDigest,
    platformDigests,
    sourceRevision,
    publishedAt: productionImage?.created || null,
  };
}

function materialize(lock) {
  const expected = expectedCompose(lock);
  let compose = readFileSync(composePath, 'utf8');
  const replacements = [
    [/^(\s*agent-image:\s*&hermes-agent-image\s+)\S+(\s*)$/m, `$1${expected.agent}$2`],
    [/^(\s*workspace-image:\s*&hermes-workspace-image\s+)\S+(\s*)$/m, `$1${expected.workspace}$2`],
  ];
  for (const [pattern, replacement] of replacements) {
    if (!pattern.test(compose)) fail(`Could not find Compose image anchor matching ${pattern}.`);
    compose = compose.replace(pattern, replacement);
  }
  for (const [name, value] of Object.entries(sourceArgs(lock.images.agent))) {
    const pattern = new RegExp(`^(\\s*${name}:\\s*)"[^"\\n]*"`, 'm');
    if (!pattern.test(compose)) fail(`Missing Compose source argument ${name}.`);
    compose = compose.replace(pattern, `$1"${value}"`);
  }
  writeFileSync(composePath, compose);
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
}

function compareUrl(image, oldRevision, newRevision) {
  return `${image.source}/compare/${oldRevision}...${newRevision}`;
}

function summary(oldLock, newLock, changes) {
  const lines = [
    '## Hermes upstream update',
    '',
    'This PR was generated from immutable OCI registry metadata. It does not merge upstream Git history and it does not deploy by itself.',
    '',
    '| Component | Previous revision | Proposed revision | Registry digest |',
    '|---|---|---|---|',
  ];
  for (const name of ['agent', 'workspace']) {
    const before = oldLock.images[name];
    const after = newLock.images[name];
    lines.push(`| ${name} | \`${before.sourceRevision.slice(0, 12)}\` | [\`${after.sourceRevision.slice(0, 12)}\`](${compareUrl(after, before.sourceRevision, after.sourceRevision)}) | \`${after.indexDigest}\` |`);
  }
  if (newLock.images.agent.sourceOverride) {
    const source = newLock.images.agent.sourceOverride;
    lines.push('', `Agent source override held at [${source.revision}](${source.source}/commit/${source.revision}); the table describes its dependency base. Updating that base requires a reviewed source-build update.`);
  }
  lines.push(
    '',
    `Changed components: ${changes.length ? changes.join(', ') : 'none'}.`,
    '',
    '### Review policy',
    '',
    '- Compatibility CI must build the pinned Workspace overlay and start the pinned Agent/Workspace stack.',
    '- Backend, security, and protocol fixes may flow through after the contracts pass.',
    '- Upstream visual features require a manual port/review because Steward serves its own frontend.',
    '- Merge only after reviewing the upstream comparisons and the compatibility report.',
  );
  return `${lines.join('\n')}\n`;
}

function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function discover({ write = false, summaryFile } = {}) {
  const oldLock = readLock();
  validateImage('agent', oldLock.images?.agent);
  validateImage('workspace', oldLock.images?.workspace);
  const newLock = structuredClone(oldLock);
  const changes = [];

  for (const name of ['agent', 'workspace']) {
    if (name === 'agent' && oldLock.images.agent.sourceOverride) {
      console.log(`Agent source override held at ${oldLock.images.agent.sourceOverride.revision}; published base ${oldLock.images.agent.sourceRevision} remains fixed pending a reviewed source-build update.`);
      continue;
    }
    const discovered = inspectImage(oldLock.images[name]);
    newLock.images[name] = discovered;
    if (
      supportedPlatforms.some(
        (platform) => discovered.platformDigests[platform] !== oldLock.images[name].platformDigests[platform],
      ) ||
      discovered.sourceRevision !== oldLock.images[name].sourceRevision
    ) changes.push(name);
  }

  const changed = changes.length > 0;
  if (changed) newLock.updatedAt = new Date().toISOString();
  const markdown = summary(oldLock, newLock, changes);
  if (summaryFile) writeFileSync(summaryFile, markdown);
  if (write && changed) materialize(newLock);
  writeOutput('changed', String(changed));
  writeOutput('components', changes.join(','));
  console.log(markdown);
  if (!changed) console.log(oldLock.images.agent.sourceOverride ? 'No image changes; Agent source override remains held for manual review.' : 'Hermes images are already current.');
}

function usage() {
  console.error('Usage: node scripts/hermes-upstream.mjs verify | materialize | discover [--write] [--summary-file PATH]');
  process.exitCode = 2;
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'verify') verify();
  else if (command === 'materialize') {
    const lock = readLock();
    validateImage('agent', lock.images?.agent);
    validateImage('workspace', lock.images?.workspace);
    materialize(lock);
    verify();
  }
  else if (command === 'discover') {
    const write = args.includes('--write');
    const summaryIndex = args.indexOf('--summary-file');
    discover({ write, summaryFile: summaryIndex >= 0 ? args[summaryIndex + 1] : undefined });
  } else usage();
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}
