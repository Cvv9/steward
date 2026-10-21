import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const hermes = await readFile(new URL('./public/app/hermes.js', import.meta.url), 'utf8');
const chat = await readFile(new URL('./public/app/page-chat.jsx', import.meta.url), 'utf8');

test('chat history uses the dashboard session store for list, messages, and rename', () => {
  assert.match(hermes, /listSessions:.*\/dash\/api\/sessions/);
  assert.match(hermes, /sessionMessages:.*\/dash\/api\/sessions\/\$\{encodeURIComponent\(id\)\}\/messages/);
  assert.match(hermes, /renameSession:.*method: "PATCH"/);
  assert.match(chat, /listedSession \? HERMES\.sessionMessages\(sessionKey\) : HERMES\.sessionHistory\(sessionKey\)/);
  assert.match(chat, /await HERMES\.renameSession\(key, title\)/);
});

test('chat exposes explicit subscription and API-key routing choices', () => {
  assert.match(hermes, /gatewayModels: \(\) => req\("\/api\/ops\/models"\)/);
  assert.match(chat, /Claude subscription/);
  assert.match(chat, /Codex subscription/);
  assert.match(chat, /Azure OpenAI/);
  assert.match(chat, /OpenRouter/);
  assert.match(chat, /\.\.\.\(model \? \{ model \} : \{\}\)/);
});

test('chat seed catalog includes every subscription model family', async () => {
  const data = await readFile(new URL('./public/app/data.js', import.meta.url), 'utf8');
  for (const id of [
    'claude-cli-chat/fable', 'claude-cli-chat/opus', 'claude-cli-chat/sonnet', 'claude-cli-chat/haiku',
    'codex-cli/gpt-5.6-sol', 'codex-cli/gpt-5.6-terra', 'codex-cli/gpt-5.6-luna',
  ]) assert.match(data, new RegExp(id.replace(/[.-]/g, '\\$&')));
  assert.match(chat, /`\$\{match\[1\]\} \$\{match\[2\]\[0\]\.toUpperCase\(\)\}/);
});
