# Public ECR mirrors the Docker Official Image at this exact digest, avoiding
# Docker Hub's shared unauthenticated pull quota on hosted CI runners.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:0f65470961851f2354dc8e560853e2f428ea928436135fc7e35780ab100c7e00

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY catalog.seed.json ./
COPY deployment-catalog.seed.json ./
COPY *.mjs ./

RUN mkdir -p /data && chown -R node:node /app /data
USER node

ENV PORT=8793
ENV PROJECT_INTELLIGENCE_DATA_DIR=/data

HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8793/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

# Node derives ~512 MB old-space from the 1 GiB container limit; 768 MB leaves headroom for buffers and git children.
CMD ["node", "--max-old-space-size=768", "server.mjs"]
