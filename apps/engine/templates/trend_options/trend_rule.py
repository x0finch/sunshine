"""A trend rule that buys options. Advice only: nothing here can place an order.

When the fast average of the daily price crosses the slow one, and options are cheap
against their own last year, buy the option with the wanted delta about two weeks out: a
call on a cross up, a put on a cross down. Hold to expiry. Pure functions.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from enum import StrEnum

# A rank from too few past values is not a rank.
MIN_RANK_COVERAGE = 0.8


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
class DailyPrice:
    day: date
    price: Decimal


class IncompleteHistory(Exception):
    """A history is short or has a gap, so no verdict exists today. Its text is read by the
    human, in the day's failure notice."""


@dataclass(frozen=True, slots=True)
class TrendParams:
    fast_days: int
    slow_days: int
    # Daily prices needed before the slow average has forgotten where it started.
    history_days: int
    rank_window_days: int
    # Buy only when today's volatility is below this share of the window's values.
    max_rank: float
    min_days: int
    max_days: int
    target_days: int
    target_delta: Decimal
    # Share of equity spent on premium per signal.
    budget: Decimal


class Verdict(StrEnum):
    QUIET = "QUIET"
    BUY = "BUY"
    TOO_DEAR = "TOO_DEAR"


@dataclass(frozen=True, slots=True)
class TrendSignal:
    day: date
    verdict: Verdict
    kind: OptionKind | None
    price: Decimal
    fast: float
    slow: float
    volatility: float
    rank: float


def ema(values: Sequence[float], span: int) -> list[float]:
    alpha = 2 / (span + 1)
    out = [values[0]]
    for value in values[1:]:
        out.append(alpha * value + (1 - alpha) * out[-1])
    return out


def volatility_rank(past: Sequence[float], today: float) -> float:
    """Share of past values below today's: 0 is the cheapest of the window."""
    return sum(value < today for value in past) / len(past)


def evaluate(
    prices: Sequence[DailyPrice],
    volatility: Mapping[date, float],
    today: date,
    params: TrendParams,
) -> TrendSignal:
    """Today's verdict from daily prices and a daily volatility index, both ending today."""
    by_day = {p.day: p.price for p in prices}
    days = [today - timedelta(days=i) for i in range(params.history_days - 1, -1, -1)]
    missing = [d for d in days if d not in by_day]
    if missing:
        raise IncompleteHistory(f"指数日线 {len(days)} 天里缺 {len(missing)} 天，例如 {missing[0]}")
    series = [float(by_day[d]) for d in days]
    fast, slow = ema(series, params.fast_days), ema(series, params.slow_days)
    was_up, is_up = fast[-2] > slow[-2], fast[-1] > slow[-1]

    current = volatility.get(today)
    window = [today - timedelta(days=i) for i in range(1, params.rank_window_days + 1)]
    past = [volatility[d] for d in window if d in volatility]
    if current is None or len(past) < params.rank_window_days * MIN_RANK_COVERAGE:
        raise IncompleteHistory(
            f"波动率历史 {params.rank_window_days} 天里只有 {len(past)} 天"
            + ("" if current is not None else "，今天的也没有")
        )
    rank = volatility_rank(past, current)

    if was_up == is_up:
        verdict, kind = Verdict.QUIET, None
    else:
        kind = OptionKind.CALL if is_up else OptionKind.PUT
        verdict = Verdict.BUY if rank < params.max_rank else Verdict.TOO_DEAR
    return TrendSignal(today, verdict, kind, by_day[today], fast[-1], slow[-1], current, rank)


def choose(
    quotes: Sequence[OptionQuote], today: date, kind: OptionKind, params: TrendParams
) -> OptionQuote | None:
    """The offered option of `kind` nearest the wanted expiry, then the wanted delta."""
    usable = [
        q
        for q in quotes
        if q.contract.kind is kind
        and q.delta is not None
        and q.ask is not None
        and q.ask > 0
        and params.min_days <= _days_out(q.contract, today) <= params.max_days
    ]
    if not usable:
        return None
    expiry = min(
        {q.contract.expiry for q in usable},
        key=lambda e: (abs((e.astimezone(UTC).date() - today).days - params.target_days), e),
    )
    return min(
        (q for q in usable if q.contract.expiry == expiry),
        key=lambda q: (abs(abs(q.delta or Decimal(0)) - params.target_delta), q.contract.strike),
    )


def _days_out(contract: OptionContract, today: date) -> int:
    return (contract.expiry.astimezone(UTC).date() - today).days


def premium_per_contract(ask: Decimal, contract: OptionContract) -> Decimal:
    """Cost of one contract in coin: the price is quoted per coin of notional."""
    return ask * contract.multiplier


def contracts_for_budget(budget: Decimal, ask: Decimal, contract: OptionContract) -> Decimal:
    """Whole lots whose premium fits in `budget` (coin); zero below the venue minimum."""
    each = premium_per_contract(ask, contract)
    if budget <= 0 or each <= 0:
        return Decimal(0)
    lots = (budget / each / contract.lot_size).to_integral_value(rounding=ROUND_DOWN)
    contracts = lots * contract.lot_size
    return contracts if contracts >= contract.min_quantity else Decimal(0)
