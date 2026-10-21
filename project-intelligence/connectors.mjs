import { readFile } from "node:fs/promises";

function required(value, name) { if (!value) throw new Error(`${name} is not configured`); return value; }

async function requestJson(url, { headers = {}, timeoutMs = 30_000, optional404 = false } = {}) {
  const response = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (optional404 && response.status === 404) return null;
  if (!response.ok) throw new Error(`${new URL(url).host} returned HTTP ${response.status}`);
  return response.json();
}

async function bookStackCollection(url, headers, request = requestJson) {
  const rows = [];
  const ids = new Set();
  let expectedTotal;
  for (let offset = 0; offset < 100_000;) {
    const separator = url.includes("?") ? "&" : "?";
    const payload = await request(`${url}${separator}count=500&offset=${offset}`, { headers });
    if (!Array.isArray(payload?.data) || !Number.isSafeInteger(payload.total) || payload.total < 0) throw new Error('BookStack collection response has invalid data or total');
    if (expectedTotal !== undefined && payload.total !== expectedTotal) throw new Error('BookStack collection total changed during pagination');
    expectedTotal = payload.total;
    const page = payload.data;
    for (const row of page) {
      const id = Number(row?.id);
      if (!Number.isSafeInteger(id) || id < 1 || ids.has(id)) throw new Error('BookStack collection contains invalid or repeated IDs');
      ids.add(id);
    }
    rows.push(...page);
    if (rows.length > expectedTotal) throw new Error('BookStack collection exceeds its declared total');
    if (rows.length === expectedTotal) return rows;
    if (!page.length) throw new Error('BookStack collection ended before its declared total');
    offset = rows.length;
  }
  throw new Error(`BookStack collection exceeded the pagination safety limit: ${url}`);
}

async function githubCollection(url, headers) {
  const rows = [];
  for (let page = 1; page <= 100; page += 1) {
    const separator = url.includes("?") ? "&" : "?";
    const batch = await requestJson(`${url}${separator}per_page=100&page=${page}`, { headers });
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
  throw new Error(`GitHub collection exceeded the pagination safety limit: ${url}`);
}

export class BookStackConnector {
  constructor({ service, baseUrl, tokenId, tokenSecret, logger = console, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
    this.service = service;
    this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
    this.tokenId = tokenId;
    this.tokenSecret = tokenSecret;
    this.logger = logger;
    this.now = now;
    this.sleep = sleep;
    this.nextRequestAt = 0;
    this.requestTail = Promise.resolve();
  }

  request(url, { headers }) {
    const result = this.requestTail.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const wait = this.nextRequestAt - this.now();
        if (wait > 0) await this.sleep(wait);
        this.nextRequestAt = this.now() + 500;
        const response = await fetch(url, {headers: {accept: 'application/json', ...headers}, redirect: 'error', signal: AbortSignal.timeout(30_000)});
        if (response.status === 429 && attempt < 2) {
          const retryAfter = response.headers.get('retry-after');
          const seconds = retryAfter === null || !retryAfter.trim() ? NaN : Number(retryAfter);
          const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter || '') - this.now();
          const backoff = Number.isFinite(delay) ? Math.max(500, delay) : 60_000;
          await response.body?.cancel();
          if (backoff > 180_000) throw new Error('BookStack returned HTTP 429 with Retry-After beyond the bounded retry window');
          this.nextRequestAt = this.now() + backoff;
          continue;
        }
        if (!response.ok) { await response.body?.cancel(); throw new Error(`${new URL(url).host} returned HTTP ${response.status}`); }
        return response.json();
      }
    });
    this.requestTail = result.catch(() => {});
    return result;
  }

  async collect() {
    required(this.baseUrl, "BOOKSTACK_URL"); required(this.tokenId, "BOOKSTACK_TOKEN_ID"); required(this.tokenSecret, "BOOKSTACK_TOKEN_SECRET");
    const headers = { authorization: `Token ${this.tokenId}:${this.tokenSecret}` };
    const api = `${this.baseUrl}/api`;
    const shelves = await bookStackCollection(`${api}/shelves`, headers, this.request.bind(this));
    const books = await bookStackCollection(`${api}/books`, headers, this.request.bind(this));
    const pageRows = await bookStackCollection(`${api}/pages`, headers, this.request.bind(this));
    const pages = [];
    for (const row of pageRows) {
      const detail = await this.request(`${api}/pages/${row.id}`, { headers });
      pages.push(detail);
    }
    const booksById = new Map(books.map((book) => [Number(book.id), book]));
    const pageBook = (page) => booksById.get(Number(page.book_id)) || null;
    const pageUrl = (page) => {
      const book = pageBook(page);
      return `${this.baseUrl}/books/${book?.slug || page.book_id || ""}/page/${page.slug || page.id}`;
    };
    const pageAttributes = (page) => {
      const book = pageBook(page);
      return { bookId: page.book_id || null, bookName: book?.name || "", bookSlug: book?.slug || "", chapterId: page.chapter_id || null };
    };
    const capturedAt = new Date().toISOString();
    return this.service.ingestSource("bookstack", {
      kind: "documentation",
      environment: "production",
      sourceUrl: this.baseUrl,
      capturedAt,
      ttlSeconds: 6 * 3600,
      producer: "bookstack-api-connector",
      metadata: { shelves: shelves.length, books: books.length, pages: pages.length },
      facts: [
        ...shelves.map((shelf) => ({ id: `shelf-${shelf.id}`, type: "knowledge-shelf", name: shelf.name, attributes: { slug: shelf.slug || "", updatedAt: shelf.updated_at || "" }, sourceRef: `${this.baseUrl}/shelves/${shelf.slug || shelf.id}` })),
        ...books.map((book) => ({ id: `book-${book.id}`, type: "knowledge-book", name: book.name, attributes: { slug: book.slug || "", description: book.description || "", updatedAt: book.updated_at || "" }, sourceRef: `${this.baseUrl}/books/${book.slug || book.id}` })),
        ...pages.map((page) => ({ id: `page-${page.id}`, type: "knowledge-page", name: page.name, attributes: { ...pageAttributes(page), updatedAt: page.updated_at || "" }, relationships: page.book_id ? [{ type: "belongs-to", target: `book-${page.book_id}` }] : [], sourceRef: pageUrl(page) })),
      ],
      documents: pages.map((page) => ({ id: `page-${page.id}`, type: "bookstack-page", title: page.name, content: page.markdown || page.raw_html || page.html || "", url: pageUrl(page), updatedAt: page.updated_at || capturedAt, attributes: pageAttributes(page) })),
    }, "connector:bookstack");
  }
}

