const SHA = /^[a-f0-9]{40}$/i;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class GithubStatusReporter {
  constructor({ enabled = false, token = "", fetchImpl = fetch, apiUrl = "https://api.github.com", targetUrl = "" } = {}) {
    this.enabled = enabled;
    this.token = String(token || "");
    this.fetch = fetchImpl;
    this.apiUrl = String(apiUrl).replace(/\/$/, "");
    this.targetUrl = String(targetUrl || "");
  }

  get configured() { return Boolean(this.enabled && this.token); }

  async publish({ repo, sha, state, context, description, targetUrl = this.targetUrl }) {
    if (!this.enabled) return { skipped: "commit statuses disabled (set PROJECT_INTELLIGENCE_COMMIT_STATUSES=true to enable)" };
    if (!this.configured) return { skipped: "GITHUB_TOKEN is not configured" };
    if (!REPO.test(repo) || !SHA.test(sha)) throw new Error("invalid repository or commit SHA for GitHub status");
    if (!["pending", "success", "failure", "error"].includes(state)) throw new Error("invalid GitHub commit status state");
    const response = await this.fetch(`${this.apiUrl}/repos/${repo}/statuses/${sha}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, accept: "application/vnd.github+json", "content-type": "application/json", "x-github-api-version": "2022-11-28" },
      body: JSON.stringify({ state, context: String(context).slice(0, 100), description: String(description).slice(0, 140), ...(targetUrl ? { target_url: targetUrl } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub status ${response.status}: ${(await response.text()).slice(0, 500)}`);
    return { published: true, repo, sha, state, context };
  }
}
