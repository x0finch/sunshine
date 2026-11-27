from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal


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
