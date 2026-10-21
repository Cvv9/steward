// Minimal, standalone Buzz publisher for the Telegram bridge.
//
// Services in this repo do not import across service directories, so this is a
// deliberately small local copy of steward-control/buzz-client.mjs's shell-out
// pattern: the `buzz` CLI is invoked with `--format json`, the relay URL and the
// bridge's OWN private key are passed through the environment, and replies are
// threaded onto a task's Buzz root event.
//
// This key is allowlisted in the steward-control channel. The bridge posts
// `/steward ...` commands as signed events from it; the existing Buzz->Steward
// verification then takes over. The bridge never holds an approval API token.

import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Same event-id shape control.mjs's isEventId enforces.
export function isEventId(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
}

export function createBuzzPublisher({
  binary = "/usr/local/bin/buzz",
  relayUrl,
  privateKey,
  channelId,
  execFileImpl = execFileAsync,
  timeoutMs = 20_000,
  log = console.warn,
} = {}) {
  let available = existsSync(binary);
  let warned = false;
  function markUnavailable() {
    available = false;
    if (!warned && relayUrl && privateKey && channelId) {
      warned = true;
      log("Buzz integration configured but the buzz CLI is not available on this architecture; build with DOCKER_DEFAULT_PLATFORM=linux/amd64 to enable it");
    }
  }
  if (!available) markUnavailable();

  async function invoke(...args) {
    if (!available) throw Object.assign(new Error("Buzz CLI is unavailable"), { code: "BUZZ_CLI_UNAVAILABLE" });
    const { stdout } = await execFileImpl(binary, ["--format", "json", ...args], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        BUZZ_RELAY_URL: relayUrl,
        BUZZ_PRIVATE_KEY: privateKey,
      },
    }).catch((error) => {
      if (error.code === "ENOENT") markUnavailable();
      throw error;
    });
    return stdout && stdout.trim() ? JSON.parse(stdout) : null;
  }

  return {
    get available() { return available; },
    checkAccess() { return invoke("messages", "get", "--channel", channelId, "--limit", "1"); },
    sendReply(rootEventId, content) {
      if (!isEventId(rootEventId)) throw new Error("invalid Buzz thread root");
      return invoke(
        "messages",
        "send",
        "--channel",
        channelId,
        "--reply-to",
        rootEventId,
        "--content",
        String(content).slice(0, 12_000),
      );
    },
    sendMessage(content) {
      return invoke(
        "messages",
        "send",
        "--channel",
        channelId,
        "--content",
        String(content).slice(0, 12_000),
      );
    },
  };
}
