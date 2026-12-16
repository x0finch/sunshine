from __future__ import annotations

import math
import os
from datetime import timedelta

# Where hosted and remote strategies trade: the venue whose ids the engine's instruments carry
# and the families a node loads when its strategy declares no market. Not limits: what a
# strategy does there is its own, and a human approves each order at the signer.
PLATFORM_VENUE = "OKX"
PLATFORM_FAMILIES = ("BTC-USD",)
TRUE_VALUES = {"1", "true", "yes", "on"}


def approval_hold() -> timedelta:
    """How long an approved act waits before it takes effect, and can be undone meanwhile:
    `APPROVAL_HOLD_SECONDS`, 10 by default, as the signer's `approval_hold_seconds`.

    The supervisor holds passkey-signed requests for it."""
    raw = os.environ.get("APPROVAL_HOLD_SECONDS", "10")
    try:
        seconds = float(raw)
    except ValueError:
        seconds = -1
    if not math.isfinite(seconds) or seconds < 0:
        raise SystemExit(f"APPROVAL_HOLD_SECONDS must be a number of seconds, not {raw!r}")
    return timedelta(seconds=seconds)


def env_flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in TRUE_VALUES


def trading_enabled() -> bool:
    """Kill switch, read on every order so it can be flipped without a deploy."""
    return env_flag("TRADING_ENABLED", False)
