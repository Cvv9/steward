import crypto from "node:crypto";

const ARTIFACT_REGISTRY = "https://artifactregistry.googleapis.com/v1";
const CLOUD_RUN = "https://run.googleapis.com/v2";
const MAX_PAGES = 30;
const MAX_IMAGES = 2_000;
const MAX_TARGETS = 500;
const OPERATION_POLLS = 30;
const OPERATION_POLL_MS = 2_000;
const REGISTRY_ID = /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/locations\/([a-z0-9-]{2,40})\/repositories\/([a-z][a-z0-9._-]{0,62})$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

function registryParts(registryId) {
  const match = REGISTRY_ID.exec(registryId || "");
  return match === null
    ? null
    : { projectId: match[1], location: match[2], repository: match[3] };
}

function artifactReference(value) {
  if (typeof value !== "string" || value.length > 1_024) return null;
  const match = /^([a-z0-9-]+)-docker\.pkg\.dev\/([^/]+)\/([^/]+)\/(.+?)(?:@(sha256:[a-f0-9]{64})|:([^/:@]+))$/.exec(value);
  if (match === null) return null;
  return {
    location: match[1],
    projectId: match[2],
    repository: match[3],
    package: match[4],
    digest: match[5] || null,
    tag: match[6] || null,
  };
}

function resourceImages(resource) {
  const candidates = [
    resource?.template?.containers,
    resource?.template?.template?.containers,
    resource?.containers,
  ];
  return candidates.flatMap((containers) =>
    Array.isArray(containers)
      ? containers.flatMap((container) => typeof container?.image === "string" ? [container.image] : [])
      : []
  );
}

function revisionNeverReady(revision) {
  const ready = Array.isArray(revision?.conditions)
    ? revision.conditions.find((condition) => condition?.type === "Ready")
    : null;
  return ready !== null && (ready.state === "CONDITION_FAILED" || ready.status === "False");
}

function imageTimestamp(image) {
  for (const value of [image.updateTime, image.uploadTime, image.buildTime]) {
    const timestamp = Date.parse(value || "");
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return null;
}

function imageSize(image) {
  const value = Number(image.imageSizeBytes);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function imageIdentity(image, registryId, expected) {
  if (typeof image?.uri !== "string") return null;
  const parsed = artifactReference(image.uri);
  if (
    parsed === null
    || parsed.digest === null
    || parsed.projectId !== expected.projectId
    || parsed.location !== expected.location
    || parsed.repository !== expected.repository
  ) return null;
  return {
    ...parsed,
    versionName: `${registryId}/packages/${encodeURIComponent(parsed.package)}/versions/${encodeURIComponent(parsed.digest)}`,
  };
}

function tagNames(image, identity) {
  return (Array.isArray(image.tags) ? image.tags : []).flatMap((tag) => {
    if (typeof tag !== "string" || tag.length > 1_024) return [];
    const parsed = artifactReference(tag);
    if (parsed !== null) {
      return parsed.package === identity.package && parsed.tag !== null ? [parsed.tag] : [];
    }
    return /^[^/:@]{1,256}$/.test(tag) ? [tag] : [];
  });
}

function canonicalTargets(targets) {
  return targets
    .map(({ repository, digest }) => ({ repository, digest }))
    .sort((left, right) => `${left.repository}@${left.digest}`.localeCompare(`${right.repository}@${right.digest}`));
}

function parentFirstTargets(targets) {
  const byIdentity = new Map(targets.map((target) => [`${target.repository}@${target.digest}`, target]));
  const referencedChildren = new Set();
  for (const target of targets) {
    for (const digest of target.childDigests || []) {
      const identity = `${target.repository}@${digest}`;
      if (byIdentity.has(identity)) referencedChildren.add(identity);
    }
  }
  const ordered = [];
  const visited = new Set();
  const visit = (target) => {
    const identity = `${target.repository}@${target.digest}`;
    if (visited.has(identity)) return;
    visited.add(identity);
    ordered.push(target);
    for (const digest of target.childDigests || []) {
      const child = byIdentity.get(`${target.repository}@${digest}`);
      if (child) visit(child);
    }
  };
  for (const target of targets) {
    if (!referencedChildren.has(`${target.repository}@${target.digest}`)) visit(target);
  }
  for (const target of targets) visit(target);
  return ordered;
}

export function gcpCleanupPlanDigest(registryId, staleBefore, buildCacheStaleBefore, targets) {
  return crypto.createHash("sha256")
    .update(JSON.stringify({ registryId, staleBefore, buildCacheStaleBefore, targets: canonicalTargets(targets) }))
    .digest("hex");
}

async function listAll(url, field, token, fetchImpl) {
  const values = [];
  let pageToken;
  for (let page = 0; pageToken !== null; page += 1) {
    if (page >= MAX_PAGES) throw new Error("GCP_CLEANUP_PAGE_LIMIT");
    const target = new URL(url);
    target.searchParams.set("pageSize", "100");
    if (pageToken) target.searchParams.set("pageToken", pageToken);
    const response = await fetchImpl(target, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`GCP_CLEANUP_LIST_HTTP_${response.status}`);
    const payload = await response.json();
    values.push(...(Array.isArray(payload[field]) ? payload[field] : []));
    pageToken = typeof payload.nextPageToken === "string" && payload.nextPageToken
      ? payload.nextPageToken
      : null;
  }
  return values;
}

async function getJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`GCP_CLEANUP_GET_HTTP_${response.status}`);
  return response.json();
}

