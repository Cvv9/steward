import crypto from "node:crypto";

const ARM = "https://management.azure.com";
const APP_API_VERSION = "2025-01-01";
const REGISTRY_API_VERSION = "2023-07-01";
const MAX_PAGES = 30;
const MAX_REPOSITORIES = 100;
const MAX_MANIFESTS_PER_REPOSITORY = 500;
const MAX_TARGETS = 500;
const BUILDKIT_CACHE_CONFIG_MEDIA_TYPE = "application/vnd.buildkit.cacheconfig.v0";
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

function safeRegistryId(value) {
  return typeof value === "string"
    && /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9_.()-]{1,90}\/providers\/Microsoft\.ContainerRegistry\/registries\/[a-z0-9][a-z0-9-]{2,49}$/i.test(value);
}

function imageReference(value) {
  if (typeof value !== "string" || value.length > 1_024) return null;
  const match = /^([a-z0-9][a-z0-9-]{2,49}\.azurecr\.io)\/(.+?)(?:@((?:sha256:)[a-f0-9]{64})|:([^:@]+))$/i.exec(value);
  if (match === null) return null;
  return {
    host: match[1].toLowerCase(),
    repository: match[2],
    reference: match[3] || match[4],
    digest: Boolean(match[3]),
  };
}

function containers(resource) {
  return Array.isArray(resource?.properties?.template?.containers)
    ? resource.properties.template.containers
    : [];
}

function imageReferences(resource) {
  return containers(resource).flatMap((container) =>
    typeof container?.image === "string" ? [container.image] : []
  );
}

