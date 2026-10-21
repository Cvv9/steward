FROM node:22-bookworm-slim

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

# last30days news engine (news-digest job). Bookworm ships Python 3.11 but the
# engine needs 3.12+, so uv provisions a managed CPython into a fixed venv.
# Pinned commit: reviewed 2026-07-14; bump deliberately, not implicitly.
ARG LAST30DAYS_COMMIT=4b027919c76e24ac27875c854bfd9f57c0b7cb69
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
RUN uv venv --python 3.12 /opt/last30days-venv \
    && git clone https://github.com/mvanhorn/last30days-skill /opt/last30days-skill \
    && git -C /opt/last30days-skill checkout ${LAST30DAYS_COMMIT} \
    && rm -rf /opt/last30days-skill/.git
ENV AUTOMATION_NEWS_PYTHON=/opt/last30days-venv/bin/python3
ENV LAST30DAYS_ENGINE=/opt/last30days-skill/skills/last30days/scripts/last30days.py

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.mjs ./
COPY github-conditional-requests.mjs ./
COPY autofix.mjs ./
COPY operations-routing.mjs ./
COPY prompts.mjs ./
COPY trend-radar.mjs ./
COPY trend-radar-markdown.mjs ./
COPY bot-delivery.mjs ./
COPY incident-hub-poller.mjs ./
COPY incident-hub-preflight.mjs ./
COPY audit-intake.mjs ./
COPY gatekeeper.mjs ./
COPY risk-classifier.mjs ./
COPY jev-triage.mjs ./
COPY triage-digest.mjs ./
COPY markdown-safe.mjs ./
COPY work-loop.mjs ./
COPY documentation-drift.mjs ./

ENV NODE_ENV=production
CMD ["npm", "start"]
