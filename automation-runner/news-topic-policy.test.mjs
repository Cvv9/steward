import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function envTopics(source) {
  const match = source.match(/^AUTOMATION_NEWS_TOPICS=(.+)$/m);
  assert.ok(match, "AUTOMATION_NEWS_TOPICS must be present");
  return match[1];
}

test("news topics are generic and operator configurable", () => {
  const topics = envTopics(readFileSync(path.join(root, ".env.example"), "utf8"));
  assert.equal(topics, "open source software, developer tools, AI engineering");
});

test("compose and documentation carry the canonical topic seed", () => {
  const envExample = readFileSync(path.join(root, ".env.example"), "utf8");
  const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  const documentation = readFileSync(path.join(root, "docs", "AUTOMATION.md"), "utf8");
  const topics = envTopics(envExample);

  assert.ok(compose.includes(`AUTOMATION_NEWS_TOPICS:-${topics}}`));
  assert.ok(documentation.includes(`AUTOMATION_NEWS_TOPICS=${topics}`));
});

test("both untouched generic topic sets are eligible for migration", () => {
  const server = readFileSync(path.join(root, "automation-runner", "server.mjs"), "utf8");

  assert.match(server, /\['AI agents', 'Claude Code'\]/);
  assert.match(server, /'AI coding tools'/);
  assert.match(server, /LEGACY_NEWS_TOPIC_SETS\.find/);
});
