# Provider Gateway

Small OpenAI-compatible HTTP gateway for subscription-authenticated CLIs, OpenRouter, and Azure OpenAI deployments.

It is deliberately narrow:

- streaming (SSE) is supported: passthrough for OpenRouter/Azure OpenAI, single-chunk for CLI providers
- no tool calls
- no file editing
- text completions only

The goal is to give Hermes or other tools a stable local endpoint while Claude Code, Codex, and Gemini CLI handle their own auth on disk.

