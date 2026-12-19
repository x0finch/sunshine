FROM python:3.13.18-slim

COPY --from=ghcr.io/astral-sh/uv:0.11.32 /uv /usr/local/bin/uv

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_NO_DEV=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/app/.venv/bin:$PATH"

WORKDIR /app

COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-install-project

COPY src ./src
COPY config ./config
RUN uv sync --frozen

ARG ARB_VERSION=dev
ENV ARB_VERSION=$ARB_VERSION

# Starts as root only to hand the volume to this user; arb.runtime.start drops to it
# before any application code runs.
RUN useradd --system --uid 10001 --create-home arb

CMD ["python", "-m", "arb.runtime.start"]
