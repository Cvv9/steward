import { loadCatalogs } from "./catalog.mjs";

const apply = process.argv.includes("--apply");
const ownerIndex = process.argv.indexOf("--owner");
const ownerFilter = ownerIndex >= 0 ? String(process.argv[ownerIndex + 1] || "").toLowerCase() : "";
const token = process.env.GITHUB_TOKEN || "";
const secret = process.env.PROJECT_INTELLIGENCE_WEBHOOK_SECRET || "";
const webhookUrl = process.env.PROJECT_INTELLIGENCE_PUBLIC_WEBHOOK_URL || "";
if (!webhookUrl) throw new Error("PROJECT_INTELLIGENCE_PUBLIC_WEBHOOK_URL is required");
if (!token) throw new Error("GITHUB_TOKEN is required");
if (!secret) throw new Error("PROJECT_INTELLIGENCE_WEBHOOK_SECRET is required");

const request = async (route, options = {}) => {
  const response = await fetch(`https://api.github.com${route}`, {
    ...options,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub ${route} failed with ${response.status}`);
  return response.status === 204 ? null : response.json();
};

const catalog = await loadCatalogs([process.env.PROJECT_REGISTRY_PATH || "/workspace/projects/projects.json", process.env.PROJECT_INTELLIGENCE_CATALOG_PATH || "/app/catalog.seed.json"]);
const results = [];
for (const entry of catalog.filter((item) => !ownerFilter || item.repo.split("/")[0].toLowerCase() === ownerFilter)) {
  try {
    const hooks = await request(`/repos/${entry.repo}/hooks?per_page=100`);
    const existing = hooks.find((hook) => hook.config?.url === webhookUrl);
    if (!apply) {
      results.push({ repo: entry.repo, status: existing ? "configured" : "missing", hookId: existing?.id || null });
      continue;
    }
    const body = JSON.stringify({ name: "web", active: true, events: ["push"], config: { url: webhookUrl, content_type: "json", secret, insecure_ssl: "0" } });
    if (existing) {
      await request(`/repos/${entry.repo}/hooks/${existing.id}`, { method: "PATCH", body });
      results.push({ repo: entry.repo, status: "updated", hookId: existing.id });
    } else {
      const created = await request(`/repos/${entry.repo}/hooks`, { method: "POST", body });
      results.push({ repo: entry.repo, status: "created", hookId: created.id });
    }
  } catch (error) {
    results.push({ repo: entry.repo, status: "failed", error: error.message });
  }
}
console.log(JSON.stringify({ apply, webhookUrl, results }, null, 2));
if (apply && results.some((item) => item.status === "failed")) process.exitCode = 1;
