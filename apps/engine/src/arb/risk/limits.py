from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from decimal import Decimal
from typing import Any


@dataclass(frozen=True, slots=True)
class RiskLimits:
    venue: str
    allowed_families: tuple[str, ...]
    max_leverage: Decimal
    max_open_cycles_per_day: int
    max_orders_per_day: int
    max_data_age_secs: int
    max_sell_discount_to_mark: Decimal
    max_buy_premium_to_mark: Decimal
    # None disables the monitor until a human sets the threshold.
    margin_ratio_alert: Decimal | None
    margin_ratio_halt: Decimal | None
    max_daily_loss_ratio: Decimal | None
    # Floating loss on the open position, as a share of the equity it was opened with,
    # beyond which the position is bought back at once instead of at the daily check.
    emergency_close_loss_ratio: Decimal | None


# The limits a human may set below their cap on the strategy's parameter page
# (contracts/schemas/limit_change.schema.json); the rest are the risk file's alone.
TUNABLE = (
    "max_leverage",
    "max_open_cycles_per_day",
    "max_orders_per_day",
    "max_sell_discount_to_mark",
    "max_buy_premium_to_mark",
)


def within_caps(caps: RiskLimits, values: Mapping[str, Decimal]) -> RiskLimits:
    """The caps with each value set on the parameter page applied, never above its cap."""
    changed: dict[str, Any] = {}
    for name, value in values.items():
        if name not in TUNABLE:
            continue
        cap = getattr(caps, name)
        lower = min(Decimal(cap), value)
        changed[name] = int(lower) if isinstance(cap, int) else lower
    return replace(caps, **changed)
