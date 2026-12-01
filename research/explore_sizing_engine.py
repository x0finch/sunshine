"""Replay of the SMA-strike rule with a leverage that may change from one open to the next.

The contract choice is the service's own `decide`, run once per day while flat and cached
(it does not depend on size). Closing follows the same rule as `decide`: settle at
expiry, buy back when spot has crossed the held strike at the 09:00 check. Every open
is sized at `leverage(ctx) * equity` BTC of notional; a leverage of 0 sits the day out
and the rule looks again the next day.

    uv run python research/explore_sizing_engine.py      # reproduces the baseline
"""

from __future__ import annotations

import datetime as dt
import math
import pathlib
import pickle
import statistics
import sys
from dataclasses import dataclass, field
from decimal import ROUND_DOWN, Decimal

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import bs
from ma_strike_real_iv import implied_vol
from service_rule_backtest import (
    FEE,
    crossing_costs,
    load_day,
    params,
    with_real_listing,
)

from arb.core.decision import Action, decide
from arb.core.types import DailyPrice, OptionKind

HERE = pathlib.Path(__file__).parent
STORE = HERE / ".cache" / "explore_sizing"
FIRST, START, END = dt.date(2019, 5, 20), dt.date(2019, 7, 1), dt.date(2026, 11, 28)
TUNE_END, TEST_START = dt.date(2022, 12, 31), dt.date(2023, 1, 1)
ONE_DAY = dt.timedelta(days=1)


@dataclass(frozen=True)
class Opening:
    """What the rule would open on a flat day: (expiry, strike, put) and context."""

    expiry: dt.date
    strike: float
    put: bool
    sma: float


@dataclass
class Market:
    spot: dict[dt.date, float]
    surface: dict[dt.date, dict]
    opening: dict[dt.date, Opening | None]
    atm_iv: dict[dt.date, float | None]
    crossing: dict[dt.date, tuple[float, float]]
    _values: dict = field(default_factory=dict)

    def value(self, day: dt.date, expiry: dt.date, strike: float, put: bool, spot=None) -> float:
        """Option value in BTC per 1 BTC notional, at that day's surface."""
        own = spot is None
        key = (day, expiry, strike, put)
        if own and key in self._values:
            return self._values[key]
        s = self.spot[day] if own else spot
        left = (expiry - day).days
        iv = implied_vol(self.surface[day], left, strike, put) if left > 0 else 0.0
        v = bs(s, strike, max(left, 0) / 365, iv or 0.5, put) / s
        if own:
            self._values[key] = v
        return v


def load_market() -> Market:
    path = STORE / "market.pkl"
    if path.exists():
        spot, surface, raw, atm, crossing = pickle.loads(path.read_bytes())
        opening = {d: Opening(*o) if o else None for d, o in raw.items()}
        return Market(spot, surface, opening, atm, crossing)
    STORE.mkdir(parents=True, exist_ok=True)
    traded = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + dt.timedelta(days=i)
        loaded = load_day(day) or traded.get(day - ONE_DAY)
        if loaded:
            traded[day] = loaded
    listed = with_real_listing(traded)
    spot = {d: v[0] for d, v in listed.items()}
    surface = {d: v[1] for d, v in listed.items()}
    opening: dict[dt.date, Opening | None] = {}
    history: list[DailyPrice] = []
    p = params(8, 21, 14, "1.0")
    for day in sorted(listed):
        s, _surf, quotes, _ = listed[day]
        history = [*history[-40:], DailyPrice(day, Decimal(str(s)))]
        d = decide(day, history, None, quotes, Decimal(100), p)
        if d.action is Action.OPEN:
            c = d.contract
            opening[day] = Opening(
                c.expiry.date(),
                float(c.strike),
                c.kind is OptionKind.PUT,
                float(d.signal.moving_average),
            )
        else:
            opening[day] = None
    atm = {d: implied_vol(surface[d], 14, spot[d], True) for d in spot}
    market = Market(spot, surface, opening, atm, crossing_costs(FIRST, END))
    raw = {d: (o.expiry, o.strike, o.put, o.sma) if o else None for d, o in opening.items()}
    path.write_bytes(pickle.dumps((spot, surface, raw, atm, market.crossing)))
    return market


