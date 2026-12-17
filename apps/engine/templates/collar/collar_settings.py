"""The collar advisor's settings, as its bundle's `settings.json` gives them."""

from __future__ import annotations

from datetime import time, timedelta
from decimal import Decimal
from typing import Any

from collar_rule import CollarParams

SETTINGS = (
    "family",
    "index_symbol",
    "check_time_utc",
    "delay_mins",
    "catchup_hours",
    "repeat_after_days",
    "high_days",
    "near_high",
    "rise_days",
    "max_rise",
    "expiry_days",
    "floors",
    "floor_slack",
)


def refuse_unknown(names: Any) -> None:
    """An approved setting this strategy does not read would be ignored without a word: a
    misspelt check time would look at another."""
    unknown = sorted(set(names) - set(SETTINGS))
    if unknown:
        raise ValueError(f"unknown settings for the collar advisor: {', '.join(unknown)}")


class Settings:
    def __init__(self, raw: dict[str, Any]) -> None:
        missing = [name for name in SETTINGS if raw.get(name) is None]
        if missing:
            raise ValueError(f"missing settings for the collar advisor: {', '.join(missing)}")
        hours, minutes = str(raw["check_time_utc"]).split(":")
        days = raw["expiry_days"]
        self.family = str(raw["family"])
        self.index_symbol = str(raw["index_symbol"])
        self.check_time = time(int(hours), int(minutes))
        # Wait after the check time before reading the day's data.
        self.delay = timedelta(minutes=float(raw["delay_mins"]))
        self.catchup = timedelta(hours=float(raw["catchup_hours"]))
        # While a signal lasts, say it again only after this long.
        self.repeat_after = timedelta(days=float(raw["repeat_after_days"]))
        self.params = CollarParams(
            high_days=int(raw["high_days"]),
            near_high=Decimal(str(raw["near_high"])),
            rise_days=int(raw["rise_days"]),
            max_rise=Decimal(str(raw["max_rise"])),
            min_days=int(days["min"]),
            max_days=int(days["max"]),
            floors=tuple(Decimal(str(f)) for f in raw["floors"]),
            floor_slack=Decimal(str(raw["floor_slack"])),
        )
