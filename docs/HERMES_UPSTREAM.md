# Hermes upstream upgrades

Steward is a Docker-based integration of Hermes Agent and Hermes Workspace. It
is not a Git fork of either project, and its public `workspace-ui` replaces much
of the upstream Workspace frontend. Upgrades are therefore managed as immutable
container changes with compatibility tests, not as `git merge upstream/main`.

## Source of truth

`upstream/hermes-images.lock.json` records the tracked channel, multi-platform
OCI index digest, production platform digests, and upstream source revision for
both images. The same immutable references are materialized as YAML anchors in
`docker-compose.yml`.

Verify that the lock and Compose agree:

```bash
node scripts/hermes-upstream.mjs verify
```

Check the registries without changing files:

```bash
node scripts/hermes-upstream.mjs discover
```

Materialize a discovered update locally:

```bash
node scripts/hermes-upstream.mjs discover --write
```

The tracked tag remains in each reference for readability, but Docker resolves
the digest. Normal `docker compose up` therefore cannot silently move to a
different upstream build.

When published images lag a requested upstream commit, `images.agent.sourceOverride`
can pin an exact source revision and SHA-256 checksums for both source archives.
The Agent build verifies the published base's provenance and applies only a
source delta whose existing files match that base. Dependency, Docker, and
compiled-asset changes require a full upstream image build and are rejected.
The effective revision is recorded in `/etc/hermes/image-provenance.json` and
`/opt/hermes/.hermes_build_sha`; the base image revision remains in the lock.
After editing a reviewed source pin, run `node scripts/hermes-upstream.mjs materialize`.
While this override exists, discovery explicitly holds the Agent base fixed.
Future upgrades must review and refresh the override, or remove it once a
reviewed published image contains the desired source revision.

## Compatibility checks

The single [CI workflow](../.github/workflows/ci.yml) runs all Node service tests,
Python overlay tests, shell checks, setup and Compose validation with synthetic
credentials. Upstream update proposals are manual: use the commands above, review
the diff, and submit a PR. CI has no deployment credentials or write permissions.
Image-dependent Python tests skip unless explicitly enabled. Before deploying an
upstream change, build the pinned overlays and run real health/proxy smoke tests;
CI configuration validation is not a full live-stack test.

`hermes-workspace/inject-projects-link.mjs` is intentionally fail-closed. If
Hermes changes a compiled bundle pattern, the image build stops and identifies
the missing semantic patch group. Review the new upstream implementation before
changing a pattern; never weaken the check just to make an upgrade green.

Backend fixes and compatible Agent/API capabilities flow through once these
contracts pass. New upstream visual features still require an explicit review
or port into `workspace-ui`.

Before supervised services, provider setup, or gateway startup, the container
init hook runs `hermes-agent/preserve-config.py`. Compose disables upstream's
earlier unguarded Docker migration using `HERMES_SKIP_CONFIG_MIGRATION=1` and
requires successful init. The command also runs the idempotent helper for
runtimes that bypass s6 init. The helper
runs upstream configuration migrations while preserving explicitly configured
`curator.stale_after_days` and `curator.archive_after_days`. This prevents the
upstream v44 migration from shortening an existing 30/90-day retention policy;
missing settings still use upstream defaults. Invalid configuration stops startup
without applying migrations. Other migrations and schema version updates proceed
normally.

## Deployment and rollback

Record current image digests and back up persistent volumes before an upgrade. Build the reviewed overlays, run the compatibility checks, and verify service health after recreation. Restore the prior image digests if validation fails. Do not delete persistent volumes during rollback. Upstream releases with irreversible data migrations require a tested data restore plan before applying them.