@dataclass
class Ctx:
    """What a sizing rule may look at when the rule is about to open (all known at 09:00)."""

    day: dt.date
    spot: float
    opening: Opening
    premium: float  # BTC per 1 BTC notional, at mark
    equity: float
    peak: float
    market: Market
    last_close: str | None  # "breach" / "expiry" / None


def simulate(market: Market, start, end, leverage, taker=False, lots=False, trace=None):
    """`leverage(ctx) -> float`. `lots` floors size to 0.1 BTC as the service does."""
    equity, peak, mark, prev = 1.0, 1.0, 1.0, 1.0
    max_dd, worst = 0.0, 0.0
    held = None  # (expiry, strike, put, qty)
    lev_days, lev_opens, last_close = [], [], None
    opens = breaches = 0
    marks: list[tuple[dt.date, float]] = []
    day = start
    while day <= end:
        spot = market.spot[day]
        sell = 1 + market.crossing[day][0] if taker and day in market.crossing else 1.0
        buy = 1 + market.crossing[day][1] if taker and day in market.crossing else 1.0
        if held:
            expiry, strike, put, qty = held
            if expiry <= day:
                equity -= qty * market.value(day, expiry, strike, put)
                held, last_close = None, "expiry"
            elif (strike >= spot) if put else (strike <= spot):
                equity -= qty * market.value(day, expiry, strike, put) * buy + qty * FEE
                held, last_close, breaches = None, "breach", breaches + 1
        if held is None and day < end and (o := market.opening.get(day)):
            premium = market.value(day, o.expiry, o.strike, o.put)
            ctx = Ctx(day, spot, o, premium, equity, peak, market, last_close)
            lev = max(0.0, leverage(ctx))
            qty = equity * lev
            if lots:
                qty = float((Decimal(str(qty)) / Decimal("0.1")).to_integral_value(ROUND_DOWN)) / 10
            if qty > 0:
                held = (o.expiry, o.strike, o.put, qty)
                equity += qty * premium * sell - qty * FEE
                lev_opens.append(lev)
                opens += 1
        mark = equity - (held[3] * market.value(day, *held[:3]) if held else 0.0)
        lev_days.append(held[3] / mark if held else 0.0)
        peak = max(peak, mark)
        max_dd = min(max_dd, mark / peak - 1)
        worst = min(worst, mark / prev - 1)
        prev = mark
        marks.append((day, mark))
        if trace is not None:
            trace.append((day, spot, mark, held))
        day += ONE_DAY
    years = (end - start).days / 365
    return {
        "cagr": (mark ** (1 / years) - 1) * 100,
        "maxdd": max_dd * 100,
        "worst": worst * 100,
        "avg_lev": statistics.mean(lev_days),
        "avg_open_lev": statistics.mean(lev_opens) if lev_opens else 0.0,
        "max_lev": max(lev_days),
        "growth": mark,
        "opens": opens,
        "breaches": breaches,
        "marks": marks,
    }


def by_year(marks) -> dict[int, float]:
    out, last = {}, 1.0
    for year in sorted({d.year for d, _ in marks}):
        end = [m for d, m in marks if d.year == year][-1]
        out[year] = (end / last - 1) * 100
        last = end
    return out


def realized(market: Market, day: dt.date, n: int) -> float | None:
    r = []
    for i in range(n):
        a, b = market.spot.get(day - i * ONE_DAY), market.spot.get(day - (i + 1) * ONE_DAY)
        if a and b:
            r.append(math.log(a / b))
    return statistics.pstdev(r) * math.sqrt(365) if len(r) > n // 2 else None


def constant(lev: float):
    return lambda ctx: lev


def fmt(name, r):
    return (
        f"{name:44} cagr {r['cagr']:6.1f}  dd {r['maxdd']:6.1f}  worst {r['worst']:6.1f}  "
        f"avgL {r['avg_lev']:4.2f} openL {r['avg_open_lev']:4.2f} maxL {r['max_lev']:4.2f}"
    )


def main() -> None:
    market = load_market()
    for lev in (1.0, 1.5, 2.0):
        for taker in (False, True):
            for lots in (True, False):
                r = simulate(market, START, END, constant(lev), taker, lots)
                print(fmt(f"{lev}x taker={taker} lots={lots}", r))


if __name__ == "__main__":
    main()
