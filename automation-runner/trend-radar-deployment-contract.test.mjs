import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Trend Radar chat is opt-in with signed bot and dedicated webhook options", async () => {
  const [compose, runner] = await Promise.all([
    readFile(path.join(repositoryRoot, "docker-compose.yml"), "utf8"),
    readFile(path.join(repositoryRoot, "automation-runner", "server.mjs"), "utf8"),
  ]);

  assert.match(
    compose,
    /AUTOMATION_TREND_RADAR_BUZZ_WEBHOOK_URL:\s*\$\{AUTOMATION_TREND_RADAR_BUZZ_WEBHOOK_URL:-\}/,
  );
  assert.doesNotMatch(compose, /AUTOMATION_TREND_RADAR_BUZZ_WEBHOOK_URL[^\n]*AUTOMATION_BUZZ_WEBHOOK_URL/);
  assert.match(runner, /buildTrendRadarWebhookPayload/);
  assert.match(compose, /AUTOMATION_BUZZ_DELIVERY:\s*\$\{AUTOMATION_BUZZ_DELIVERY:-off\}/);
  assert.match(compose, /BUZZ_STEWARD_TECH_RADAR_CHANNEL_ID:\s*\$\{BUZZ_STEWARD_TECH_RADAR_CHANNEL_ID:-\}/);
  assert.match(runner, /process\.env\.AUTOMATION_BUZZ_DELIVERY \|\| 'off'/);
  const trendDelivery = runner.slice(runner.indexOf('async function postTrendRadarReport('), runner.indexOf('function saveOperationsNotificationState('));
  assert.match(trendDelivery, /postTriage\('tech-radar', formatTrendRadarMarkdown\(report\), `trend-radar:\$\{report.report_id\}`\)/);
  assert.match(trendDelivery, /if \(result.skipped\) return \{ skipped: 'tech-radar channel not configured' \}/);
  assert.doesNotMatch(trendDelivery, /postChatNotifications|'operations'|[^_]BUZZ_WEBHOOK_URL/);
  assert.match(runner, /body:\s*JSON\.stringify\(report\)/);
  assert.doesNotMatch(runner, /body:\s*JSON\.stringify\(\{ content \}\)/);
});
