# Optional: connect your own GCP Artifact Registry cleanup

If you run Steward on an Azure VM with a managed identity, `steward-control` supports the same guarded
registry-cleanup lifecycle for Azure Container Registry and GCP Artifact
Registry:

1. Incident Hub requests a plan for an explicitly allowlisted registry.
2. Steward lists Cloud Run services, jobs, and retained revisions in the
   registry's project and region.
3. Deployed tags and digests, including child manifests of deployed indexes,
   are protected. Any unresolved deployed reference fails the plan closed.
4. Only versions older than 30 days are included in the exact, SHA-256-pinned
   plan. Plans expire after 15 minutes. (Azure Container Registry additionally
   applies a 7-day cutoff to untagged BuildKit cache manifests, classified
   `retentionClass: buildkit-cache`; the GCP path uses the 30-day cutoff for
   every version.)
5. Incident Hub approval uses the separate approval credential. Steward re-plans
   immediately before deletion and rejects drift.
6. Steward deletes each approved Artifact Registry `Version`, waits for every
   long-running deletion operation, re-runs the plan, and publishes a verified
   receipt to Incident Hub and Buzz.

No GCP service-account key is stored on Azure. The Azure VM managed identity
obtains a Microsoft Entra token, exchanges it through GCP Workload Identity
Federation, and impersonates a dedicated short-lived GCP service account.

## One-time identity setup

Create a Microsoft Entra application with an Application ID URI dedicated to
this integration. Restrict token issuance to the Steward VM managed identity by
requiring app-role assignment. Record the Application ID URI and the managed
identity Object ID.

In a GCP project that owns the workload identity pool:

- enable `iam.googleapis.com`, `iamcredentials.googleapis.com`, and
  `sts.googleapis.com`;
- create an OIDC workload identity provider with issuer
  `https://sts.windows.net/<AZURE_TENANT_ID>`, the Entra Application ID URI as
  its only allowed audience, and `google.subject=assertion.sub`;
- restrict the provider or the service-account binding to the exact managed
  identity subject rather than granting the whole pool;
- create one service account for this cleanup workload and grant the external
  subject `roles/iam.workloadIdentityUser` on that service account;
- grant the service account `roles/run.viewer` on each target project;
- grant the service account `roles/artifactregistry.repoAdmin` only on each
  allowlisted Artifact Registry repository.

Repository-scoped Artifact Registry access is intentional: the identity can
read and delete versions in approved repositories, but it cannot create or
delete repositories or modify unrelated GCP resources.

## Runtime configuration

Set these values in the Steward deployment environment:

```dotenv
GCP_WIF_PROVIDER=projects/<POOL_PROJECT_NUMBER>/locations/global/workloadIdentityPools/<POOL_ID>/providers/<PROVIDER_ID>
GCP_CLEANUP_SERVICE_ACCOUNT_EMAIL=steward-registry-cleaner@<PROJECT_ID>.iam.gserviceaccount.com
GCP_WIF_AZURE_TOKEN_RESOURCE=api://<ENTRA_APPLICATION_ID>
# Set only for a user-assigned managed identity.
GCP_WIF_AZURE_MANAGED_IDENTITY_CLIENT_ID=
```

Add exact repository resource names to
`STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS`. For example, replace every placeholder in:

```text
projects/your-project/locations/us-central1/repositories/your-repository
```

All three required GCP identity variables must be set together. Partial
configuration prevents `steward-control` from starting. If none are set, Azure
cleanup remains available and GCP plan requests return unavailable.

## Rollout verification

Before approving deletion, create a plan in Incident Hub and verify:

- the provider is `gcp`;
- protected version count is non-zero for active services;
- every proposed package and byte count is expected;
- a second plan produces the same digest while the registry is unchanged.

The first production run should use a small repository or a plan with a small
target set. Deletion is irreversible; a failed or drifted plan must be replaced
with a fresh plan rather than resumed.

See Google’s [Workload Identity Federation documentation](https://cloud.google.com/iam/docs/workload-identity-federation) and [Artifact Registry access control](https://cloud.google.com/artifact-registry/docs/access-control). No cloud identity or cleanup allowlist is provisioned by this repository.