export class GithubOperationsConnector {
  constructor({ service, token, catalog, logger = console }) { this.service = service; this.token = token; this.catalog = catalog; this.logger = logger; }

  async collect() {
    required(this.token, "GITHUB_TOKEN");
    const headers = { authorization: `Bearer ${this.token}`, "x-github-api-version": "2022-11-28", "user-agent": "steward-project-intelligence" };
    const facts = [];
    const documents = [];
    const errors = [];
    for (const entry of this.catalog) {
      const base = `https://api.github.com/repos/${entry.repo}`;
      try {
        const [repository, issues, pulls, release] = await Promise.all([
          requestJson(base, { headers }),
          githubCollection(`${base}/issues?state=open&sort=updated`, headers),
          githubCollection(`${base}/pulls?state=open&sort=updated`, headers),
          requestJson(`${base}/releases/latest`, { headers, optional404: true }),
        ]);
        facts.push({ id: `repository-${entry.repo.replace("/", "-")}`, type: "github-repository", name: entry.repo, attributes: { defaultBranch: repository.default_branch, visibility: repository.visibility, archived: repository.archived, pushedAt: repository.pushed_at, updatedAt: repository.updated_at, openIssues: repository.open_issues_count, language: repository.language || "" }, sourceRef: repository.html_url });
        for (const issue of issues.filter((item) => !item.pull_request)) {
          facts.push({ id: `issue-${entry.repo.replace("/", "-")}-${issue.number}`, type: "github-issue", name: issue.title, attributes: { repository: entry.repo, number: issue.number, state: issue.state, labels: issue.labels.map((label) => label.name), updatedAt: issue.updated_at, author: issue.user?.login || "" }, relationships: [{ type: "belongs-to", target: entry.repo }], sourceRef: issue.html_url });
          documents.push({ id: `issue-${entry.repo.replace("/", "-")}-${issue.number}`, type: "github-issue", title: `${entry.repo}#${issue.number}: ${issue.title}`, content: issue.body || "", url: issue.html_url, updatedAt: issue.updated_at, attributes: { repository: entry.repo, number: issue.number, state: issue.state } });
        }
        for (const pull of pulls) {
          facts.push({ id: `pull-${entry.repo.replace("/", "-")}-${pull.number}`, type: "github-pull-request", name: pull.title, attributes: { repository: entry.repo, number: pull.number, state: pull.state, draft: pull.draft, base: pull.base?.ref || "", head: pull.head?.ref || "", updatedAt: pull.updated_at, author: pull.user?.login || "" }, relationships: [{ type: "belongs-to", target: entry.repo }], sourceRef: pull.html_url });
          documents.push({ id: `pull-${entry.repo.replace("/", "-")}-${pull.number}`, type: "github-pull-request", title: `${entry.repo}#${pull.number}: ${pull.title}`, content: pull.body || "", url: pull.html_url, updatedAt: pull.updated_at, attributes: { repository: entry.repo, number: pull.number, state: pull.state } });
        }
        if (release) facts.push({ id: `release-${entry.repo.replace("/", "-")}-${release.id}`, type: "github-release", name: release.name || release.tag_name, attributes: { repository: entry.repo, tag: release.tag_name, draft: release.draft, prerelease: release.prerelease, publishedAt: release.published_at || "" }, relationships: [{ type: "belongs-to", target: entry.repo }], sourceRef: release.html_url });
      } catch (error) { errors.push({ repository: entry.repo, error: String(error.message).slice(0, 300) }); }
    }
    return this.service.ingestSource("github-operations", {
      kind: "engineering-operations", environment: "all", sourceUrl: "https://github.com", capturedAt: new Date().toISOString(), ttlSeconds: 3600, producer: "github-rest-connector",
      complete: errors.length === 0,
      metadata: { repositories: this.catalog.length, successful: this.catalog.length - errors.length, errors }, facts, documents,
    }, "connector:github-operations");
  }
}

