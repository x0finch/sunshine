from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, date, datetime, time

FRIDAY = 4
SETTLEMENT_TIME = time(8, 0, tzinfo=UTC)


def is_weekly_expiry(expiry: datetime) -> bool:
    utc = expiry.astimezone(UTC)
    return utc.weekday() == FRIDAY and utc.timetz() == SETTLEMENT_TIME


def select_expiry(
    today: date,
    available: Iterable[datetime],
    min_days: int,
    max_days: int,
    target_days: int,
) -> datetime | None:
    """Pick the listed Friday 08:00 UTC expiry whose distance in days is closest to target."""
    candidates = []
    for expiry in set(available):
        if not is_weekly_expiry(expiry):
            continue
        days = (expiry.astimezone(UTC).date() - today).days
        if min_days <= days <= max_days:
            candidates.append((abs(days - target_days), days, expiry))
    if not candidates:
        return None
    # Fridays are 7 days apart, so a tie on distance is impossible with integer days;
    # the nearer expiry still wins if a caller passes an even span.
    return min(candidates)[2]
