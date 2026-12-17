"""A collar for someone who holds the coin: buy a put, sell a call that pays for it.

The rule here does not call a top. It marks days when the price sits near its highest
level while the rise has slowed, which is when a collar has cost little upside (the
strategy's backtest: seven such spells since 2020, two of them at a cycle high). Everything
is per one coin held. Pure functions and the types they use; nothing here reads the venue.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal
from enum import Enum


class IncompleteHistory(Exception):
    """The daily prices are short or stop early, so no reading exists today."""


class OptionKind(Enum):
    PUT = "PUT"
    CALL = "CALL"


@dataclass(frozen=True, slots=True)
class DailyPrice:
    day: date
    price: Decimal


@dataclass(frozen=True, slots=True)
class OptionContract:
    """Static contract terms, always read from the venue's instrument definition."""

    instrument_id: str
    kind: OptionKind
    strike: Decimal
    expiry: datetime
    multiplier: Decimal


@dataclass(frozen=True, slots=True)
class OptionQuote:
    contract: OptionContract
    bid: Decimal | None
    ask: Decimal | None


@dataclass(frozen=True, slots=True)
class CollarParams:
    # The "highest price" is the highest daily close over this many days.
    high_days: int
    # Near the high: at most this far below it.
    near_high: Decimal
    rise_days: int
    # Slowed: risen less than this over `rise_days`.
    max_rise: Decimal
    min_days: int
    max_days: int
    # How far below the price the put may sit, one offer per level and expiry.
    floors: tuple[Decimal, ...]
    # A listed strike this far from a wanted floor still counts as that floor.
    floor_slack: Decimal


@dataclass(frozen=True, slots=True)
class Mood:
    """The Crypto Fear & Greed index for one day, shown beside the rule, never part of it."""

    day: date
    value: int
    # The publisher's band: "Extreme Fear", "Fear", "Neutral", "Greed", "Extreme Greed".
    label: str


@dataclass(frozen=True, slots=True)
class Reading:
    day: date
    price: Decimal
    high: Decimal
    # Negative: how far the price is below the high.
    from_high: Decimal
    rise: Decimal
    fired: bool


@dataclass(frozen=True, slots=True)
class Collar:
    put: OptionQuote
    call: OptionQuote
    days: int
    # The put and call strikes against the price, e.g. -0.12 and +0.20.
    floor: Decimal
    cap: Decimal
    # Coin received for one coin protected: the call's bid less the put's offer.
    credit: Decimal


def read(
    history: Sequence[DailyPrice], price: Decimal, today: date, params: CollarParams
) -> Reading:
    """Where the price stands against its high and its own recent rise.

    `history` holds completed days only; `price` is the price now.
    """
    past = sorted((p for p in history if p.day < today), key=lambda p: p.day)
    window = [p for p in past if p.day >= today - timedelta(days=params.high_days)]
    earlier = [p for p in past if p.day <= today - timedelta(days=params.rise_days)]
    if not earlier or not window or (today - window[-1].day).days > 2:
        raise IncompleteHistory("daily prices do not reach back far enough or stop early")
    if (today - window[0].day).days < params.high_days // 2:
        raise IncompleteHistory("too little history to call anything a high")
    high = max(price, *(p.price for p in window))
    from_high = price / high - 1
    rise = price / earlier[-1].price - 1
    fired = from_high >= -params.near_high and rise < params.max_rise
    return Reading(today, price, high, from_high, rise, fired)


def offers(
    quotes: Sequence[OptionQuote], price: Decimal, today: date, params: CollarParams
) -> list[Collar]:
    """Every collar that costs nothing: per expiry and floor, the put nearest that floor
    with the highest call whose bid covers the put's offer."""
    by_expiry: dict[date, list[OptionQuote]] = {}
    for quote in quotes:
        days = (quote.contract.expiry.date() - today).days
        if params.min_days <= days <= params.max_days:
            by_expiry.setdefault(quote.contract.expiry.date(), []).append(quote)
    found: dict[tuple[str, str], Collar] = {}
    for expiry in sorted(by_expiry):
        listed = by_expiry[expiry]
        puts = [
            q
            for q in listed
            if q.contract.kind is OptionKind.PUT and q.ask is not None and q.contract.strike < price
        ]
        calls = sorted(
            (
                q
                for q in listed
                if q.contract.kind is OptionKind.CALL
                and q.bid is not None
                and q.contract.strike > price
            ),
            key=lambda q: q.contract.strike,
            reverse=True,
        )
        for floor in params.floors:
            wanted = price * (1 - floor)
            near = [
                q
                for q in puts
                if abs(q.contract.strike / price - (1 - floor)) <= params.floor_slack
            ]
            if not near:
                continue
            put = min(near, key=lambda q: abs(q.contract.strike - wanted))
            assert put.ask is not None
            for call in calls:
                assert call.bid is not None
                if call.bid >= put.ask:
                    key = (put.contract.instrument_id, call.contract.instrument_id)
                    found[key] = Collar(
                        put=put,
                        call=call,
                        days=(expiry - today).days,
                        floor=put.contract.strike / price - 1,
                        cap=call.contract.strike / price - 1,
                        credit=call.bid - put.ask,
                    )
                    break
    return sorted(found.values(), key=lambda c: (c.days, -c.floor))