function metadataTimestamp(manifest) {
  for (const value of [manifest.lastUpdateTime, manifest.createdTime]) {
    const timestamp = Date.parse(value ?? "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return null;
}

function imageSize(manifest) {
  const value = Number(manifest.imageSize);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function encodedRepository(repository) {
  return repository.split("/").map(encodeURIComponent).join("/");
}

function nextLink(response, requestUrl) {
  const header = response.headers.get("link");
  if (header === null) return undefined;
  const match = /<([^>]+)>;\s*rel="?next"?/i.exec(header);
  if (match === null) return undefined;
  const current = new URL(requestUrl);
  const next = new URL(match[1], current);
  if (next.protocol !== "https:" || next.origin !== current.origin) {
    throw new Error("REGISTRY_NEXT_LINK_INVALID");
  }
  return next.toString();
}

async function listRegistryPages(url, field, token, fetchImpl) {
  const values = [];
  let next = url;
  for (let page = 0; next !== undefined; page += 1) {
    if (page >= MAX_PAGES) throw new Error("REGISTRY_PAGE_LIMIT");
    const requestUrl = next;
    const response = await fetchImpl(requestUrl, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`REGISTRY_HTTP_${response.status}`);
    const body = await response.json();
    values.push(...(Array.isArray(body[field]) ? body[field] : []));
    next = nextLink(response, requestUrl);
  }
  return values;
}

async function armList(path, token, fetchImpl) {
  const values = [];
  let next = `${ARM}${path}`;
  for (let page = 0; next !== undefined; page += 1) {
    if (page >= MAX_PAGES) throw new Error("ARM_PAGE_LIMIT");
    const response = await fetchImpl(next, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(`ARM_HTTP_${response.status}`);
    const body = await response.json();
    values.push(...(Array.isArray(body.value) ? body.value : []));
    next = typeof body.nextLink === "string" ? body.nextLink : undefined;
  }
  return values;
}

async function armGet(path, token, fetchImpl) {
  const response = await fetchImpl(`${ARM}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`ARM_HTTP_${response.status}`);
  return response.json();
}

async function registryRefreshToken(host, aadToken, tenantId, fetchImpl) {
  const body = new URLSearchParams({
    grant_type: "access_token",
    service: host,
    access_token: aadToken,
  });
  if (/^[0-9a-f-]{36}$/i.test(tenantId || "")) body.set("tenant", tenantId);
  const response = await fetchImpl(`https://${host}/oauth2/exchange`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new Error(`REGISTRY_AUTH_HTTP_${response.status}`);
  const payload = await response.json();
  if (typeof payload.refresh_token !== "string") throw new Error("REGISTRY_REFRESH_TOKEN_INVALID");
  return payload.refresh_token;
}

async function registryToken(host, refreshToken, scope, fetchImpl) {
  const response = await fetchImpl(`https://${host}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      service: host,
      scope,
      refresh_token: refreshToken,
    }),
  });
  if (!response.ok) throw new Error(`REGISTRY_AUTH_HTTP_${response.status}`);
  const payload = await response.json();
  if (typeof payload.access_token !== "string") throw new Error("REGISTRY_ACCESS_TOKEN_INVALID");
  return payload.access_token;
}

async function childDigests(host, repository, digest, token, fetchImpl) {
  const response = await fetchImpl(
    `https://${host}/v2/${encodedRepository(repository)}/manifests/${encodeURIComponent(digest)}`,
    { headers: { accept: MANIFEST_ACCEPT, authorization: `Bearer ${token}` } },
  );
  if (!response.ok) throw new Error(`REGISTRY_MANIFEST_HTTP_${response.status}`);
  const payload = await response.json();
  return Array.isArray(payload.manifests)
    ? payload.manifests.flatMap((item) => /^sha256:[a-f0-9]{64}$/.test(item?.digest || "") ? [item.digest] : [])
    : [];
}

function canonicalTargets(targets) {
  return targets
    .map(({ repository, digest }) => ({ repository, digest }))
    .sort((a, b) => `${a.repository}@${a.digest}`.localeCompare(`${b.repository}@${b.digest}`));
}

export function cleanupPlanDigest(registryId, staleBefore, buildCacheStaleBefore, targets) {
  return crypto.createHash("sha256")
    .update(JSON.stringify({
      registryId: registryId.toLowerCase(),
      staleBefore,
      buildCacheStaleBefore,
      targets: canonicalTargets(targets),
    }))
    .digest("hex");
}

export function createManagedIdentityTokenProvider({ fetchImpl = globalThis.fetch } = {}) {
  return {
    async get(resource) {
      const url = new URL("http://169.254.169.254/metadata/identity/oauth2/token");
      url.searchParams.set("api-version", "2018-02-01");
      url.searchParams.set("resource", resource);
      const response = await fetchImpl(url, { headers: { metadata: "true" } });
      if (!response.ok) throw new Error(`MANAGED_IDENTITY_HTTP_${response.status}`);
      const payload = await response.json();
      if (typeof payload.access_token !== "string") throw new Error("MANAGED_IDENTITY_TOKEN_INVALID");
      return payload.access_token;
    },
  };
}

export class AzureRegistryCleaner {
  constructor({ subscriptionId, tenantId, tokenProvider, fetchImpl = globalThis.fetch }) {
    if (!/^[0-9a-f-]{36}$/i.test(subscriptionId || "")) throw new Error("AZURE_SUBSCRIPTION_ID_INVALID");
    this.subscriptionId = subscriptionId;
    this.tenantId = tenantId || "";
    this.tokenProvider = tokenProvider;
    this.fetchImpl = fetchImpl;
    this.provider = "azure";
  }

  supportsRegistry(registryId) {
    return safeRegistryId(registryId);
  }

  async deployedReferences(host, armToken) {
    const base = `/subscriptions/${this.subscriptionId}/providers/Microsoft.App`;
    const [apps, jobs] = await Promise.all([
      armList(`${base}/containerApps?api-version=${APP_API_VERSION}`, armToken, this.fetchImpl),
      armList(`${base}/jobs?api-version=${APP_API_VERSION}`, armToken, this.fetchImpl),
    ]);
    const revisions = [];
    for (const app of apps) {
      if (typeof app?.id !== "string") continue;
      revisions.push(...await armList(`${app.id}/revisions?api-version=${APP_API_VERSION}`, armToken, this.fetchImpl));
    }
    const deployableRevisions = revisions.filter((revision) => revision?.properties?.active !== false);
    return new Set(
      [...apps, ...jobs, ...deployableRevisions]
        .flatMap(imageReferences)
        .flatMap((reference) => {
          const parsed = imageReference(reference);
          return parsed?.host === host ? [reference] : [];
        }),
    );
  }

  async plan({ registryId, staleBefore, buildCacheStaleBefore = staleBefore }) {
    if (!safeRegistryId(registryId)) throw new Error("REGISTRY_ID_INVALID");
    if (!Number.isFinite(Date.parse(staleBefore))) throw new Error("STALE_BEFORE_INVALID");
    if (!Number.isFinite(Date.parse(buildCacheStaleBefore))) throw new Error("BUILD_CACHE_STALE_BEFORE_INVALID");
    const staleBeforeTimestamp = Date.parse(staleBefore);
    const buildCacheStaleBeforeTimestamp = Date.parse(buildCacheStaleBefore);
    const armToken = await this.tokenProvider.get("https://management.azure.com/");
    const registry = await armGet(`${registryId}?api-version=${REGISTRY_API_VERSION}`, armToken, this.fetchImpl);
    if (String(registry.id || "").toLowerCase() !== registryId.toLowerCase()) throw new Error("REGISTRY_ID_MISMATCH");
    const host = String(registry.properties?.loginServer || "").toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{2,49}\.azurecr\.io$/.test(host)) throw new Error("REGISTRY_HOST_INVALID");
    const deployed = await this.deployedReferences(host, armToken);
    const acrToken = await this.tokenProvider.get("https://containerregistry.azure.net/");
    const refreshToken = await registryRefreshToken(host, acrToken, this.tenantId, this.fetchImpl);
    const catalogToken = await registryToken(host, refreshToken, "registry:catalog:*", this.fetchImpl);
    const repositoryValues = await listRegistryPages(
      `https://${host}/acr/v1/_catalog?api-version=2021-07-01&n=100`,
      "repositories",
      catalogToken,
      this.fetchImpl,
    );
    if (repositoryValues.length > MAX_REPOSITORIES) throw new Error("REGISTRY_REPOSITORY_LIMIT");
    const targets = [];
    let protectedCount = 0;
    let manifestCount = 0;
    for (const value of repositoryValues) {
      const repository = typeof value === "string" ? value : value?.name;
      if (typeof repository !== "string" || repository.length > 256) continue;
      const token = await registryToken(host, refreshToken, `repository:${repository}:pull,metadata_read,delete`, this.fetchImpl);
      const manifests = await listRegistryPages(
        `https://${host}/acr/v1/${encodedRepository(repository)}/_manifests?api-version=2021-07-01&n=100`,
        "manifests",
        token,
        this.fetchImpl,
      );
      if (manifests.length > MAX_MANIFESTS_PER_REPOSITORY) throw new Error("REGISTRY_MANIFEST_LIMIT");
      manifestCount += manifests.length;
      const protectedDigests = new Set();
      const references = [...deployed].flatMap((reference) => {
        const parsed = imageReference(reference);
        return parsed?.repository === repository ? [parsed] : [];
      });
      for (const reference of references) {
        const matches = reference.digest
          ? manifests.filter((manifest) => manifest.digest === reference.reference)
          : manifests.filter((manifest) => Array.isArray(manifest.tags) && manifest.tags.includes(reference.reference));
        if (matches.length !== 1) throw new Error("DEPLOYED_REFERENCE_UNRESOLVED");
        protectedDigests.add(matches[0].digest);
      }
      const queue = [...protectedDigests];
      while (queue.length > 0) {
        const digest = queue.shift();
        for (const child of await childDigests(host, repository, digest, token, this.fetchImpl)) {
          if (!protectedDigests.has(child)) {
            protectedDigests.add(child);
            queue.push(child);
          }
        }
      }
      protectedCount += protectedDigests.size;
      for (const manifest of manifests) {
        const timestamp = metadataTimestamp(manifest);
        const tags = Array.isArray(manifest.tags)
          ? manifest.tags.filter((tag) => typeof tag === "string").slice(0, 20)
          : [];
        const isBuildKitCache = manifest.configMediaType === BUILDKIT_CACHE_CONFIG_MEDIA_TYPE;
        const isStale = isBuildKitCache
          ? tags.length === 0 && timestamp < buildCacheStaleBeforeTimestamp
          : timestamp < staleBeforeTimestamp;
        if (
          !/^sha256:[a-f0-9]{64}$/.test(manifest.digest || "")
          || timestamp === null
          || !isStale
          || protectedDigests.has(manifest.digest)
          || manifest.changeableAttributes?.deleteEnabled === false
        ) continue;
        targets.push({
          repository,
          digest: manifest.digest,
          imageSizeBytes: imageSize(manifest),
          lastUpdatedAt: new Date(timestamp).toISOString(),
          tags,
          mediaType: typeof manifest.mediaType === "string" ? manifest.mediaType : "",
          retentionClass: isBuildKitCache ? "buildkit-cache" : "standard-image",
        });
      }
    }
    if (targets.length > MAX_TARGETS) throw new Error("REGISTRY_CLEANUP_TARGET_LIMIT");
    targets.sort((a, b) => `${a.repository}@${a.digest}`.localeCompare(`${b.repository}@${b.digest}`));
    const totalBytes = targets.reduce((total, target) => total + target.imageSizeBytes, 0);
    return {
      provider: "azure",
      registryId,
      registryName: String(registry.name || host.replace(/\.azurecr\.io$/i, "")),
      host,
      staleBefore,
      buildCacheStaleBefore,
      planDigest: cleanupPlanDigest(registryId, staleBefore, buildCacheStaleBefore, targets),
      targetCount: targets.length,
      targetBytes: totalBytes,
      protectedCount,
      manifestCount,
      targets,
    };
  }

  async apply(plan) {
    const acrToken = await this.tokenProvider.get("https://containerregistry.azure.net/");
    const refreshToken = await registryRefreshToken(plan.host, acrToken, this.tenantId, this.fetchImpl);
    let deletedCount = 0;
    let deletedBytes = 0;
    for (const target of plan.targets) {
      const token = await registryToken(plan.host, refreshToken, `repository:${target.repository}:delete`, this.fetchImpl);
      const response = await this.fetchImpl(
        `https://${plan.host}/v2/${encodedRepository(target.repository)}/manifests/${encodeURIComponent(target.digest)}`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
      );
      if (!response.ok && response.status !== 404) throw new Error(`REGISTRY_DELETE_HTTP_${response.status}`);
      deletedCount += 1;
      deletedBytes += target.imageSizeBytes;
    }
    return { deletedCount, deletedBytes };
  }
}
