import http from 'node:http';
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import os from 'node:os';

import { callOpenAICompatible, configuredCompatibleModels } from './openai-compatible.mjs';
import { readiness } from './readiness.mjs';
import { assertPurposeAllowed, bearerAuthorized, requiredGatewayKey } from './security.mjs';

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8787);
const TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 10 * 60 * 1000);
const MAX_BODY_BYTES = Math.max(1024, Number(process.env.PROVIDER_MAX_BODY_BYTES || 1024 * 1024));
const HOME = process.env.HOME || os.homedir();
const GATEWAY_KEY = requiredGatewayKey();

function configuredAzureDeployments() {
  const configured = process.env.AZURE_OPENAI_DEPLOYMENTS || process.env.DEFAULT_AZURE_OPENAI_DEPLOYMENT || '';
  return configured
    .split(',')
    .map((deployment) => deployment.trim())
    .filter(Boolean);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw Object.assign(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function requireAuth(req) {
  return bearerAuthorized(req.headers.authorization, GATEWAY_KEY);
}

async function binaryExists(name) {
  try {
    await execFileAsync('which', [name], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function cliStatus(name, authFile) {
  if (!(await binaryExists(name))) return { status: 'missing_binary' };
  if (authFile && !(await fileExists(authFile))) return { status: 'logged_out' };
  return { status: 'ok' };
}

async function health() {
  return {
    ok: true,
    openaiCompatible: { status: process.env.OPENAI_COMPATIBLE_BASE_URL && process.env.OPENAI_COMPATIBLE_API_KEY ? 'ok' : 'not configured' },
    openrouter: process.env.OPENROUTER_API_KEY ? { status: 'ok' } : { status: 'missing_key' },
    azureOpenAI:
      process.env.AZURE_OPENAI_API_KEY && process.env.AZURE_OPENAI_ENDPOINT
        ? { status: 'ok' }
        : { status: 'missing_config' },
    claudeCli: process.env.CLAUDE_CODE_OAUTH_TOKEN
      ? { status: 'ok', detail: 'CLAUDE_CODE_OAUTH_TOKEN set' }
      : await cliStatus('claude', path.join(HOME, '.claude', '.credentials.json')),
    codexCli: await cliStatus('codex', path.join(HOME, '.codex', 'auth.json')),
    geminiCli: await cliStatus('gemini', path.join(HOME, '.gemini', 'oauth_creds.json')),
  };
}

function messagesToPrompt(messages = []) {
  return messages
    .map((m) => {
      const role = m.role || 'user';
      const content = Array.isArray(m.content)
        ? m.content.map((p) => p.text || '').join('\n')
        : String(m.content ?? '');
      return `${role.toUpperCase()}:\n${content}`;
    })
    .join('\n\n');
}

async function runCommand(file, args, opts = {}) {
  try {
    const pending = execFileAsync(file, args, {
      cwd: opts.cwd || '/workspace/repos',
      timeout: TIMEOUT_MS,
      killSignal: 'SIGTERM',
      maxBuffer: 20 * 1024 * 1024,
      signal: opts.signal,
      env: { ...process.env, ...(opts.env || {}) },
    });
    if (opts.stdin != null) {
      // Large prompts must ride stdin: passing them in argv trips the kernel
      // E2BIG argv/env size limit (seen on ci-failure-explainer contexts).
      pending.child.stdin.on('error', () => {}); // EPIPE if the CLI exits early
      pending.child.stdin.end(opts.stdin);
    }
    const { stdout, stderr } = await pending;
    const out = stdout?.trim() || stderr?.trim() || '';
    return out;
  } catch (err) {
    if (err.killed) throw new Error(`${file} timed out after ${TIMEOUT_MS}ms`);
    // claude -p reports errors as JSON on stdout with empty stderr — fall back
    // so failures aren't reported as a bare exit code.
    const detail = String(err.stderr || '').trim().slice(0, 4000) || String(err.stdout || '').trim().slice(0, 4000);
    throw new Error(`${file} failed with code ${err.code ?? 'unknown'}: ${detail}`);
  }
}

function validMaxBudgetUsd(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 && num <= 5 ? num : null;
}

// Reasoning effort rides in as body.reasoning_effort (or body.effort) and maps
// per provider: Azure/OpenRouter native fields, claude-cli a thinking budget.
function validEffort(value) {
  return ['low', 'medium', 'high'].includes(value) ? value : null;
}
const CLAUDE_THINKING_BUDGETS = { low: '1024', medium: '8192', high: '24576' };

// claude-cli-chat/<alias> picks a specific Claude model under the Max plan
// (claude -p --model <alias>). Whitelisted — the alias lands in CLI argv.
const CLAUDE_CHAT_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'];
function parseClaudeChat(model) {
  if (model === 'claude-cli-chat') return { ok: true, alias: null };
  const m = /^claude-cli-chat\/([a-z0-9.-]+)$/.exec(model || '');
  if (m && CLAUDE_CHAT_ALIASES.includes(m[1])) return { ok: true, alias: m[1] };
  return { ok: false, alias: null };
}

// codex-cli/<alias> picks a specific model under the ChatGPT subscription
// (codex exec -m <alias>). Env-driven whitelist: which ids a ChatGPT account
// may use depends on the installed CLI version, so ops can adjust without a
// code change (probe trick: invalid ids 400 with "not supported", valid ones
// don't — costs no usage).
const CODEX_ALIASES = (process.env.CODEX_MODELS || 'gpt-5.6-sol,gpt-5.6-terra,gpt-5.6-luna')
  .split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9.-]+$/.test(s));
function parseCodex(model) {
  if (model === 'codex-cli') return { ok: true, alias: null };
  const m = /^codex-cli\/([a-z0-9.-]+)$/.exec(model || '');
  if (m && CODEX_ALIASES.includes(m[1])) return { ok: true, alias: m[1] };
  return { ok: false, alias: null };
}

// Cap concurrent Claude Code processes — interactive agents can fan out one
// spawn per tile; unbounded spawns would exhaust container memory.
const CLI_MAX_CONCURRENCY = Math.max(1, Number(process.env.CLAUDE_CLI_MAX_CONCURRENCY || 3));
const CLI_MAX_QUEUE = Math.max(0, Number(process.env.PROVIDER_CLI_MAX_QUEUE || 12));
let cliActive = 0;
const cliQueue = [];
async function withCliSlot(fn, signal) {
  if (signal?.aborted) throw Object.assign(new Error('request aborted'), { statusCode: 499 });
  if (cliActive >= CLI_MAX_CONCURRENCY) {
    if (cliQueue.length >= CLI_MAX_QUEUE) {
      throw Object.assign(new Error('provider CLI queue is full'), { statusCode: 503 });
    }
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      waiter.onAbort = () => {
        const index = cliQueue.indexOf(waiter);
        if (index >= 0) cliQueue.splice(index, 1);
        reject(Object.assign(new Error('request aborted while queued'), { statusCode: 499 }));
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      cliQueue.push(waiter);
    });
    if (signal?.aborted) throw Object.assign(new Error('request aborted'), { statusCode: 499 });
  }
  cliActive++;
  try {
    return await fn();
  } finally {
    cliActive--;
    const next = cliQueue.shift();
    if (next) {
      next.signal?.removeEventListener('abort', next.onAbort);
      next.resolve();
    }
  }
}

// The CLI path flattens messages to a prompt: OpenAI-style tool calls can't be
// forwarded, so hermes-side tools silently no-op. Make that observable.
function warnDroppedTools(model, body) {
  if (Array.isArray(body.tools) && body.tools.length) {
    console.warn(`[gateway] ${model}: dropping ${body.tools.length} tool definition(s) — CLI transport is text-only`);
  }
}

async function callClaudeCli(prompt, options = {}) {
  // 'claude-cli' keeps tight batch caps (automation jobs); 'claude-cli-chat' is
  // the same subscription-billed CLI with roomier caps for interactive agents.
  // On subscription auth the budget is an estimate guard, not a real charge.
  const defaults = options.interactive
    ? {
        turns: process.env.CLAUDE_CLI_CHAT_MAX_TURNS || '15',
        budget: process.env.CLAUDE_CLI_CHAT_MAX_BUDGET_USD || '2',
      }
    : {
        turns: process.env.CLAUDE_CLI_MAX_TURNS || '3',
        budget: process.env.CLAUDE_CLI_MAX_BUDGET_USD || '0.50',
      };
  const maxBudgetUsd = validMaxBudgetUsd(options.max_budget_usd) ?? defaults.budget;
  const args = [
    '-p',
    '--output-format',
    'json',
    ...(options.model ? ['--model', options.model] : []),
    '--max-turns',
    defaults.turns,
    '--max-budget-usd',
    String(maxBudgetUsd),
    '--permission-mode',
    process.env.CLAUDE_CLI_PERMISSION_MODE || 'plan',
    '--no-session-persistence',
  ];
  const output = await runCommand('claude', args, {
    // With no positional prompt, `claude -p` reads the prompt from stdin.
    stdin: prompt,
    signal: options.signal,
    env: {
      // If a placeholder key is present, Claude Code may prefer API billing.
      ANTHROPIC_API_KEY: '',
      ...(options.effort ? { MAX_THINKING_TOKENS: CLAUDE_THINKING_BUDGETS[options.effort] } : {}),
    },
  });
  try {
    const parsed = JSON.parse(output);
    return parsed.result || parsed.content || parsed.message?.content || output;
  } catch {
    return output;
  }
}

async function callCodexCli(prompt, options = {}) {
  const effort = options.effort;
  const args = [
    'exec',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    ...(options.model ? ['-m', options.model] : []),
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    '-',
  ];
  return runCommand('codex', args, { stdin: prompt, signal: options.signal });
}

async function callGeminiCli(prompt, options = {}) {
  return runCommand('gemini', ['-p', ''], { stdin: prompt, signal: options.signal });
}

async function callOpenRouter(model, messages, opts = {}) {
  if (!process.env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is not set');
  const actualModel = model.replace(/^openrouter\//, '') || process.env.DEFAULT_OPENROUTER_MODEL;
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'content-type': 'application/json',
      'http-referer': 'https://github.com/Cvv9/steward',
      'x-title': 'Steward Provider Gateway',
    },
    body: JSON.stringify({ ...opts.body, model: actualModel, messages, ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}) }),
    signal: opts.signal,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`OpenRouter HTTP ${response.status}`);
  }
  return { ...body, model };
}