export class GcpRegistryCleaner {
  constructor({ tokenProvider, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
    this.tokenProvider = tokenProvider;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.provider = "gcp";
  }

  supportsRegistry(registryId) {
    return REGISTRY_ID.test(registryId || "");
  }

  async #deployedReferences(parts, token) {
    const parent = `projects/${parts.projectId}/locations/${parts.location}`;
    const [services, jobs, revisions] = await Promise.all([
      listAll(`${CLOUD_RUN}/${parent}/services`, "services", token, this.fetchImpl),
      listAll(`${CLOUD_RUN}/${parent}/jobs`, "jobs", token, this.fetchImpl),
      listAll(`${CLOUD_RUN}/${parent}/services/-/revisions`, "revisions", token, this.fetchImpl),
    ]);
    return new Set(
      [...services, ...jobs, ...revisions.filter((revision) => !revisionNeverReady(revision))]
        .flatMap(resourceImages)
        .filter((reference) => {
          const parsed = artifactReference(reference);
          return parsed !== null
            && parsed.projectId === parts.projectId
            && parsed.location === parts.location
            && parsed.repository === parts.repository;
        }),
    );
  }

  async plan({ registryId, staleBefore, buildCacheStaleBefore = staleBefore }) {
    const parts = registryParts(registryId);
    if (parts === null) throw new Error("GCP_REGISTRY_ID_INVALID");
    const staleBeforeTimestamp = Date.parse(staleBefore || "");
    if (!Number.isFinite(staleBeforeTimestamp)) throw new Error("STALE_BEFORE_INVALID");
    if (!Number.isFinite(Date.parse(buildCacheStaleBefore || ""))) throw new Error("BUILD_CACHE_STALE_BEFORE_INVALID");
    const token = await this.tokenProvider.get();
    const [repository, deployed, images] = await Promise.all([
      getJson(`${ARTIFACT_REGISTRY}/${registryId}`, token, this.fetchImpl),
      this.#deployedReferences(parts, token),
      listAll(`${ARTIFACT_REGISTRY}/${registryId}/dockerImages`, "dockerImages", token, this.fetchImpl),
    ]);
    if (repository.name !== registryId || repository.format !== "DOCKER") {
      throw new Error("GCP_REGISTRY_ID_MISMATCH");
    }
    if (images.length > MAX_IMAGES) throw new Error("GCP_REGISTRY_IMAGE_LIMIT");

    const inventory = images.flatMap((image) => {
      const identity = imageIdentity(image, registryId, parts);
      return identity === null ? [] : [{ image, identity, tags: tagNames(image, identity) }];
    });
    if (inventory.length !== images.length) throw new Error("GCP_REGISTRY_IMAGE_INVALID");
    const byPackageDigest = new Map(
      inventory.map((item) => [`${item.identity.package}@${item.identity.digest}`, item]),
    );
    const protectedVersions = new Set();
    for (const reference of deployed) {
      const parsed = artifactReference(reference);
      const matches = inventory.filter((item) =>
        item.identity.package === parsed.package
        && (parsed.digest !== null ? item.identity.digest === parsed.digest : item.tags.includes(parsed.tag))
      );
      if (matches.length === 0 && parsed.digest !== null) continue;
      if (matches.length !== 1) throw new Error("GCP_DEPLOYED_REFERENCE_UNRESOLVED");
      const queue = [matches[0]];
      while (queue.length > 0) {
        const current = queue.shift();
        const key = `${current.identity.package}@${current.identity.digest}`;
        if (protectedVersions.has(key)) continue;
        protectedVersions.add(key);
        for (const child of Array.isArray(current.image.imageManifests) ? current.image.imageManifests : []) {
          if (!DIGEST.test(child?.digest || "")) continue;
          const childItem = byPackageDigest.get(`${current.identity.package}@${child.digest}`);
          if (childItem) queue.push(childItem);
        }
      }
    }

    const targets = inventory.flatMap(({ image, identity, tags }) => {
      const timestamp = imageTimestamp(image);
      const key = `${identity.package}@${identity.digest}`;
      if (timestamp === null || timestamp >= staleBeforeTimestamp || protectedVersions.has(key)) return [];
      return [{
        repository: identity.package,
        digest: identity.digest,
        versionName: identity.versionName,
        imageSizeBytes: imageSize(image),
        lastUpdatedAt: new Date(timestamp).toISOString(),
        tags: tags.slice(0, 20),
        mediaType: typeof image.mediaType === "string" ? image.mediaType : "",
        childDigests: (Array.isArray(image.imageManifests) ? image.imageManifests : [])
          .flatMap((child) => DIGEST.test(child?.digest || "") ? [child.digest] : []),
        retentionClass: "standard-image",
      }];
    });
    if (targets.length > MAX_TARGETS) throw new Error("REGISTRY_CLEANUP_TARGET_LIMIT");
    targets.sort((left, right) => `${left.repository}@${left.digest}`.localeCompare(`${right.repository}@${right.digest}`));
    return {
      provider: "gcp",
      registryId,
      registryName: parts.repository,
      host: `${parts.location}-docker.pkg.dev`,
      staleBefore,
      buildCacheStaleBefore,
      planDigest: gcpCleanupPlanDigest(registryId, staleBefore, buildCacheStaleBefore, targets),
      targetCount: targets.length,
      targetBytes: targets.reduce((total, target) => total + target.imageSizeBytes, 0),
      protectedCount: protectedVersions.size,
      manifestCount: inventory.length,
      targets,
    };
  }

