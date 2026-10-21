FROM node:22-bookworm-slim

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git openssh-client \
    && rm -rf /var/lib/apt/lists/*
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.mjs ./
COPY github-conditional-requests.mjs ./
COPY github-task-sync.mjs ./
COPY github-issue-description.mjs ./
COPY project-registry-reconciler.mjs ./
COPY work-projection-client.mjs ./
COPY cleanup-discord-project-channels.mjs ./

ENV NODE_ENV=production
CMD ["npm", "start"]
