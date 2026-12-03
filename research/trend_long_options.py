"""Replication of a published "buy options with the trend" rule on real Deribit data.

    uv run python research/trend_long_options.py

The rule as posted: when the 6-day EMA of BTC crosses above the 60-day EMA and the 30-day
at-the-money implied volatility is under the 38th percentile of its last 365 days, buy the
listed call about 14 days out whose delta is nearest 0.40; on a cross below, the put. Spend
5% of equity on premium, hold to expiry. Claimed: 38 trades in 6.4 years, +667%.

Here: spot and volatility at 09:00 UTC from the cached option trades, the venue's real
listing, expiry settled on the 09:00 price of the expiry day (the venue uses 08:00), fees
of 3 bp of notional capped at 12.5% of the premium, and optionally the measured cost of
buying as a taker.
"""

from __future__ import annotations

import datetime as dt
import itertools
import math
import os
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import service_rule_backtest as rule
from ma_strike_backtest import bs, cdf
from ma_strike_real_iv import implied_vol
from service_rule_backtest import crossing_costs, load_day, with_real_listing

FIRST, END = dt.date(2019, 5, 20), dt.date(2026, 11, 28)
DAY = dt.timedelta(days=1)
FEE, FEE_CAP = 0.0003, 0.125
# A USDC-settled option is priced and paid in dollars, not in the coin.
LINEAR = bool(os.environ.get("BACKTEST_LINEAR"))


def ema(values: list[float], span: int) -> list[float]:
    alpha, out = 2 / (span + 1), [values[0]]
    for value in values[1:]:
        out.append(alpha * value + (1 - alpha) * out[-1])
    return out


def delta(spot: float, strike: float, years: float, iv: float, put: bool) -> float:
    d1 = (math.log(spot / strike) + 0.5 * iv * iv * years) / (iv * math.sqrt(years))
    return cdf(d1) - 1 if put else cdf(d1)


def load(horizon_days: int = 28):
    """Days with the real listing out to `horizon_days`."""
    rule.GRID_DAYS = horizon_days
    data = {}
    for i in range((END - FIRST).days + 1):
        day = FIRST + i * DAY
        loaded = load_day(day) or data.get(day - DAY)
        if loaded:
            data[day] = loaded
    return with_real_listing(data)


def trend(data, fast: int, slow: int) -> dict[dt.date, bool]:
    """Whether the fast EMA is above the slow one, by day."""
    days = sorted(data)
    spot = [data[d][0] for d in days]
    return {d: a > b for d, a, b in zip(days, ema(spot, fast), ema(spot, slow), strict=True)}


def signals(data, fast: int, slow: int, rank_below: float | None, window: int = 365):
    """(day, wants a put) for every cross that passes the volatility filter."""
    days = sorted(data)
    spot = [data[d][0] for d in days]
    quick, slack = ema(spot, fast), ema(spot, slow)
    vols: list[float] = []
    for d in days:
        seen = [v for put in (True, False) if (v := implied_vol(data[d][1], 30, data[d][0], put))]
        # A day with no usable trade keeps the last known volatility.
        vols.append(statistics.mean(seen) if seen else (vols[-1] if vols else 0.0))
    out = []
    for i in range(window, len(days)):
        was, now = quick[i - 1] > slack[i - 1], quick[i] > slack[i]
        if was == now:
            continue
        past = vols[i - window : i]
        rank = sum(v < vols[i] for v in past) / len(past)
        if rank_below is None or rank < rank_below:
            out.append((days[i], not now))
    return out


def pick(data, day: dt.date, put: bool, tenor: int, target_delta: float):
    """The listed contract nearest the wanted tenor and delta: (expiry, strike, iv)."""
    spot, _surface, _quotes, listed = data[day]
    near, far = (8, 21) if tenor <= 14 else (round(tenor * 0.6), round(tenor * 1.5))
    expiries = {e for (e, _k, p) in listed if p == put and near <= (e - day).days <= far}
    if not expiries:
        return None
    expiry = min(expiries, key=lambda e: (abs((e - day).days - tenor), e))
    years = (expiry - day).days / 365
    best = None
    for (e, strike, p), ivs in listed.items():
        if e != expiry or p != put:
            continue
        gap = abs(abs(delta(spot, strike, years, ivs[0], put)) - target_delta)
        if best is None or gap < best[0]:
            best = (gap, strike, ivs[0])
    return (expiry, best[1], best[2]) if best else None


