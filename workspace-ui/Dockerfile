# Static server for the redesigned Steward Workspace UI.
# No build step — serves public/ and proxies /api/* to the Hermes dashboard
# (and project-manager) per server.mjs.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY server.mjs ./
COPY integration-status.mjs ./
COPY dashboard-auth.mjs ./
COPY dashboard-contract.mjs ./
COPY incident-hub-client.mjs ./
COPY project-intelligence-client.mjs ./
COPY kanban-adapter.mjs ./
COPY work-projection-client.mjs ./
COPY public ./public

ENV PORT=8791
EXPOSE 8791

CMD ["node", "server.mjs"]