export class DeploymentCatalogConnector {
  constructor({ service, file }) { this.service = service; this.file = file; }
  async collect() {
    const catalog = JSON.parse(await readFile(this.file, "utf8"));
    const capturedAt = new Date().toISOString();
    return this.service.ingestSource("deployment-catalog", {
      kind: "deployment-manifest", environment: "production", producer: "source-controlled-deployment-catalog", sourceUrl: catalog.source || "", capturedAt, ttlSeconds: 86400,
      metadata: { scope: catalog.scope || "", vercelTeam: catalog.vercel_team || "", coolifyProject: catalog.coolify_project || "", coolifyServer: catalog.coolify_server || "", siteCount: (catalog.sites || []).length },
      facts: (catalog.sites || []).map((site) => ({ id: `deployment-${site.name}`, type: "declared-deployment", name: site.name, attributes: { repository: site.repository, branch: site.branch, runtime: site.runtime, domains: site.domains || [], vercelProject: site.vercel_project || "", plannedDomain: site.planned_domain || "", migrationWave: site.migration_wave, requiresSecrets: site.requires_secrets === true, coolifyServer: catalog.coolify_server || "" }, relationships: [{ type: "deploys-repository", target: site.repository }, ...(catalog.coolify_server ? [{ type: "planned-on", target: catalog.coolify_server }] : [])], sourceRef: catalog.source || "" })),
      documents: [],
    }, "connector:deployment-catalog");
  }
}

export class IncidentHubConnector {
  constructor({ service, baseUrl, token }) { this.service = service; this.baseUrl = String(baseUrl || "").replace(/\/$/, ""); this.token = token; }
  async collect() {
    required(this.baseUrl, "INCIDENT_HUB_API_URL"); required(this.token, "INCIDENT_HUB_API_TOKEN");
    const payload = await requestJson(`${this.baseUrl}/v1/overview`, { headers: { authorization: `Bearer ${this.token}` }, timeoutMs: 15_000 });
    const data = payload?.data || {};
    const capturedAt = new Date(Number.isFinite(data.generatedAt) ? data.generatedAt : Date.now()).toISOString();
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const facts = [];
    for (const row of projects) {
      const project = row.project || {};
      if (!project.projectId) continue;
      facts.push({ id: `incident-hub-project-${project.projectId}`, type: "incident-hub-project-health", name: project.displayName || project.slug || project.projectId, attributes: { projectId: project.projectId, slug: project.slug || "", state: row.state || "unknown", openIncidentCount: Number(row.openIncidentCount || 0), repository: project.github?.owner && project.github?.name ? `${project.github.owner}/${project.github.name}` : "" }, sourceRef: this.baseUrl });
      for (const endpoint of Array.isArray(row.endpoints) ? row.endpoints : []) facts.push({ id: `incident-hub-endpoint-${project.projectId}-${endpoint.service}`, type: "incident-hub-endpoint-health", name: endpoint.service, attributes: { projectId: project.projectId, state: endpoint.currentCheck?.state || "unknown", readiness: endpoint.currentCheck?.readiness || "unverified", lastCheckedAt: endpoint.currentCheck?.lastCheckedAt || null }, relationships: [{ type: "monitors-project", target: `incident-hub-project-${project.projectId}` }], sourceRef: this.baseUrl });
    }
    return this.service.ingestSource("incident-hub", { kind: "monitoring", environment: "production", producer: "incident-hub-control-connector", sourceUrl: this.baseUrl, capturedAt, ttlSeconds: 300, metadata: { counts: data.counts || {}, projectCount: projects.length }, facts, documents: [] }, "connector:incident-hub");
  }
}

export class ConnectorScheduler {
  constructor({ store, logger = console }) { this.store = store; this.logger = logger; this.jobs = []; }
  add(name, connector, intervalMs) { this.jobs.push({ name, connector, intervalMs: Math.max(Number(intervalMs) || 3600000, 60000), running: null, timer: null }); }
  async run(job) {
    if (job.running) return job.running;
    job.running = job.connector.collect().catch(async (error) => {
      const current = this.store.source(job.name) || { sourceId: job.name };
      this.store.state.sources[job.name] = { ...current, status: current.snapshotId ? "degraded" : "failed", error: String(error.message).slice(0, 1_000), lastAttemptAt: new Date().toISOString() };
      await this.store.save();
      this.logger.error?.("knowledge connector failed", { source: job.name, error: error.message });
      return null;
    }).finally(() => { job.running = null; });
    return job.running;
  }
  start({ runOnStartup = true } = {}) {
    for (const job of this.jobs) {
      if (runOnStartup) void this.run(job);
      job.timer = setInterval(() => void this.run(job), job.intervalMs); job.timer.unref?.();
    }
  }
  stop() { for (const job of this.jobs) if (job.timer) clearInterval(job.timer); }
}
