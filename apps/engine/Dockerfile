# The v3 engine, built from the repository root:
#   docker build -f apps/engine/Dockerfile .
#
# One machine, one container, no volume: what it keeps is kept in D1. It opens no port. It runs as
# root for one reason: to start package code under uids of its own in namespaces of their own, which
# also needs CAP_SYS_ADMIN; without it no package runs, and the log says why.
#
# Its settings (src/config.ts), which the Release workflow takes from the GitHub environment a
# human filled in:
#   CONSOLE_URL, CONSOLE_ORIGIN  the console's address, twice the same outside a rehearsal
#   RP_ID                        the domain the owner's passkey belongs to
#   ENGINE_TOKEN                 its credential; the frontend keeps the SHA-256 of it
#   OWNER_KEYS                   copied from the console's page 用户
#   HEARTBEAT_URL                a dead-man's switch such as healthchecks.io
#   TRADING_ENABLED              fly.toml turns it on; without it no order is sent
FROM oven/bun:1.4.5-slim

# Its own files while it runs, on the machine's own disk: package code and the watchdog's mark.
ENV DATA_DIR=/var/lib/sunshine

WORKDIR /app

# The lockfile covers the whole repository, so every package.json it names has to be there.
COPY package.json bun.lock ./
COPY apps/api/package.json apps/api/
COPY apps/console/package.json apps/console/
COPY apps/e2e/package.json apps/e2e/
COPY apps/engine/package.json apps/engine/
COPY apps/page/package.json apps/page/
COPY packages/kit/package.json packages/kit/
COPY packages/shared/package.json packages/shared/
COPY packages/capabilities/package.json packages/capabilities/
COPY packages/strategy/package.json packages/strategy/
COPY packages/signing/package.json packages/signing/
RUN bun install --frozen-lockfile --production --filter @sunshine/engine

COPY contracts contracts
COPY packages/shared/src packages/shared/src
COPY packages/capabilities/src packages/capabilities/src
COPY packages/strategy/src packages/strategy/src
COPY apps/engine/src apps/engine/src

# Orphans of package code (it may fork) are reparented to pid 1, which must reap them.
RUN apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /var/lib/sunshine
WORKDIR /app/apps/engine
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["bun", "src/main.ts"]
