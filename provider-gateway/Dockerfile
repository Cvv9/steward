FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git openssh-client python3 \
    && rm -rf /var/lib/apt/lists/*

# codex is pinned: bumping it busts the layer cache so rebuilds actually pick
# up new CLIs (an unpinned install froze codex at 0.142.3 in the June image,
# so the gateway follows the subscription model catalog configured at runtime.
RUN npm install -g \
    @anthropic-ai/claude-code \
    @openai/codex@0.144.1 \
    @google/gemini-cli \
    --no-audit --no-fund

RUN useradd -m -s /bin/bash -u 10010 provider \
    && mkdir -p /workspace/repos \
    && chown -R provider:provider /workspace /home/provider

WORKDIR /app
COPY --chown=provider:provider package.json server.mjs readiness.mjs security.mjs openai-compatible.mjs ./

ENV NODE_ENV=production
ENV HOME=/home/provider
ENV PORT=8787

USER provider
EXPOSE 8787
CMD ["npm", "start"]
