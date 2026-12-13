"""The daily rule: which option to sell, how many, and when to buy it back. Pure functions.

Sell the option struck nearest the moving average of the index, on the side spot is not on:
a put when spot is above the average, a call when below. Hold it to expiry unless spot
crosses its strike; then buy it back.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from enum import StrEnum


class OptionKind(StrEnum):
    PUT = "P"
    CALL = "C"


@dataclass(frozen=True, slots=True)
class OptionContract:
    """Contract terms, always from the venue's instrument definition."""

    instrument_id: str
    kind: OptionKind
    strike: Decimal
    expiry: datetime
    multiplier: Decimal
    lot_size: Decimal
    min_quantity: Decimal
    price_tick: Decimal


@dataclass(frozen=True, slots=True)
class OptionQuote:
    contract: OptionContract
    bid: Decimal | None
    ask: Decimal | None
    delta: Decimal | None
    mark: Decimal | None


@dataclass(frozen=True, slots=True)
class Position:
    """Net position in one contract; `contracts` is negative when short."""

    contract: OptionContract
    contracts: Decimal


@dataclass(frozen=True, slots=True)
class DailyPrice:
    day: date
    price: Decimal


@dataclass(frozen=True, slots=True)
class Params:
    ma_window: int
    min_days: int
    max_days: int
    target_days: int
    leverage: Decimal
    max_spread_ratio: Decimal


@dataclass(frozen=True, slots=True)
class Signal:
    price: Decimal
    moving_average: Decimal
    target: OptionKind


class IncompleteHistory(Exception):
    """The moving-average window is short or has a gap, so no signal exists today."""


def compute_signal(history: Sequence[DailyPrice], today: date, window: int) -> Signal:
    """The average of the `window` daily prices ending today, inclusive, and today's price."""
    by_day = {p.day: p.price for p in history}
    days = [today - timedelta(days=i) for i in range(window)]
    missing = [d for d in days if d not in by_day]
    if missing:
        raise IncompleteHistory(f"missing {len(missing)} of {window} days, e.g. {missing[0]}")
    average = sum((by_day[d] for d in days), Decimal(0)) / window
    price = by_day[today]
    # Equality counts as "not above": sell calls.
    target = OptionKind.PUT if price > average else OptionKind.CALL
    return Signal(price, average, target)


def select_expiry(
    today: date, available: Iterable[datetime], min_days: int, max_days: int, target_days: int
) -> datetime | None:
    """The listed expiry whose distance in days is closest to the target tenor."""
    candidates = []
    for expiry in set(available):
        days = (expiry.astimezone(UTC).date() - today).days
        if min_days <= days <= max_days:
            candidates.append((abs(days - target_days), days, expiry))
    if not candidates:
        return None
    # On a tie the nearer expiry wins: less time exposed for the same distance.
    return min(candidates)[2]


def is_out_of_the_money(kind: OptionKind, strike: Decimal, spot: Decimal) -> bool:
    return strike < spot if kind is OptionKind.PUT else strike > spot


def _tradable(quote: OptionQuote, max_spread_ratio: Decimal) -> bool:
    if quote.bid is None or quote.ask is None or quote.bid <= 0 or quote.ask < quote.bid:
        return False
    mid = (quote.bid + quote.ask) / 2
    return (quote.ask - quote.bid) / mid <= max_spread_ratio


def select_contract(
    quotes: Iterable[OptionQuote],
    expiry: datetime,
    kind: OptionKind,
    target_strike: Decimal,
    spot: Decimal,
    max_spread_ratio: Decimal,
) -> OptionQuote | None:
    """The listed strike closest to the target that is out of the money and quoted.

    The target is the moving average, which is rarely a listed strike. Staying out of the
    money matters when spot sits right at the average: the nearest strike could otherwise
    land on the wrong side and be breached from the first minute.
    """
    usable = [
        q
        for q in quotes
        if q.contract.expiry == expiry
        and q.contract.kind is kind
        and is_out_of_the_money(kind, q.contract.strike, spot)
        and _tradable(q, max_spread_ratio)
    ]
    if not usable:
        return None
    return min(usable, key=lambda q: (abs(q.contract.strike - target_strike), q.contract.strike))


def contracts_for_equity(equity: Decimal, leverage: Decimal, contract: OptionContract) -> Decimal:
    """Contracts whose notional (in coin) does not exceed equity * leverage; 0 when equity
    cannot cover the venue's minimum order."""
    if equity <= 0:
        return Decimal(0)
    lots = (equity * leverage / contract.multiplier / contract.lot_size).to_integral_value(
        rounding=ROUND_DOWN
    )
    contracts = lots * contract.lot_size
    return contracts if contracts >= contract.min_quantity else Decimal(0)


class Action(StrEnum):
    HOLD = "HOLD"
    AWAIT_SETTLEMENT = "AWAIT_SETTLEMENT"
    CLOSE = "CLOSE"
    OPEN = "OPEN"
    SKIP = "SKIP"


@dataclass(frozen=True, slots=True)
class Decision:
    day: date
    action: Action
    reason: str
    signal: Signal | None = None
    contract: OptionContract | None = None
    contracts: Decimal = Decimal(0)
    delta: Decimal | None = None
    alert: bool = False


def decide(
    today: date,
    history: Sequence[DailyPrice],
    position: Position | None,
    quotes: Sequence[OptionQuote],
    equity: Decimal,
    params: Params,
) -> Decision:
    """One pass of the daily rule. Called again after a close or settlement confirms flat."""
    try:
        signal = compute_signal(history, today, params.ma_window)
    except IncompleteHistory as exc:
        return Decision(today, Action.SKIP, f"index history incomplete: {exc}", alert=True)

    if position is not None and position.contracts != 0:
        held = position.contract
        if held.expiry.astimezone(UTC).date() <= today:
            return Decision(today, Action.AWAIT_SETTLEMENT, "position settles today", signal, held)
        # The held strike is the average as it stood at entry, so the test is against that
        # strike and not against today's average.
        if not is_out_of_the_money(held.kind, held.strike, signal.price):
            return Decision(
                today,
                Action.CLOSE,
                f"spot {signal.price} crossed strike {held.strike}",
                signal,
                held,
                abs(position.contracts),
            )
        return Decision(today, Action.HOLD, "strike not breached", signal, held)

    expiry = select_expiry(
        today,
        (q.contract.expiry for q in quotes),
        params.min_days,
        params.max_days,
        params.target_days,
    )
    if expiry is None:
        return Decision(today, Action.SKIP, "no listed expiry in range", signal, alert=True)
    quote = select_contract(
        quotes, expiry, signal.target, signal.moving_average, signal.price, params.max_spread_ratio
    )
    if quote is None:
        return Decision(today, Action.SKIP, "no quoted out-of-the-money strike", signal, alert=True)
    contracts = contracts_for_equity(equity, params.leverage, quote.contract)
    if contracts == 0:
        return Decision(
            today, Action.SKIP, "equity below one minimum order", signal, quote.contract, alert=True
        )
    return Decision(
        today,
        Action.OPEN,
        f"strike {quote.contract.strike} nearest to average",
        signal,
        quote.contract,
        contracts,
        quote.delta,
    )
