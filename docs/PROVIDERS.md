# Model providers

[README](../README.md) · [Integrations](INTEGRATIONS.md)

Setup configures one shared `STEWARD_MODEL`. Optional `STEWARD_MODEL_SMALL` and
`STEWARD_MODEL_LARGE` fall back to it. Hermes and service automation use the
internal authenticated provider-gateway, not a private Azure deployment.

| Provider | Qualified model ID | Configuration |
| --- | --- | --- |
| OpenRouter | `openrouter/vendor/model` | `OPENROUTER_API_KEY` from [OpenRouter](https://openrouter.ai/keys) |
| OpenAI-compatible | `openai-compatible/model` | `OPENAI_COMPATIBLE_BASE_URL`, `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODELS` |
| Azure OpenAI | `azure-openai/deployment` | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, your deployment name from [Azure](https://portal.azure.com/) |

Compatible URLs include `/v1`; model names are a comma-separated allowlist.
[OpenAI keys](https://platform.openai.com/api-keys) or your endpoint administrator
provide credentials. Use a placeholder key for local endpoints without auth.
The selected model must support chat completions and tool calls for Hermes.
Compatible requests preserve tools, completion options, response fields and SSE.
Use `http://host.docker.internal:<port>/v1` for a host model server, not localhost
inside a container. Compose maps this hostname on Linux and Docker Desktop.
Ensure the model server accepts Docker-host traffic.

Azure's `DEFAULT_AZURE_OPENAI_DEPLOYMENT` and `AZURE_OPENAI_DEPLOYMENTS` refer to
your deployment names. OpenRouter's `DEFAULT_OPENROUTER_MODEL` is unqualified.
Setup derives these defaults from the selected model rather than private names.

## Readiness

`/health` checks the process; `/ready` checks Hermes and the selected provider
without billable inference. Leave `READINESS_PROVIDER` unset normally: it follows
`STEWARD_PROVIDER` or the shared model. Compatible readiness reads `/models` and
checks the selected model. Endpoints without model discovery may serve requests
while this probe reports failure. Doctor reports it separately from container health.

## Subscription CLIs

The gateway retains `claude-cli`, `claude-cli-chat[/alias]`, `codex-cli[/alias]`,
and `gemini-cli`. Authenticate the CLI in the persistent gateway home with, for
example, `docker compose exec provider-gateway claude auth login` or `codex login`.
See [Claude authentication](https://code.claude.com/docs/en/authentication),
[Codex authentication](https://developers.openai.com/codex/auth/), and
[Gemini authentication](https://geminicli.com/docs/get-started/authentication/).
`CLAUDE_CODE_OAUTH_TOKEN` is an alternative where supported. Never commit auth files.
These text-only routes reject automation-purpose requests; keep a tool-capable API
model as the shared default. Setup offers API providers, not interactive CLI login.
