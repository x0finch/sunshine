"""The frozen P2: improved MA30 rule at 09:00, weekend butterfly, trend buyer. OKX's spread.

Prints the result at full and half size, March 2020 replayed with OKX's maintenance margin,
and what one changed setting at a time does. Conclusion and rules:
docs/strategies/p2-portfolio.md.

    uv run --with numpy python research/p2_final.py
"""

from __future__ import annotations

import datetime as dt
import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import p2_account as account
from ma30_drawdown_check import DAYS
from ma_strike_backtest import bs
from p1p2_fetch_candles import ms
from p1p2_replicate import HOUR, YEAR, Market, payoff
from p1p2_three_ways import IMPROVED

FULL, HALF = account.FULL, (0.5, 0.5, 0.1)
JOBS = {
    "full size": (FULL, {}, True),
    "half size": (HALF, {}, True),
    "full, without the trend leg": ((1, 1, 0), {}, False),
    "full, skip beyond 10%": (FULL, dict(far=0.1), False),
    "full, no far filter": (FULL, dict(far=9), False),
    "full, 10-day tenor": (FULL, dict(tenor=(10, 8, 21)), False),
    "full, daily stop": (FULL, dict(hourly_stop=False), False),
    "full, skip within 0.5%": (FULL, dict(near=0.005), False),
    "full, skip within 2%": (FULL, dict(near=0.02), False),
}


def liquidated(m: Market, log) -> float:
    """Share of daily starts where March 2020's path, volatility doubled, takes cash under the
    maintenance margin. Bought options are not counted as collateral; OKX does not say."""
    start = ms(dt.date(2020, 3, 12))
    path = [m.spot[start + i * HOUR] / m.spot[start] for i in range(1, 49)]
    hits = 0
    for at, spot, cash, _equity, held in log[::24]:
        held = list(held)
        for i, move in enumerate(path, 1):
            now, price, need, kept = at + i * HOUR, spot * move, 0.0, []
            for p in held:
                if p["expiry"] <= now:
                    cash += p["qty"] * payoff(p["strike"], p["put"], price)
                    continue
                years, vol = (p["expiry"] - now) / YEAR, min(p["vol"] * 2, 3.0)
                worth = bs(price, p["strike"], years, vol, p["put"]) / price
                need += max(-p["qty"], 0.0) * (0.03 + worth)
                kept.append((p, worth))
            if need and cash < need:
                hits += 1
                break
            held = []
            for p, worth in kept:
                crossed = price <= p["strike"] if p["put"] else price >= p["strike"]
                if p["leg"] == "ma" and crossed:
                    cash += p["qty"] * account.okx(worth, False, False)
                else:
                    held.append(p)
    return hits / len(log[::24])


def job(args):
    scale, change, detailed = args
    log: list | None = [] if detailed else None
    rule = IMPROVED | change
    value = account.run(M, SIGNALS, account.okx, scale=scale, hour=9, rule=rule, log=log)
    if log is None:
        return value, None
    crash = account.replay_crash(M, log)
    return value, (account.inside_the_hour(log), crash, liquidated(M, log))


def main() -> None:
    global M, SIGNALS
    M = Market()
    SIGNALS = account.signals_at(M, 9)
    with Pool(4) as pool:
        runs = pool.map(job, JOBS.values(), chunksize=1)
    print(f"a year % / max drawdown %\n{'':36}2020-02..2022 | 2023..2026-12 | whole")
    for name, (value, detail) in zip(JOBS, runs, strict=True):
        account.show(name, account.result(value))
        if detail:
            (deep, when, _), crash, share = detail
            print(f"    deepest inside an hour {100 * deep:.1f}% at {when}")
            print(f"    March 2020 replayed: worst 5% {np.percentile(crash, 5):.0f}%,", end="")
            print(f" worst {crash.min():.0f}%, {100 * share:.0f}% of starts under margin")
            last = {d.year: i * 24 + 23 for i, d in enumerate(DAYS)}
            ends = np.array([1.0, *(value[i] for i in last.values())])
            gains = zip(last, 100 * (ends[1:] / ends[:-1] - 1), strict=True)
            print("    by year: " + " ".join(f"{y}:{g:+.0f}%" for y, g in gains))


if __name__ == "__main__":
    main()
