/** Read-only checks of a task's linked GitHub issue; never execute issue content. */
export class GithubSourceVerifier {
  constructor({ token = "", fetchImpl = fetch, now = () => new Date().toISOString() } = {}) {
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.now = now;
  }

  async verify(task) {
    const urls = [...new Set([task.alert?.primaryUrl, ...(Array.isArray(task.alert?.sourceUrls) ? task.alert.sourceUrls : []), ...(Array.isArray(task.alert?.findings) ? task.alert.findings.map(f => f?.url || f?.sourceUrl) : [])].filter(x => typeof x === 'string' && x.length < 2000))];
    const records = []; const deadline = Date.now() + 10000;
    for (const url of urls.slice(0, 10)) { if (Date.now() >= deadline) break; records.push(await this.verifyOne({ ...task, alert: { ...task.alert, primaryUrl: url } }, deadline)); }
    const primary = records[0] || await this.verifyOne(task);
    return { ...primary, coverage: { verified: records.filter(r => r.state === 'verified').length, total: Math.max(urls.length, Number(task.alert?.findingCount) || 1) }, sources: records };
  }

  async verifyOne(task, deadline = Date.now() + 10000) {
    const unavailable = (reason) => ({ state: "unavailable", reason, checkedAt: this.now() });
    let url;
    try { url = new URL(task.alert?.primaryUrl); } catch { return unavailable("No source issue is linked."); }
    const match = /^\/([\w.-]+)\/([\w.-]+)\/(issues|actions\/runs)\/([1-9]\d*)\/?$/.exec(url.pathname);
    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || url.port || url.search || url.hash || !match) {
      return unavailable("The source is not a supported GitHub issue link.");
    }
    const repo = `${match[1]}/${match[2]}`;
    if (!task.repositories?.some((value) => value.toLowerCase() === repo.toLowerCase())) {
      return unavailable("The linked issue is outside the task's declared repositories.");
    }
    try {
      const response = await this.fetchImpl(`https://api.github.com/repos/${repo}/${match[3]}/${match[4]}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))),
        headers: { accept: "application/vnd.github+json", "user-agent": "steward-source-review", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
      });
      if (!response.ok) return unavailable(`GitHub could not confirm the source (HTTP ${response.status}).`);
      const issue = await response.json();
      const title = (value) => value.replace(/[\r\n*_`<>\[\]]/g, " ").trim().slice(0, 180);
      if (match[3] === "actions/runs") {
        if (issue.id !== Number(match[4]) || typeof issue.name !== "string" || !["queued", "in_progress", "completed", "waiting", "requested", "pending"].includes(issue.status)) return unavailable("GitHub returned an unexpected workflow run.");
        const result = { state: 'verified', kind: 'workflow_run', title: title(issue.name), status: issue.status, conclusion: issue.conclusion || null, url: url.href, checkedAt: this.now(), currentCheck: 'unavailable' };
        if (Number.isSafeInteger(issue.workflow_id) && issue.workflow_id > 0 && typeof issue.head_branch === 'string' && issue.head_branch.length < 256) {
          try {
            const current = await this.fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${issue.workflow_id}/runs?${new URLSearchParams({ branch: issue.head_branch, per_page: '5' })}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))), headers: { accept: 'application/vnd.github+json', 'user-agent': 'steward-source-review', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) } });
            if (current.ok) {
              const data = await current.json();
              const latest = Array.isArray(data.workflow_runs) ? data.workflow_runs.filter(r => r.workflow_id === issue.workflow_id && r.head_branch === issue.head_branch && Number.isSafeInteger(r.id)).sort((a, b) => Number(b.run_number || 0) - Number(a.run_number || 0))[0] : null;
              if (latest) { result.currentCheck = 'verified'; result.latestRun = { id: latest.id, status: latest.status, conclusion: latest.conclusion || null, headSha: latest.head_sha }; result.superseded = latest.id !== issue.id && Number(latest.run_number) > Number(issue.run_number); }
            }
          } catch { /* A verified historic run does not establish current CI. */ }
        }
        return result;
      }
      if (!["open", "closed"].includes(issue.state) || typeof issue.title !== "string" || issue.pull_request || issue.number !== Number(match[4])) {
        return unavailable("GitHub returned an unexpected source record.");
      }
      return { state: "verified", kind: "issue", issueState: issue.state, title: title(issue.title), url: url.href, checkedAt: this.now() };
    } catch { return unavailable("The source check failed or timed out; investigation is still unverified."); }
  }
}
