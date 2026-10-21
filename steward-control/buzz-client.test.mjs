import assert from "node:assert/strict";
import test from "node:test";

import { BuzzClient } from "./buzz-client.mjs";

test("missing CLI disables Buzz and warns only once", async () => {
  const warnings = [];
  const client = new BuzzClient({
    binary: "/nonexistent/steward-test/buzz",
    relayUrl: "https://relay.test", privateKey: "secret", channelId: "channel",
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(client.configured, false);
  assert.equal(client.available, false);
  await assert.rejects(client.invoke("--help"), { code: "BUZZ_CLI_UNAVAILABLE" });
  await assert.rejects(client.sendMessage("hello"), { code: "BUZZ_CLI_UNAVAILABLE" });
  assert.deepEqual(warnings, ["Buzz integration configured but the buzz CLI is not available on this architecture; build with DOCKER_DEFAULT_PLATFORM=linux/amd64 to enable it"]);
});

test("sendMessage accepts the Buzz CLI event_id response field", async () => {
  const id = "a".repeat(64);
  const client = new BuzzClient({ binary: process.execPath,
    relayUrl: "https://example.test",
    privateKey: "test",
    channelId: "channel",
  });
  client.invoke = async () => ({ event_id: id, accepted: true });

  assert.deepEqual(await client.sendMessage("hello"), {
    event_id: id,
    accepted: true,
    id,
  });
});
