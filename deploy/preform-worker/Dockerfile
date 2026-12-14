# The app still runs on its existing Node service. This image is the private
# build worker only. Build with --platform linux/amd64, including on Apple Silicon.
FROM --platform=linux/amd64 node:20.19.6-bookworm-slim@sha256:2b082e775b783759418ee22c67644b5fe4a1660138f99b27c0f44b3c5818ed70 AS dependencies

WORKDIR /app/backend
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Official release-latest linux/amd64 manifest, resolved on 2026-12-14.
# Pin the digest so a later Formlabs release cannot silently change packing.
FROM --platform=linux/amd64 formlabs/preform-server@sha256:7e06d2431b446bbc29dc02c13b961a8e98d340af16b962077a0ec52022d19185

COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /app/backend/node_modules /app/backend/node_modules
WORKDIR /app
# Deliberately copy source files only: no local database, model cache, .env,
# upload directory or service-account files enter the image.
COPY backend/*.js ./backend/
COPY deploy/preform-worker/entrypoint.sh deploy/preform-worker/supervisor.js deploy/preform-worker/healthcheck.js ./deploy/preform-worker/
RUN chmod 0755 /app/deploy/preform-worker/entrypoint.sh \
    && test -x /opt/PreFormServer/PreFormServer \
    && test -f /opt/setup-virtual-xorg-display.sh \
    && node --version

ENV NODE_ENV=production \
    PORT=10000 \
    PREFORM_SERVER_PORT=3010 \
    PREFORM_EXECUTION_MODE=local \
    PREFORM_WORKER_DATA_DIR=/var/data/preform-worker \
    PREFORM_ENV_DATA_DIRECTORY=/var/data/preform-worker/preform-state \
    DISABLE_PREFORMSERVER_TELEMETRY=1 \
    PREFORM_VERBOSE_LOGS=0 \
    PREFORM_LOG_FULL_RESPONSES=0

# Expose only the worker API in container metadata. Render must create this as
# a private service: the separate raw PreForm API has no authentication.
EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
    CMD ["node", "/app/deploy/preform-worker/healthcheck.js"]
ENTRYPOINT ["/app/deploy/preform-worker/entrypoint.sh"]