async function callAzureOpenAI(model, messages, opts = {}) {
  if (!process.env.AZURE_OPENAI_API_KEY) throw new Error('AZURE_OPENAI_API_KEY is not set');
  if (!process.env.AZURE_OPENAI_ENDPOINT) throw new Error('AZURE_OPENAI_ENDPOINT is not set');

  const deployment = model.replace(/^azure-openai\//, '') || process.env.DEFAULT_AZURE_OPENAI_DEPLOYMENT;
  if (!deployment) throw new Error('DEFAULT_AZURE_OPENAI_DEPLOYMENT is not set');

  const endpoint = process.env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, '');
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION || '2025-04-01-preview';
  const response = await fetch(
    `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`,
    {
      method: 'POST',
      headers: {
        'api-key': process.env.AZURE_OPENAI_API_KEY,
        'content-type': 'application/json',
      },
      signal: opts.signal,
      body: JSON.stringify({
        max_completion_tokens: 4096,
        ...opts.body,
        model: deployment,
        messages,
        ...(opts.effort ? { reasoning_effort: opts.effort } : {}),
      }),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Azure OpenAI HTTP ${response.status}`);
  }
  return { ...body, model };
}

async function complete(body, purpose = 'interactive', signal) {
  const model = body.model || process.env.STEWARD_MODEL || 'openrouter/' + (process.env.DEFAULT_OPENROUTER_MODEL || 'anthropic/claude-sonnet-4');
  assertPurposeAllowed(purpose, model);
  if (model.startsWith('openai-compatible/')) {
    const response = await callOpenAICompatible({ ...body, model }, { signal });
    return { ...await response.json(), model };
  }
  const prompt = messagesToPrompt(body.messages);
  const effort = validEffort(body.reasoning_effort || body.effort);
  const claudeChat = parseClaudeChat(model);
  const codex = parseCodex(model);
  let content;

  if (model === 'claude-cli' || claudeChat.ok || codex.ok) warnDroppedTools(model, body);
  if (model === 'claude-cli') content = await withCliSlot(() => callClaudeCli(prompt, { max_budget_usd: body.max_budget_usd, effort, signal }), signal);
  else if (claudeChat.ok) content = await withCliSlot(() => callClaudeCli(prompt, { interactive: true, model: claudeChat.alias, max_budget_usd: body.max_budget_usd, effort, signal }), signal);
  else if (codex.ok) content = await withCliSlot(() => callCodexCli(prompt, { model: codex.alias, effort, signal }), signal);
  else if (model === 'gemini-cli') content = await withCliSlot(() => callGeminiCli(prompt, { signal }), signal);
  else if (model.startsWith('openrouter/')) return callOpenRouter(model, body.messages || [], { effort, body, signal });
  else if (model.startsWith('azure-openai/')) return callAzureOpenAI(model, body.messages || [], { effort, body, signal });
  else throw new Error(`Unsupported model: ${model}`);

  return {
    id: `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
  };
}

// ---- streaming (SSE passthrough) ----
function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
}

