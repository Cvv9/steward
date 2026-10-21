import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = await readFile(new URL("./public/app/page-agents.jsx", import.meta.url), "utf8");
const hermes = await readFile(new URL("./public/app/hermes.js", import.meta.url), "utf8");
const ui = await readFile(new URL("./public/app/ui.jsx", import.meta.url), "utf8");
const operations = await readFile(new URL("./public/app/page-operations.jsx", import.meta.url), "utf8");
const styles = await readFile(new URL("./public/app/styles.css", import.meta.url), "utf8");

test("Mission Control loads real profile and runtime rosters", () => {
  for (const api of ["HERMES.listProfiles()", "HERMES.crewStatus()", "HERMES.swarmRoster()"])
    assert.match(page, new RegExp(api.replace(/[().]/g, "\\$&")));
  assert.doesNotMatch(page, /const \{ agents \} = window\.DATA/);
  assert.match(page, /mergeConductorAgents/);
  assert.match(page, /rawKey === "default" \|\| rawKey === "workspace"/);
  assert.match(page, /backendStatus !== "unknown"/);
  assert.match(page, /configured\/runtime agents/);
});

test("Mission Control exposes agent details and live mission activity", () => {
  assert.match(page, /AgentDetailModal/);
  assert.match(page, /Open \$\{agent\.name\} agent details/);
  assert.match(page, /MissionDetailModal/);
  assert.match(page, /View activity/);
  assert.match(page, /setInterval\(refreshDetail, 5000\)/);
  assert.match(hermes, /conductorMission:.*\/api\/conductor-spawn/);
});

test("Mission Control merges Conductor and native swarm missions", () => {
  assert.match(page, /HERMES\.conductorMissions\(\)/);
  assert.match(page, /HERMES\.swarmMissions\(\)/);
  assert.match(page, /conductorRaw\.concat\(swarmRaw\)/);
});

test("Mission Control and Operations share distinct agent identities", () => {
  for (const id of ["cto", "pm", "po", "aiengineer", "backend", "frontend", "qa", "reviewer", "gatekeeper", "devops"])
    assert.match(ui, new RegExp(`\\b${id}: \\{`));
  assert.match(page, /window\.agentVisual/);
  assert.match(operations, /const visual = agentVisual\(id\)/);
  assert.match(ui, /operations:agents:/);
});

test("Mission Control renders a spacious organizational hierarchy", () => {
  for (const label of ["Executive suite", "Product studio", "Engineering bay", "Quality & release"])
    assert.match(page, new RegExp(label.replace("&", "&")));
  assert.match(page, /Give the team a goal/);
  assert.match(page, /<details className="mission-roster">/);
  assert.match(styles, /\.org-office \{ min-height: 720px/);
  assert.match(styles, /\.office-zones \{ display: grid; grid-template-columns: repeat\(12/);
});
