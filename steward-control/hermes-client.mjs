function cookieFromResponse(response) {
  const raw = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  return raw
    .map((value) => String(value).split(";")[0])
    .filter(Boolean)
    .join("; ");
}

async function errorText(response) {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text);
    return parsed.error || parsed.message || text;
  } catch {
    return text;
  }
}

async function consumeSse(response, handlers = {}) {
  if (!response.body) throw new Error("Hermes stream returned no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalText = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (!frame.trim() || frame.trimStart().startsWith(":")) continue;
      let event = "message";
      const dataLines = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      }
      let data = {};
      const raw = dataLines.join("\n");
      try {
        data = raw ? JSON.parse(raw) : {};
      } catch {
        data = { raw };
      }
      if (event === "chunk" && typeof data.text === "string") {
        finalText = data.fullReplace ? data.text : finalText + data.text;
      }
      if (event === "error") throw new Error(data.message || "Hermes stream failed");
      await handlers.onEvent?.(event, data, finalText);
    }
  }
  return finalText;
}

async function consumeRunSse(response, handlers = {}) {
  if (!response.body) throw new Error("Hermes run stream returned no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalText = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (!frame.trim() || frame.trimStart().startsWith(":")) continue;
      const raw = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      if (!raw) continue;
      const data = JSON.parse(raw);
      const event = String(data.event || "message");
      if (event === "approval.request") await handlers.onApproval?.(data);
      if (event === "message.delta" && typeof data.delta === "string") finalText += data.delta;
      if (event === "run.completed" && typeof data.output === "string") finalText = data.output;
      if (event === "run.failed") throw new Error(data.error || "Hermes run failed");
      await handlers.onEvent?.(event.startsWith("tool.") ? "tool" : event, data, finalText);
    }
  }
  return finalText;
}

export class HermesClient {
  constructor({ baseUrl, password, apiBaseUrl = "", apiToken = "", timeoutMs = 660_000 }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.password = password;
    this.apiBaseUrl = String(apiBaseUrl).replace(/\/$/, "");
    this.apiToken = apiToken;
    this.timeoutMs = timeoutMs;
    this.cookie = "";
    this.activeRuns = new Map();
  }

  async login() {
    const response = await fetch(`${this.baseUrl}/api/auth`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: this.password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Hermes login failed: ${await errorText(response)}`);
    this.cookie = cookieFromResponse(response);
    if (!this.cookie) throw new Error("Hermes login returned no session cookie");
  }

  async request(path, options = {}, retry = true) {
    if (!this.cookie) await this.login();
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        cookie: this.cookie,
        ...(options.headers || {}),
      },
    });
    if (response.status === 401 && retry) {
      this.cookie = "";
      await this.login();
      return this.request(path, options, false);
    }
    return response;
  }

  async run({ sessionKey, message, signal, onEvent, approveTools = false }) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (this.apiBaseUrl && this.apiToken) {
      const headers = {
        authorization: `Bearer ${this.apiToken}`,
        "content-type": "application/json",
        "x-hermes-session-key": sessionKey,
      };
      const started = await fetch(`${this.apiBaseUrl}/v1/runs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: message, session_id: sessionKey }),
        signal: combined,
      });
      if (!started.ok) throw new Error(`Hermes run failed: ${await errorText(started)}`);
      const { run_id: runId } = await started.json();
      if (!runId) throw new Error("Hermes run returned no run ID");
      this.activeRuns.set(sessionKey, runId);
      try {
        const stream = await fetch(`${this.apiBaseUrl}/v1/runs/${encodeURIComponent(runId)}/events`, { headers, signal: combined });
        if (!stream.ok) throw new Error(`Hermes run stream failed: ${await errorText(stream)}`);
        return await consumeRunSse(stream, {
          onEvent,
          onApproval: async () => {
            if (!approveTools) throw new Error("Hermes requested tool authority that Steward did not grant for this run");
            // The user has already authorized this bounded Steward execution.
            // Resolve one operation at a time; Hermes hard-deny rules still
            // apply, and Steward separately gates any push or pull request.
            const approved = await fetch(`${this.apiBaseUrl}/v1/runs/${encodeURIComponent(runId)}/approval`, {
              method: "POST",
              headers,
              body: JSON.stringify({ choice: "once" }),
              signal: combined,
            });
            if (!approved.ok) throw new Error(`Hermes tool approval failed: ${await errorText(approved)}`);
          },
        });
      } finally {
        this.activeRuns.delete(sessionKey);
      }
    }
    const response = await this.request("/api/send-stream", {
      method: "POST",
      body: JSON.stringify({ sessionKey, message }),
      signal: combined,
    });
    if (!response.ok) throw new Error(`Hermes run failed: ${await errorText(response)}`);
    return consumeSse(response, { onEvent });
  }

  async steer(sessionKey, message) {
    const response = await this.request("/api/agent-steer", {
      method: "POST",
      body: JSON.stringify({ sessionKey, message }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Hermes steer failed: ${await errorText(response)}`);
    return response.json().catch(() => ({ ok: true }));
  }

  async cancel(sessionKey) {
    const runId = this.activeRuns.get(sessionKey);
    if (runId && this.apiBaseUrl && this.apiToken) {
      const response = await fetch(`${this.apiBaseUrl}/v1/runs/${encodeURIComponent(runId)}/stop`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.apiToken}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok && response.status !== 404) throw new Error(`Hermes cancel failed: ${await errorText(response)}`);
    }
    const response = await this.request("/api/agent-kill", {
      method: "POST",
      body: JSON.stringify({ sessionKey }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Hermes cancel failed: ${await errorText(response)}`);
    }
    return response.json().catch(() => ({ ok: true }));
  }
}
