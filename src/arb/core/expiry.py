from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, date, datetime


def select_expiry(
    today: date,
    available: Iterable[datetime],
    min_days: int,
    max_days: int,
    target_days: int,
) -> datetime | None:
    """Pick the listed expiry whose distance in days is closest to the target tenor."""
    candidates = []
    for expiry in set(available):
        days = (expiry.astimezone(UTC).date() - today).days
        if min_days <= days <= max_days:
            candidates.append((abs(days - target_days), days, expiry))
    if not candidates:
        return None
    # On a tie the nearer expiry wins: less time exposed for the same distance.
    return min(candidates)[2]