def run(data, entries, budget=0.05, tenor=14, target=0.40, costs=None, start=None, renew=None):
    """`renew` maps a day to whether the trend is up: an option that expires while the
    trend still points its way is replaced the same day."""
    equity, trades, marks, open_ = 1.0, [], [], []
    todo = {day: put for day, put in entries if start is None or day >= start}
    first = min(todo) if todo else None
    for day in sorted(d for d in data if first and d >= first):
        spot = data[day][0]
        for position in [p for p in open_ if p["expiry"] <= day]:
            open_.remove(position)
            put, strike = position["put"], position["strike"]
            payoff = max(strike - spot, 0) if put else max(spot - strike, 0)
            payoff /= 1 if LINEAR else spot
            equity += position["qty"] * payoff
            trades.append((position["day"], put, position["paid"], position["qty"] * payoff))
            if renew is not None and renew.get(day) == (not put) and day not in todo:
                todo[day] = put
        if day in todo and (chosen := pick(data, day, todo[day], tenor, target)):
            expiry, strike, iv = chosen
            scale = 1 if LINEAR else spot
            price = bs(spot, strike, (expiry - day).days / 365, iv, todo[day]) / scale
            price *= 1 + (costs[day][1] if costs and day in costs else 0.0)
            unit = price + min(FEE * (spot if LINEAR else 1), FEE_CAP * price)
            paid = budget * equity
            equity -= paid
            open_.append(dict(day=day, put=todo[day], strike=strike, expiry=expiry,
                              qty=paid / unit, paid=paid))  # fmt: skip
        held = 0.0
        for p in open_:
            left = (p["expiry"] - day).days
            iv = implied_vol(data[day][1], left, p["strike"], p["put"]) or 0.5
            worth = bs(spot, p["strike"], left / 365, iv, p["put"])
            held += p["qty"] * worth / (1 if LINEAR else spot)
        marks.append((day, equity + held))
    return trades, marks


def describe(name: str, trades, marks) -> None:
    if not trades:
        print(f"{name:44} no trades")
        return
    years = (marks[-1][0] - marks[0][0]).days / 365
    peak, drawdown = 0.0, 0.0
    for _day, value in marks:
        peak = max(peak, value)
        drawdown = min(drawdown, value / peak - 1)
    returns = [got / paid - 1 for _d, _p, paid, got in trades]
    wins = sum(r > 0 for r in returns)
    best = sorted(returns, reverse=True)
    spread = statistics.stdev(returns) if len(returns) > 1 else 0.0
    t = statistics.mean(returns) / (spread / math.sqrt(len(returns))) if spread else 0.0
    end = marks[-1][1]
    print(
        f"{name:44} trades {len(trades):3} won {wins / len(trades):4.0%} "
        f"growth x{end:5.2f} a year {(end ** (1 / years) - 1) * 100:+6.1f}% "
        f"drawdown {drawdown * 100:6.1f}% mean return a trade {statistics.mean(returns):+.2f} "
        f"t {t:+.1f} best three {[round(x, 1) for x in best[:3]]}"
    )


def main() -> None:
    data = load()
    costs = crossing_costs(FIRST, END)
    posted = signals(data, 6, 60, 0.38)
    print("## The rule as posted")
    describe("filled at mark", *run(data, posted))
    trades, marks = run(data, posted, costs=costs)
    describe("filled as a taker", trades, marks)
    for day, put, paid, got in trades:
        print(
            f"   {day} {'put ' if put else 'call'} paid {paid:.4f} got {got:.4f} "
            f"({got / paid - 1:+.1f}x)"
        )
    without = sorted(trades, key=lambda x: x[3] / x[2])[:-3]
    print("   mean return a trade without the best three:",
          round(statistics.mean(g / p - 1 for _d, _s, p, g in without), 2))  # fmt: skip
    print("\n## By half (filled as a taker)")
    middle = dt.date(2023, 9, 1)
    describe(
        "first half, to 2023-08", *run(data, [e for e in posted if e[0] < middle], costs=costs)
    )
    describe(
        "second half, from 2023-09", *run(data, [e for e in posted if e[0] >= middle], costs=costs)
    )
    print("\n## Calls only, puts only, no volatility filter (taker)")
    describe("calls only", *run(data, [e for e in posted if not e[1]], costs=costs))
    describe("puts only", *run(data, [e for e in posted if e[1]], costs=costs))
    describe("no volatility filter", *run(data, signals(data, 6, 60, None), costs=costs))
    print("\n## Neighbouring settings (taker): fast EMA, slow EMA, volatility rank")
    for fast, slow, rank in itertools.product((4, 6, 8, 10), (40, 60, 80), (0.25, 0.38, 0.50)):
        describe(f"EMA {fast}/{slow}, rank under {rank:.0%}",
                 *run(data, signals(data, fast, slow, rank), costs=costs))  # fmt: skip
    print("\n## Other deltas and tenors (taker)")
    for target, tenor in itertools.product((0.25, 0.40, 0.50), (7, 14, 21)):
        describe(
            f"delta {target}, tenor {tenor}",
            *run(data, posted, tenor=tenor, target=target, costs=costs),
        )


if __name__ == "__main__":
    main()
