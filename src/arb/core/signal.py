from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal

from arb.core.types import DailyPrice, OptionKind


@dataclass(frozen=True, slots=True)
class Signal:
    price: Decimal
    moving_average: Decimal
    target: OptionKind


class IncompleteHistory(Exception):
    """The moving-average window is short or has a gap, so no signal exists today."""


def moving_average(history: Sequence[DailyPrice], today: date, window: int) -> Decimal:
    """Mean of the `window` daily prices ending at `today`, inclusive."""
    by_day = {p.day: p.price for p in history}
    days = [today - timedelta(days=i) for i in range(window)]
    missing = [d for d in days if d not in by_day]
    if missing:
        raise IncompleteHistory(f"missing {len(missing)} of {window} days, e.g. {missing[0]}")
    return sum((by_day[d] for d in days), Decimal(0)) / window


def compute_signal(history: Sequence[DailyPrice], today: date, window: int) -> Signal:
    ma = moving_average(history, today, window)
    price = next(p.price for p in history if p.day == today)
    # Equality counts as "not above": sell calls.
    target = OptionKind.PUT if price > ma else OptionKind.CALL
    return Signal(price=price, moving_average=ma, target=target)
