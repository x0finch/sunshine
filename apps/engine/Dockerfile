# The v3 engine, built from the repository root:
#   docker build -f apps/engine/Dockerfile .
#
# One machine, one container, a volume at /data. It opens no port. It runs as root for one
# reason: to start package code under uids of its own in namespaces of their own, which also
# needs CAP_SYS_ADMIN; without it no package runs, and the log says why.
#
# Its settings (src/engine/config.py), which the Release workflow takes from the GitHub
# environment a human filled in:
#   CONSOLE_URL, CONSOLE_ORIGIN  the console's address, twice the same outside a rehearsal
#   SIGN_ORIGIN, RP_ID           the signing page's address; the domain both are under
#   ENGINE_TOKEN                 the text whose SHA-256 is the Worker's ENGINE_HASH
#   OWNER_KEYS                   copied from the console's page 用户
#   TOTAL_LIMIT_USD, ORDER_LIMIT_USD
#   READ_KEY_OKX                 {"key","secret","passphrase"} of a key that may only read
#   TELEGRAM_TOKEN, TELEGRAM_CHAT, HEARTBEAT_URL (a dead-man's switch such as healthchecks.io)
#   DRY_RUN, TRADING_ENABLED     fly.toml turns both to real trading; without them neither is
FROM python:3.13.18-slim

COPY --from=ghcr.io/astral-sh/uv:0.11.32 /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_NO_DEV=1 \
    PYTHONUNBUFFERED=1 \
    CONTRACTS_DIR=/app/contracts \
    DATA_DIR=/data \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

COPY apps/engine/pyproject.toml apps/engine/uv.lock ./
RUN uv sync --frozen --no-install-project

COPY apps/engine/src ./src
COPY contracts ./contracts
RUN uv sync --frozen

# Orphans of package code (it may fork) are reparented to pid 1, which must reap them.
RUN apt-get update && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*

VOLUME /data
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["python", "-m", "engine"]
