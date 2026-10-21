#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const CHANNEL_TYPES = new Map([
  [0, 'text'],
  [2, 'voice'],
  [4, 'category'],
  [5, 'announcement'],
  [13, 'stage'],
  [15, 'forum'],
  [16, 'media'],
]);

function parseArgs(argv) {
  const args = {
    category: '',
    confirmDelete: false,
    deleteCategory: false,
    dotenv: '',
    mode: 'category',
    prefix: 'hermes-',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--confirm-delete') args.confirmDelete = true;
    else if (arg === '--delete-category') args.deleteCategory = true;
    else if (arg === '--category') args.category = argv[++index] || '';
    else if (arg === '--dotenv') args.dotenv = argv[++index] || '';
    else if (arg === '--mode') args.mode = argv[++index] || args.mode;
    else if (arg === '--prefix') args.prefix = argv[++index] || '';
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!['category', 'prefix', 'both'].includes(args.mode)) {
    throw new Error('--mode must be one of: category, prefix, both');
  }
  return args;
}

function printHelp() {
  console.log(`Usage:
  npm run cleanup:channels -- [options]

Options:
  --dotenv <path>         Optionally load environment variables from a dotenv file
  --category <name>       Category to clean. Default: DISCORD_CATEGORY_NAME or HERMES
  --mode <category|prefix|both>
                          category: delete channels inside the category
                          prefix: delete channels matching --prefix anywhere
                          both: delete channels matching either rule
                          Default: category
  --prefix <value>        Prefix for --mode prefix/both. Default: hermes-
  --delete-category       Also delete the category after deleting its child channels
  --confirm-delete        Actually delete channels. Without this, the script is a dry run.
  --help                  Show this help

Required env:
  DISCORD_BOT_TOKEN
  DISCORD_GUILD_ID
`);
}

function parseDotenv(text) {
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;

    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

async function loadEnv(file) {
  if (!file) return {};
  try {
    return parseDotenv(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

function required(value, name) {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function discordRequest(token, method, route) {
  const response = await fetch(`https://discord.com/api/v10${route}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      'content-type': 'application/json',
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Discord ${method} ${route} ${response.status}: ${JSON.stringify(body).slice(0, 800)}`);
  }
  return body;
}

function channelLabel(channel) {
  return `#${channel.name} (${CHANNEL_TYPES.get(channel.type) || `type-${channel.type}`}, ${channel.id})`;
}

function selectTargets(channels, category, mode, prefix) {
  return channels
    .filter((channel) => channel.type !== 4)
    .filter((channel) => {
      const inCategory = category && channel.parent_id === category.id;
      const hasPrefix = prefix && channel.name.startsWith(prefix);
      if (mode === 'category') return inCategory;
      if (mode === 'prefix') return hasPrefix;
      return inCategory || hasPrefix;
    })
    .sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const fileEnv = args.dotenv ? await loadEnv(path.resolve(args.dotenv)) : {};
  const token = required(process.env.DISCORD_BOT_TOKEN || fileEnv.DISCORD_BOT_TOKEN, 'DISCORD_BOT_TOKEN');
  const guildId = required(process.env.DISCORD_GUILD_ID || fileEnv.DISCORD_GUILD_ID, 'DISCORD_GUILD_ID');
  const categoryName = args.category || process.env.DISCORD_CATEGORY_NAME || fileEnv.DISCORD_CATEGORY_NAME || 'HERMES';

  const channels = await discordRequest(token, 'GET', `/guilds/${guildId}/channels`);
  const category = channels.find((channel) => channel.type === 4 && channel.name === categoryName);
  if (!category && args.mode !== 'prefix') {
    throw new Error(`Category '${categoryName}' was not found in guild ${guildId}`);
  }

  const targets = selectTargets(channels, category, args.mode, args.prefix);
  const categoryLine = category ? channelLabel(category) : `category '${categoryName}' not found`;
  console.log(`Guild: ${guildId}`);
  console.log(`Category: ${categoryLine}`);
  console.log(`Mode: ${args.mode}`);
  console.log(`Dry run: ${args.confirmDelete ? 'no' : 'yes'}`);
  console.log('');

  if (!targets.length) {
    console.log('No matching project channels found.');
    return;
  }

  console.log(`Matching channels (${targets.length}):`);
  for (const channel of targets) console.log(`- ${channelLabel(channel)}`);

  if (!args.confirmDelete) {
    console.log('');
    console.log('No channels deleted. Re-run with --confirm-delete to delete these channels.');
    return;
  }

  console.log('');
  for (const channel of targets) {
    await discordRequest(token, 'DELETE', `/channels/${channel.id}`);
    console.log(`Deleted ${channelLabel(channel)}`);
  }

  if (args.deleteCategory && category) {
    await discordRequest(token, 'DELETE', `/channels/${category.id}`);
    console.log(`Deleted ${channelLabel(category)}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