  async #waitForOperation(operation, token) {
    let current = operation;
    for (let attempt = 0; attempt < OPERATION_POLLS; attempt += 1) {
      if (current.done === true) {
        if (current.error) throw new Error("GCP_DELETE_OPERATION_FAILED");
        return;
      }
      if (typeof current.name !== "string") throw new Error("GCP_DELETE_OPERATION_INVALID");
      await this.sleep(OPERATION_POLL_MS);
      current = await getJson(`${ARTIFACT_REGISTRY}/${current.name}`, token, this.fetchImpl);
    }
    throw new Error("GCP_DELETE_OPERATION_TIMEOUT");
  }

  async apply(plan) {
    if (plan?.provider !== "gcp" || !this.supportsRegistry(plan.registryId)) {
      throw new Error("GCP_CLEANUP_PLAN_INVALID");
    }
    const token = await this.tokenProvider.get();
    let deletedCount = 0;
    let deletedBytes = 0;
    for (const target of parentFirstTargets(plan.targets)) {
      if (
        typeof target.versionName !== "string"
        || !target.versionName.startsWith(`${plan.registryId}/packages/`)
        || !DIGEST.test(target.digest || "")
      ) throw new Error("GCP_CLEANUP_TARGET_INVALID");
      const response = await this.fetchImpl(
        `${ARTIFACT_REGISTRY}/${target.versionName}?force=true`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
      );
      if (response.status === 404) {
        deletedCount += 1;
        deletedBytes += target.imageSizeBytes;
        continue;
      }
      if (!response.ok) throw new Error(`GCP_DELETE_HTTP_${response.status}`);
      await this.#waitForOperation(await response.json(), token);
      deletedCount += 1;
      deletedBytes += target.imageSizeBytes;
    }
    return { deletedCount, deletedBytes };
  }
}
