import assert from "node:assert/strict";
import test from "node:test";

import { handleMcp } from "./mcp.mjs";

test("project listing never exposes stored operational error details", async () => {
  const service = {
    catalog: [{ repo: "Acme/example", projectId: "example", projectName: "Example", label: "app" }],
    store: {
      repository: () => ({
        status: "current",
        error: "credential-bearing git command that must remain operator-only",
      }),
    },
  };
  const credential = { scopes: ["read"], repositories: ["*"] };

  const response = await handleMcp(service, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "knowledge_list_projects", arguments: {} },
  }, credential);
  const text = response.result.content[0].text;

  assert.doesNotMatch(text, /credential-bearing git command/);
  assert.match(text, /repository refresh failed; see operator logs/);
});
