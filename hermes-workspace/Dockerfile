# syntax=docker/dockerfile:1
# check=skip=InvalidDefaultArgInFrom

ARG HERMES_WORKSPACE_BASE_IMAGE
FROM ${HERMES_WORKSPACE_BASE_IMAGE}

USER root

RUN mkdir -p /home/workspace/.hermes \
    && chown -R workspace:workspace /home/workspace

RUN npm install -g \
    @anthropic-ai/claude-code \
    @openai/codex \
    --no-audit --no-fund

COPY inject-projects-link.mjs /tmp/inject-projects-link.mjs
RUN node /tmp/inject-projects-link.mjs && rm /tmp/inject-projects-link.mjs
COPY project-knowledge.mjs /usr/local/bin/project-knowledge
RUN chmod 0755 /usr/local/bin/project-knowledge
COPY assets/steward-avatar-v2.png /app/dist/client/assets/steward-avatar-v2.png
COPY bashrc /home/workspace/.bashrc
COPY profile /home/workspace/.profile
RUN sed -i 's/\r$//' /home/workspace/.bashrc /home/workspace/.profile \
    && chown workspace:workspace /home/workspace/.bashrc /home/workspace/.profile \
    && sed -i 's#^\(workspace:[^:]*:[^:]*:[^:]*:[^:]*:[^:]*:\).*#\1/usr/bin/bash#' /etc/passwd

ENV SHELL=/usr/bin/bash

USER workspace
