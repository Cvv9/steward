import assert from "node:assert/strict";
import test from "node:test";

import { handleMcp } from "./mcp.mjs";

function fakeService(count) {
  return {
    catalog: Array.from({ length: count }, (_, i) => ({
      repo: `Acme/repo-${i}`, projectId: `project-${i}`, projectName: `Project ${i}`, label: "app",
    })),
    store: { repository: () => ({ status: "current" }) },
  };
}

const credential = { scopes: ["read"], repositories: ["*"] };
const cursorFor = (offset) => Buffer.from(JSON.stringify({ o: offset })).toString("base64url");

async function list(service, args = {}, access = credential) {
  return handleMcp(service, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "knowledge_list_projects", arguments: args },
  }, access);
}

function page(response) {
  assert.notEqual(response.result.isError, true);
  return JSON.parse(response.result.content[0].text);
}

test("project listing defaults to 25 projects in catalog order", async () => {
  const service = fakeService(30);
  const result = page(await list(service));
  assert.equal(result.projects.length, 25);
  assert.equal(result.total, 30);
  assert.equal(result.next_cursor, cursorFor(25));
  assert.deepEqual(result.projects.map((entry) => entry.repo), service.catalog.slice(0, 25).map((entry) => entry.repo));
  assert.deepEqual(result.projects[0].freshness, { status: "current" });
});

test("walking cursors returns every repository exactly once", async () => {
  const service = fakeService(23);
  const all = [];
  const sizes = [];
  let cursor;
  do {
    const result = page(await list(service, { limit: 10, cursor }));
    assert.equal(result.total, 23);
    sizes.push(result.projects.length);
    all.push(...result.projects.map((entry) => entry.repo));
    cursor = result.next_cursor;
  } while (cursor !== null);
  assert.deepEqual(sizes, [10, 10, 3]);
  assert.deepEqual(all, service.catalog.map((entry) => entry.repo));
  assert.equal(new Set(all).size, 23);
  assert.equal(cursor, null);
});

test("pagination and total include only visible repositories", async () => {
  const service = fakeService(30);
  const repositories = ["Acme/repo-2", "Acme/repo-7", "Acme/repo-29"];
  const access = { scopes: ["read"], repositories };
  const first = page(await list(service, { limit: 2 }, access));
  const last = page(await list(service, { limit: 2, cursor: first.next_cursor }, access));
  assert.equal(first.total, 3);
  assert.equal(last.total, 3);
  assert.deepEqual([...first.projects, ...last.projects].map((entry) => entry.repo), repositories);
  assert.equal(last.next_cursor, null);
});

test("invalid cursors and limits return MCP tool errors", async () => {
  const service = fakeService(23);
  for (const cursor of ["!not-base64", "", "e30=", "a", Buffer.from("not json").toString("base64url"),
    cursorFor(-1), cursorFor(1.5), cursorFor(24), cursorFor("1"), cursorFor(null), null, 1]) {
    const response = await list(service, { cursor });
    assert.equal(response.result.isError, true);
    assert.deepEqual(JSON.parse(response.result.content[0].text), { error: "invalid cursor" });
  }
  for (const limit of [0, 101, -1, 1.5, "10", null]) {
    const response = await list(service, { limit });
    assert.equal(response.result.isError, true);
    assert.match(JSON.parse(response.result.content[0].text).error, /limit/);
  }
});

test("cursor at total and empty catalog return terminal pages", async () => {
  for (const count of [0, 23]) {
    assert.deepEqual(page(await list(fakeService(count), { cursor: cursorFor(count) })), {
      projects: [], total: count, next_cursor: null,
    });
  }
});

test("tools/list exposes pagination schema", async () => {
  const response = await handleMcp(fakeService(0), {
    jsonrpc: "2.0", id: 1, method: "tools/list",
  }, credential);
  const tool = response.result.tools.find((entry) => entry.name === "knowledge_list_projects");
  assert.deepEqual(tool.inputSchema, {
    type: "object",
    properties: { limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string" } },
    additionalProperties: false,
  });
  assert.match(tool.description, /limit\/cursor/);
  assert.match(tool.description, /next_cursor/);
});
