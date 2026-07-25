FROM node:20.18.2-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20.18.2-bookworm-slim
# Runner daemon user (non-root). Docker socket access is an operator trust decision —
# grant via group/socket perms on the host. NEVER mount docker.sock into task containers.
RUN useradd -m -u 10001 orbit \
  && apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates gosu \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY dashboard-web ./dashboard-web
COPY scripts/docker-entrypoint.sh /usr/local/bin/orbit-runner-entrypoint
RUN mkdir -p /data /data/workspaces && chown -R orbit:orbit /data /app
ENV ORBIT_RUNNER_DATA_DIR=/data \
    ORBIT_RUNNER_WORKSPACES_DIR=/data/workspaces \
    ORBIT_RUNNER_BIND=0.0.0.0 \
    ORBIT_RUNNER_HTTP_PORT=7420 \
    ORBIT_RUNNER_WS_PORT=7421
EXPOSE 7420 7421
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["orbit-runner-entrypoint"]
CMD ["node", "dist/cli.js", "start"]
