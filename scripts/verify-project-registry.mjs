#!/usr/bin/env node
// Validate the public example or PROJECT_REGISTRY_PATH; optionally pin PROJECT_REGISTRY_SHA256.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const registryPath = process.env.PROJECT_REGISTRY_PATH
  || path.join(root, "config", "project-registry.example.json");
function fail(code, message) {
  console.error(`project-registry validation: ${message}`);
  process.exit(code);
}

let registry;
try {
  registry = await readFile(registryPath);
} catch (err) {
  fail(2, `cannot read inputs: ${err.message}`);
}

let parsed;
try { parsed = JSON.parse(registry); }
catch { fail(1, "invalid JSON"); }
if (parsed?.schemaVersion !== 1 || !parsed.projects || Array.isArray(parsed.projects)
    || typeof parsed.projects !== "object" || !Object.keys(parsed.projects).length) fail(1, "invalid schema");
for (const project of Object.values(parsed.projects)) {
  if (!project || !Array.isArray(project.repos) || !project.repos.length
      || project.repos.some(repo => typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo))
      || typeof project.owner !== "string" || !project.owner
      || !(project.kanbanProjectId === null || typeof project.kanbanProjectId === "string")
      || !["T1", "T2", "T3"].includes(project.riskTierDefault)
      || typeof project.lifecycleDisabled !== "boolean") fail(1, "invalid project");
}
const actual = createHash("sha256").update(registry).digest("hex");
const expectedFromEnv = (process.env.PROJECT_REGISTRY_SHA256 || "").trim().toLowerCase();
if (expectedFromEnv && expectedFromEnv !== actual) {
  fail(1, `PROJECT_REGISTRY_SHA256 (${expectedFromEnv}) does not match the file (${actual})`);
}

console.log(`project-registry validation: ok ${actual}`);
