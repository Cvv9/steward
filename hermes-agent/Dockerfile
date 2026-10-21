ARG HERMES_AGENT_BASE_IMAGE
FROM ${HERMES_AGENT_BASE_IMAGE}

# The published image supplies unchanged, locked dependencies and compiled assets.
# The helper refuses deltas that would require rebuilding either of those.
ARG HERMES_AGENT_BASE_REVISION
ARG HERMES_AGENT_BASE_ARCHIVE_DIGEST
ARG HERMES_AGENT_SOURCE_REVISION
ARG HERMES_AGENT_SOURCE_ARCHIVE_DIGEST
COPY apply-source-override.py /tmp/apply-source-override.py
RUN /opt/hermes/.venv/bin/python /tmp/apply-source-override.py \
    && rm /tmp/apply-source-override.py

COPY preserve-config.py /opt/hermes-preserve-config.py
RUN printf '#!/command/with-contenv sh\nset -e\nexec s6-setuidgid hermes /opt/hermes/.venv/bin/python /opt/hermes-preserve-config.py\n' \
      > /etc/cont-init.d/018-preserve-config \
    && chmod 0755 /etc/cont-init.d/018-preserve-config
COPY allow-queued-block.py /tmp/allow-queued-block.py
RUN /opt/hermes/.venv/bin/python /tmp/allow-queued-block.py \
    && rm /tmp/allow-queued-block.py
