# syntax=docker/dockerfile:1
# agent-wiki server image (§18.1). Build: docker build -t agent-wiki .
# With Chromium, for PDFs, covers and the text of web apps (§14.7, +400 MB): --build-arg CHROMIUM=1
# Run:   docker run -p 7420:7420 -p 7421:7421 -v awiki:/data -e AWIKI_BOOTSTRAP_ADMIN=alice agent-wiki

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /src
# better-sqlite3 compiles from source when no prebuilt binary matches.
RUN corepack enable \
 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# Manifests first so dependency installs are cached across source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/reader/package.json packages/reader/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages packages
RUN pnpm build

# Production dependencies only, in the same workspace layout, so the server
# finds its migrations and the reader build at their relative paths.
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
WORKDIR /app
# better-sqlite3 compiles from source when no prebuilt binary matches.
RUN corepack enable \
 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/reader/package.json packages/reader/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile --prod

FROM node:${NODE_VERSION}-bookworm-slim
# Links the GHCR package to the repository (its page, README and permissions).
LABEL org.opencontainers.image.source="https://github.com/airingursb/agent-wiki" \
      org.opencontainers.image.description="agent-wiki server: agents publish pages, humans review them" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    AWIKI_DATA=/data \
    AWIKI_HOST=0.0.0.0 \
    AWIKI_ADDRESS_FILE=/tmp/awiki-address
# Before the files, so its layer is cached across source changes.
ARG CHROMIUM=0
RUN if [ "$CHROMIUM" = 1 ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends chromium fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
      && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /app
COPY --from=prod-deps /app ./
COPY --from=build /src/packages/core/dist packages/core/dist
COPY --from=build /src/packages/server/dist packages/server/dist
COPY --from=build /src/packages/server/migrations packages/server/migrations
COPY --from=build /src/packages/reader/dist packages/reader/dist
COPY --from=build /src/packages/cli/dist packages/cli/dist
RUN mkdir -p /data && chown node:node /data \
 && ln -s /app/packages/cli/dist/bin.js /usr/local/bin/awiki && chmod +x /app/packages/cli/dist/bin.js
USER node
VOLUME /data
EXPOSE 7420 7421
# The server writes where it actually listens (flags, config file or env may
# have moved it) to AWIKI_ADDRESS_FILE; probe /ready there.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "const a=require('fs').readFileSync(process.env.AWIKI_ADDRESS_FILE,'utf8').trim().replace('0.0.0.0','127.0.0.1').replace('[::]','[::1]');fetch(a+'/api/v1/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "/app/packages/cli/dist/bin.js", "server"]