async function pipeUpstreamSse(upstream, res, label) {
  if (!upstream.ok) {
    throw new Error(`${label} HTTP ${upstream.status}`);
  }
  startSse(res);
  try {
    for await (const chunk of upstream.body) res.write(chunk);
  } catch (err) {
    res.write('data: {"error":"upstream stream interrupted"}\n\n');
  }
  res.end();
}

async function streamOpenRouter(model, messages, res, opts = {}) {
  if (!process.env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY is not set');
  const actualModel = model.replace(/^openrouter\//, '') || process.env.DEFAULT_OPENROUTER_MODEL;
  const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'content-type': 'application/json',
      'http-referer': 'https://github.com/Cvv9/steward',
      'x-title': 'Steward Provider Gateway',
    },
    body: JSON.stringify({ ...opts.body, model: actualModel, messages, stream: true, ...(opts.effort ? { reasoning: { effort: opts.effort } } : {}) }),
    signal: opts.signal,
  });
  await pipeUpstreamSse(upstream, res, 'OpenRouter');
}

async function streamAzureOpenAI(model, messages, res, opts = {}) {
  if (!process.env.AZURE_OPENAI_API_KEY) throw new Error('AZURE_OPENAI_API_KEY is not set');
  if (!process.env.AZURE_OPENAI_ENDPOINT) throw new Error('AZURE_OPENAI_ENDPOINT is not set');
  const deployment = model.replace(/^azure-openai\//, '') || process.env.DEFAULT_AZURE_OPENAI_DEPLOYMENT;
  if (!deployment) throw new Error('DEFAULT_AZURE_OPENAI_DEPLOYMENT is not set');
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, '');
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION || '2025-04-01-preview';
  const upstream = await fetch(
    `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(apiVersion)}`,
    {
      method: 'POST',
      headers: { 'api-key': process.env.AZURE_OPENAI_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ max_completion_tokens: 4096, ...opts.body, model: deployment, messages, stream: true, ...(opts.effort ? { reasoning_effort: opts.effort } : {}) }),
      signal: opts.signal,
    },
  );
  await pipeUpstreamSse(upstream, res, 'Azure OpenAI');
}

