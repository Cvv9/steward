FROM debian:bookworm-slim AS buzz-cli

ARG TARGETARCH
ARG BUZZ_VERSION=0.4.23
ARG BUZZ_DEB_SHA256=0ea48a8f829c5ddbe45e54a000d89eb9a940ce04e0ef5003fee28089d3f431ec

RUN if [ "$TARGETARCH" = "amd64" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends ca-certificates curl \
      && rm -rf /var/lib/apt/lists/* \
      && curl --fail --location --silent --show-error \
        "https://github.com/block/buzz/releases/download/v${BUZZ_VERSION}/Buzz_${BUZZ_VERSION}_amd64.deb" \
        --output /tmp/buzz.deb \
      && echo "${BUZZ_DEB_SHA256}  /tmp/buzz.deb" | sha256sum --check --strict \
      && dpkg-deb --extract /tmp/buzz.deb /opt/buzz; \
    else \
      mkdir -p /opt/buzz/usr/bin \
      && echo 'Buzz CLI is only published for linux/amd64; the Buzz integration is disabled in this image'; \
    fi

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=buzz-cli /opt/buzz/usr/bin/ /tmp/buzz-bin/
RUN if [ -f /tmp/buzz-bin/buzz ]; then \
      install -m 0755 /tmp/buzz-bin/buzz /usr/local/bin/buzz \
      && buzz --help >/dev/null; \
    fi \
    && rm -rf /tmp/buzz-bin

WORKDIR /app
COPY package.json ./
COPY server.mjs ./
COPY bridge.mjs ./
COPY buzz-publisher.mjs ./
COPY telegram-client.mjs ./
RUN mkdir -p /data && chown -R node:node /app /data

USER node
ENV NODE_ENV=production
ENV PORT=8795
ENV BRIDGE_DATA_DIR=/data

HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8795/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
