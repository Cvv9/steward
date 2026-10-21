# Operations

[README](../README.md) · [Integrations](INTEGRATIONS.md) · [Providers](PROVIDERS.md)

## Local use

Run `./scripts/setup.sh` once, then `docker compose up -d --build` after updates.
Default workspace UI: http://127.0.0.1:8791; Hermes: http://127.0.0.1:3000.
Change `STEWARD_UI_PORT`, `STEWARD_HERMES_PORT`, or `STEWARD_API_PORT` for conflicts.
Local HTTP uses `COOKIE_SECURE=0` and `TRUST_PROXY=0`; no domain is needed.
Run `./scripts/doctor.sh` for health, provider readiness and integration status.
Never share `.env`, CLI auth files, or interpolated Compose config.

## Public HTTPS

Configure DNS, `STEWARD_DOMAIN`, `COOKIE_SECURE=1`, and `TRUST_PROXY=1`, then run:

```sh
docker compose --profile public up -d --build
```

Caddy routes the domain to workspace-ui and authenticated integration services.
Its host ports remain **127.0.0.1-only**. Explicitly provision a trusted TCP ingress
or host forwarding from public 80/443 to these loopback listeners. DNS alone is
not sufficient: both ACME challenges and HTTPS clients must reach Caddy. An SSH
tunnel does not satisfy public ACME validation. For an external TLS-terminating
tunnel, follow its certificate configuration instead. Do not expose application
ports on 0.0.0.0 as a shortcut. `STEWARD_HTTP_PORT` / `STEWARD_HTTPS_PORT` move
Caddy's loopback listeners if the host already uses 80/443.

## Persistence and recovery

Back up `.env` securely, the source registry, and all named volumes while writes
are stopped. Runtime task/repository data and CLI homes persist in volumes.
`docker compose down` preserves these; **`down -v` deletes them**. Test restoration
before enabling write actions. Check disk/memory on large builds/indexes. First
indexing may outlast process health checks; provider readiness is separate.

Setup preserves nonempty `.env` values and existing registry files. To change
settings intentionally, edit `.env` and recreate the services. The runtime project
list is seeded only on first boot; keep later UI edits and the source registry
aligned for knowledge access. Never disable internal authentication to resolve a
configuration problem. Use separate read, submit and approval credentials.

## Local approvals

With Buzz unconfigured, a human can use the separate
`STEWARD_APPROVAL_API_TOKEN` over authenticated REST/MCP. The UI and automation
submit token cannot approve. Obtain credentials from your private `.env` or a
secret manager without printing them; setup does not export them into your shell.
Read the task first using the read token, review its instruction, evidence,
proposed changes and current `approval.id`, then approve that exact decision:

```sh
# Set these shell variables securely first; do not source arbitrary dotenv as shell code.
curl --fail -H "Authorization: Bearer $STEWARD_CONTROL_READ_TOKEN" \
  http://127.0.0.1:8792/integrations/steward/v1/tasks/TASK_ID
curl --fail -X POST -H "Authorization: Bearer $STEWARD_APPROVAL_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"approvalId":"D-current-decision-id","note":"Reviewed by operator"}' \
  http://127.0.0.1:8792/integrations/steward/v1/tasks/TASK_ID/approve
```

Replace placeholders with returned task/decision IDs and your configured API
port. Missing/stale decision IDs fail closed. Source checks, scope/diff checks,
and any later publication approval still apply. Never share approval credentials
with scheduled jobs, repository code or model context. When Buzz is configured,
machine-origin approvals retain the verified Buzz identity requirement.
