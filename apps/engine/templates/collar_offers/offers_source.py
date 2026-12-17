"""Lists the collars that cost nothing for a holder of BTC right now, as a data source. It only
reads and reports: a data source has no way to place an order, and this one sends no notice.

The bundle is all its code. It imports nothing of the service but the platform interface
(`sunshine`).

It reads when it starts and each time its report is asked for (its manifest gives
`run.max_age_secs` only: opening the dashboard with an older report asks). A read takes the
index, four years of its daily closes, the option chain and the Crypto Fear & Greed index, and
returns every collar that costs nothing (a put bought at the offer and the highest call of the
same expiry whose bid pays for it), whatever the signal says. The signal is a price near its
four-year high whose rise has slowed; it is not a top signal, and the mood index is shown,
never used.
"""

from __future__ import annotations

import logging
import os
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any

import httpx

import offers_words as words
from offers_market import OkxError, Reads
from offers_rule import CollarParams, DailyPrice, IncompleteHistory, Mood, offers, read

log = logging.getLogger(__name__)

SETTINGS = (
    "family",
    "index_symbol",
    "high_days",
    "near_high",
    "rise_days",
    "max_rise",
    "expiry_days",
    "floors",
    "floor_slack",
)
# A top-up re-reads this many days it already has, so a late-arriving close is not missed.
TOP_UP_OVERLAP_DAYS = 2
# ArithmeticError: a number the venue sent that is not one (decimal.InvalidOperation).
DATA_ERRORS = (
    IncompleteHistory,
    httpx.HTTPError,
    OkxError,
    LookupError,
    ValueError,
    TypeError,
    ArithmeticError,
)


def _params(raw: dict[str, Any]) -> CollarParams:
    # An approved setting it does not read would be ignored without a word.
    unknown = sorted(set(raw) - set(SETTINGS))
    if unknown:
        raise ValueError(f"unknown settings for the collar list: {', '.join(unknown)}")
    missing = [name for name in SETTINGS if raw.get(name) is None]
    if missing:
        raise ValueError(f"missing settings for the collar list: {', '.join(missing)}")
    days = raw["expiry_days"]
    return CollarParams(
        high_days=int(raw["high_days"]),
        near_high=Decimal(str(raw["near_high"])),
        rise_days=int(raw["rise_days"]),
        max_rise=Decimal(str(raw["max_rise"])),
        min_days=int(days["min"]),
        max_days=int(days["max"]),
        floors=tuple(Decimal(str(f)) for f in raw["floors"]),
        floor_slack=Decimal(str(raw["floor_slack"])),
    )


class CollarOffers:
    """The bundle's `settings.json`, the values the collar advisor's template explains:
    `family` and `index_symbol`; `high_days`, `near_high`, `rise_days` and `max_rise` (the
    signal shown beside the list); `expiry_days` ({min, max}), `floors` and `floor_slack` (which
    collars are listed)."""

    INTERFACE_VERSION = 3

    # Replaced by the tests only.
    @staticmethod
    def wall_clock() -> datetime:
        return datetime.now(UTC)

    def __init__(self, settings: dict[str, Any]) -> None:
        self._params = _params(settings)
        self._family = str(settings["family"])
        self._index = str(settings["index_symbol"])
        self._reads = Reads(os.environ.get("ARB_ENV", "demo") != "live")
        # The full history takes many requests, so it is read once and then topped up with
        # the days that have ended since. The price and the chain are read fresh every time.
        self._closes: tuple[date, dict[date, DailyPrice]] | None = None

    def read(self) -> dict[str, Any]:
        now = self.wall_clock()
        day = now.astimezone(UTC).date()
        params = self._params
        try:
            closes = self._history_for(day)
            price = self._reads.index_price(self._index)
            reading = read(closes, price, day, params)
            found = offers(self._reads.option_chain(self._family), price, day, params)
        except DATA_ERRORS as exc:
            log.warning(f"collar list: not read ({type(exc).__name__})")
            return words.unavailable()
        try:
            mood: Mood | None = self._reads.fear_greed()
        except DATA_ERRORS as exc:
            # The index is for display; the list does not need it.
            log.warning(f"collar list: no mood index ({type(exc).__name__})")
            mood = None
        return words.report(reading, mood, found, params, now)

    def _history_for(self, day: date) -> list[DailyPrice]:
        days = self._params.high_days
        if self._closes is None:
            known = {p.day: p for p in self._reads.daily_index_closes(self._index, days)}
        elif self._closes[0] == day:
            return list(self._closes[1].values())
        else:
            known = dict(self._closes[1])
            top_up = (day - max(known)).days + TOP_UP_OVERLAP_DAYS
            known.update((p.day, p) for p in self._reads.daily_index_closes(self._index, top_up))
            for old in [d for d in known if d < day - timedelta(days=days)]:
                del known[old]
        self._closes = (day, known)
        return list(known.values())