// CLI providers can't stream natively — compute once, emit as a single SSE chunk.
function emitSingleSse(res, content) {
  startSse(res);
  res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function completeStream(body, res, purpose = 'interactive', signal) {
  const model = body.model || process.env.STEWARD_MODEL || 'openrouter/' + (process.env.DEFAULT_OPENROUTER_MODEL || 'anthropic/claude-sonnet-4');
  assertPurposeAllowed(purpose, model);
  if (model.startsWith('openai-compatible/')) {
    const upstream = await callOpenAICompatible({ ...body, model, stream: true }, { signal });
    return pipeUpstreamSse(upstream, res, 'OpenAI-compatible');
  }
  const messages = body.messages || [];
  const effort = validEffort(body.reasoning_effort || body.effort);
  if (model.startsWith('openrouter/')) return streamOpenRouter(model, messages, res, { effort, body, signal });
  if (model.startsWith('azure-openai/')) return streamAzureOpenAI(model, messages, res, { effort, body, signal });
  const prompt = messagesToPrompt(messages);
  const claudeChat = parseClaudeChat(model);
  const codex = parseCodex(model);
  let content;
  if (model === 'claude-cli' || claudeChat.ok || codex.ok) warnDroppedTools(model, body);
  if (model === 'claude-cli') content = await withCliSlot(() => callClaudeCli(prompt, { max_budget_usd: body.max_budget_usd, effort, signal }), signal);
  else if (claudeChat.ok) content = await withCliSlot(() => callClaudeCli(prompt, { interactive: true, model: claudeChat.alias, max_budget_usd: body.max_budget_usd, effort, signal }), signal);
  else if (codex.ok) content = await withCliSlot(() => callCodexCli(prompt, { model: codex.alias, effort, signal }), signal);
  else if (model === 'gemini-cli') content = await withCliSlot(() => callGeminiCli(prompt, { signal }), signal);
  else throw new Error(`Unsupported model: ${model}`);
  return emitSingleSse(res, content);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/health' && req.method === 'GET') {
      return json(res, 200, await health());
    }

    if (url.pathname === '/ready' && req.method === 'GET') {
      const now = Date.now();
      if (!server.readinessCache || server.readinessCache.expiresAt <= now) {
        server.readinessCache = {
          result: await readiness(),
          expiresAt: now + Math.max(1000, Number(process.env.READINESS_CACHE_MS || 5000)),
        };
      }
      const result = server.readinessCache.result;
      return json(res, result.ready ? 200 : 503, result);
    }

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      if (!requireAuth(req)) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, {
        object: 'list',
        data: [
          { id: 'claude-cli', object: 'model' },
          { id: 'claude-cli-chat', object: 'model' },
          ...CLAUDE_CHAT_ALIASES.map((a) => ({ id: `claude-cli-chat/${a}`, object: 'model' })),
          { id: 'codex-cli', object: 'model' },
          ...CODEX_ALIASES.map((a) => ({ id: `codex-cli/${a}`, object: 'model' })),
          { id: 'gemini-cli', object: 'model' },
          { id: `openrouter/${process.env.DEFAULT_OPENROUTER_MODEL || 'anthropic/claude-sonnet-4'}`, object: 'model' },
          ...configuredCompatibleModels().map((model) => ({ id: `openai-compatible/${model}`, object: 'model' })),
          ...configuredAzureDeployments().map((deployment) => ({ id: `azure-openai/${deployment}`, object: 'model' })),
        ],
      });
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      if (!requireAuth(req)) return json(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const purpose = String(req.headers['x-provider-purpose'] || 'interactive').toLowerCase();
      const controller = new AbortController();
      const abort = () => controller.abort();
      req.once('aborted', abort);
      res.once('close', () => {
        if (!res.writableEnded) abort();
      });
      if (body.stream) return await completeStream(body, res, purpose, controller.signal);
      return json(res, 200, await complete(body, purpose, controller.signal));
    }

    return json(res, 404, { error: 'not found' });
  } catch (err) {
    return json(res, err.statusCode || 500, { error: err.message || String(err) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`provider-gateway listening on :${PORT}`);
});
