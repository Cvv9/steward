# Contributing

Open an issue for substantial changes, then send a focused pull request with tests.
Use Node 22+ and `node --test` in changed services. Install locked dependencies
with `npm ci --ignore-scripts`; project-bots uses `npm install --no-save --ignore-scripts`.
Run `python3 -m pytest -q hermes-agent`, shell syntax checks, and non-interactive
setup with dummy credentials and `--no-start`. See [README](README.md) and [CI](.github/workflows/ci.yml).

Keep optional integrations optional, ports loopback-only, and write gates fail-closed.
Never include credentials, local config, or production data. Contributions use the [MIT license](LICENSE).
