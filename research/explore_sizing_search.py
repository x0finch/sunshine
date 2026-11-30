"""Sizing and timing schemes for the SMA-strike rule, tuned on 2019-07..2022-12 only.

Each scheme is a shape f(ctx) >= 0; leverage at an open is k * f(ctx), capped at
`MAX_LEV`. Schemes are compared with constant leverage at the SAME in-sample maximum
drawdown: k is solved so the tuning-period drawdown (taker fills) equals the target.

    uv run python research/explore_sizing_search.py
"""

from __future__ import annotations

import datetime as dt
import math
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import itertools

from explore_sizing_engine import (
    END,
    ONE_DAY,
    START,
    TUNE_END,
    Ctx,
    load_market,
    realized,
    simulate,
)
from service_rule_backtest import hourly_spot

MAX_LEV = 4.0
TARGET_DD = (-20.0, -30.0)

HOURLY = hourly_spot(START, END)


def hourly_rv(day: dt.date, days: int) -> float | None:
    opens = [b[0] for i in range(days, 0, -1) for b in HOURLY.get(day - i * ONE_DAY, [])]
    r = [math.log(b / a) for a, b in itertools.pairwise(opens)]
    return statistics.pstdev(r) * math.sqrt(24 * 365) if len(r) > 12 * days else None


_rv_cache: dict = {}


def rv(ctx: Ctx, n: int, hourly: bool = False) -> float:
    key = (ctx.day, n, hourly)
    if key not in _rv_cache:
        v = hourly_rv(ctx.day, n) if hourly else realized(ctx.market, ctx.day, n)
        _rv_cache[key] = v or ctx.market.atm_iv.get(ctx.day) or 0.6
    return _rv_cache[key]


def iv(ctx: Ctx) -> float:
    return ctx.market.atm_iv.get(ctx.day) or 0.6


def loss15(ctx: Ctx) -> float:
    o, m = ctx.opening, ctx.market
    shocked = ctx.spot * (0.85 if o.put else 1.15)
    return max(m.value(ctx.day, o.expiry, o.strike, o.put, shocked) - ctx.premium, 0.01)


def dd(ctx: Ctx) -> float:
    return ctx.equity / ctx.peak - 1


def sma(ctx: Ctx, n: int) -> float | None:
    xs = [ctx.market.spot.get(ctx.day - i * ONE_DAY) for i in range(n)]
    return statistics.mean(xs) if None not in xs else None


def trend_ok(ctx: Ctx) -> bool:
    # Put side above a 90-day average, call side below it: trading with the longer trend.
    s90 = sma(ctx, 90)
    return s90 is None or ((ctx.spot > s90) == ctx.opening.put)


SHAPES = {
    "constant": lambda c: 1.0,
    "1/rv7": lambda c: 0.6 / rv(c, 7),
    "1/rv14": lambda c: 0.6 / rv(c, 14),
    "1/rv30": lambda c: 0.6 / rv(c, 30),
    "1/rv3 hourly": lambda c: 0.6 / rv(c, 3, True),
    "1/rv7 hourly": lambda c: 0.6 / rv(c, 7, True),
    "1/iv": lambda c: 0.6 / iv(c),
    "1/rv14^2": lambda c: (0.6 / rv(c, 14)) ** 2,
    "1/max(iv,rv14)": lambda c: 0.6 / max(iv(c), rv(c, 14)),
    "iv/rv30 (edge)": lambda c: iv(c) / rv(c, 30),
    "15% move cap (1/loss15)": lambda c: 0.08 / loss15(c),
    "1/(1+sma_gap/5%)": lambda c: 1 / (1 + abs(c.spot / c.opening.sma - 1) / 0.05),
    "premium/distance": lambda c: min(
        2.0, max(0.25, c.premium / max(abs(c.opening.strike / c.spot - 1), 0.002) / 0.5)
    ),
    "dd cut 2x (1+2dd)": lambda c: max(0.25, 1 + 2 * dd(c)),
    "dd cut 4x (1+4dd)": lambda c: max(0.1, 1 + 4 * dd(c)),
    "half after breach": lambda c: 0.5 if c.last_close == "breach" else 1.0,
    "skip day after breach": lambda c: 0.0 if c.last_close == "breach" else 1.0,
    "puts 0.5, calls 1": lambda c: 0.5 if c.opening.put else 1.0,
    "puts 1, calls 0.5": lambda c: 1.0 if c.opening.put else 0.5,
    "90d trend: with 1, against 0.5": lambda c: 1.0 if trend_ok(c) else 0.5,
    "1/rv14 + dd cut 2x": lambda c: 0.6 / rv(c, 14) * max(0.25, 1 + 2 * dd(c)),
    "1/rv14 + half after breach": lambda c: (
        0.6 / rv(c, 14) * (0.5 if c.last_close == "breach" else 1)
    ),
    "1/rv7h + half after breach": lambda c: (
        0.6 / rv(c, 7, True) * (0.5 if c.last_close == "breach" else 1)
    ),
}


def scaled(shape, k):
    return lambda c: min(MAX_LEV, k * shape(c))


def solve_k(market, shape, target_dd, taker=True, start=START, end=TUNE_END):
    lo, hi = 0.05, 8.0
    for _ in range(30):
        mid = (lo + hi) / 2
        r = simulate(market, start, end, scaled(shape, mid), taker)
        lo, hi = (mid, hi) if r["maxdd"] > target_dd else (lo, mid)
    return lo


def line(name, r):
    return (
        f"{name:34} cagr {r['cagr']:6.1f} dd {r['maxdd']:6.1f} worst {r['worst']:6.1f} "
        f"avgL {r['avg_lev']:4.2f} openL {r['avg_open_lev']:4.2f} maxL {r['max_lev']:4.2f}"
    )


def main() -> None:
    market = load_market()
    print(f"In-sample {START}..{TUNE_END}, taker fills, k solved for equal drawdown.")
    for target in TARGET_DD:
        print(f"\n## In-sample max drawdown {target}% (taker)")
        for name, shape in SHAPES.items():
            k = solve_k(market, shape, target)
            ins = simulate(market, START, TUNE_END, scaled(shape, k), True)
            print(line(f"{name} k={k:.2f}", ins))


if __name__ == "__main__":
    main()
