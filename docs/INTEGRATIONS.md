# Optional integrations

[README](../README.md) · [Environment reference](../.env.example)

Integrations are off until configured. Recreate affected services after editing
`.env` with `docker compose up -d --build`. Never publish credentials or expanded
Compose configuration. Optional sources are not intelligence readiness requirements
unless explicitly listed in `PROJECT_INTELLIGENCE_REQUIRED_SOURCES`.

## Buzz

[Buzz](https://github.com/block/buzz) is an optional integration. Its Linux CLI
is published for amd64 only. ARM images omit the CLI and disable Buzz without
preventing the services from starting. On ARM hosts, set
`DOCKER_DEFAULT_PLATFORM=linux/amd64` when building and running steward-control
(and telegram-bridge), or run them on an amd64 server. For example:

```sh
DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose --profile telegram up -d --build steward-control telegram-bridge
```

Ask your relay administrator for a relay URL, channel ID, bot private key,
allowed operator pubkeys and workflow token. See [Buzz control](BUZZ_CONTROL.md)
and [Nostr identities](https://github.com/nostr-protocol/nips/blob/master/07.md).
Automation notifications additionally require `AUTOMATION_BUZZ_DELIVERY=bot` and
the corresponding radar/triage flags. Use separate bot and operator identities.

## Telegram

Obtain a token from [BotFather](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).
Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ALLOWED_USER_IDS` and Buzz
relay/channel settings plus a separate `TELEGRAM_BRIDGE_BUZZ_PRIVATE_KEY`.
Allowlist that signing identity in control. Start in `TELEGRAM_BRIDGE_MODE=observe`.

```sh
docker compose --profile telegram up -d --build
```

The bridge forwards signed Buzz commands, not independent REST approvals. Missing
Telegram config forces off mode, healthy even with the profile enabled. Dispatch
requires deliberate mode selection and the control token. Never give this bridge
the separate REST approval credential.

## Discord

Core repository sync works without Discord. Create an
[application](https://discord.com/developers/applications) and set
`DISCORD_BOT_TOKEN` and `DISCORD_GUILD_ID` to enable chat. Grant only the required
project-channel permissions. See [Discord project bots](DISCORD_PROJECT_BOTS.md).

## BookStack

For BookStack, create a read-only [API token](https://www.bookstackapp.com/docs/admin/hacking/#api)
and set `BOOKSTACK_URL`, `BOOKSTACK_TOKEN_ID`, `BOOKSTACK_TOKEN_SECRET`.
All three are needed before the connector is scheduled.

## Incident hub

Incident hub is an external REST service, not bundled here. Obtain its endpoint
and token from its administrator; set `INCIDENT_HUB_API_URL` and
`INCIDENT_HUB_API_TOKEN`, optionally the dashboard URL. Without them the UI shows
not configured. Incident dispatch defaults off; see [automation](AUTOMATION.md).

## Registry cleanup

Azure requires subscription/tenant IDs and a managed identity on the deployment
host. GCP requires WIF/service-account identity setup: see
[GCP registry cleanup](GCP_REGISTRY_CLEANUP.md). Both require explicit
`STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS` and human approval. Do not grant deletion
privileges to the basic model/GitHub stack. Missing configuration disables planning.

## Cloud knowledge collectors

These scripts run separately on a host, not automatically in Compose. Install the
corresponding cloud CLI plus curl/jq. Set
`PROJECT_INTELLIGENCE_CLOUD_PROVIDER=aws|azure|gcp`, a reachable
`PROJECT_INTELLIGENCE_URL`, and a source-scoped
`PROJECT_INTELLIGENCE_CLOUD_INGEST_TOKEN`. Setup's ingest token permits cloud
sources but grants no read/admin privileges.

- AWS: [CLI credentials](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html), `AWS_REGION`; run `scripts/collect-aws-knowledge.sh`.
- Azure: [managed identity](https://learn.microsoft.com/entra/identity/managed-identities-azure-resources/overview), `AZURE_SUBSCRIPTION_ID`; run `scripts/collect-azure-knowledge.sh` on the identity-enabled host.
- GCP: [credentials](https://cloud.google.com/docs/authentication), `GCP_PROJECT_IDS`, optional `GOOGLE_APPLICATION_CREDENTIALS`; run `scripts/collect-gcp-knowledge.sh`.

Missing settings produce a disabled info line and successful exit without cloud
calls. Selected collectors still fail on real authentication/API errors; investigate
those errors rather than silently publishing incomplete inventory.
