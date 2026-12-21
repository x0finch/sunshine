"""P1 and P2 with three MA30 legs: the live rule, the fitted scheme 6, and the live rule
with scheme 6's hourly stop and filters. The MA30 leg runs at all 24 check hours, the
measured spread is paid on every leg, and the table shows the median hour.

    uv run --with numpy python research/p1p2_three_ways.py
"""

from __future__ import annotations

import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import ma30_drawdown_check as check
from ma30_drawdown_check import CUT, DAYS, FITTED, LIVE, score
from p1p2_live_swap import fills, friday_spread
from p1p2_replicate import Market, fly, trend

IMPROVED = LIVE | dict(hourly_stop=True, near=0.01, far=0.2, least=0.002)
RULES = {"live": LIVE, "scheme 6": FITTED, "improved": IMPROVED}
PERIODS = {"whole": slice(None), "2020-22": slice(None, CUT), "2023-26": slice(CUT, None)}


def main() -> None:
    check.SPREAD, check.MARKET = check.measure(), Market()
    friday, week = fills(friday_spread(), 1), fills(check.SPREAD, 1)
    butterfly = fly(check.MARKET, DAYS, 0.045, **friday)
    buyer = trend(check.MARKET, DAYS, "EMA", 9, buy=week["buy"])
    jobs = [(r | dict(hour=h, average_hour=h), 1, 0) for r in RULES.values() for h in range(24)]
    with Pool(4) as pool:
        runs = pool.map(check.run, jobs, chunksize=9)
    print("\nmedian hour: a year % / max drawdown %; [at 09:00]")
    print(f"{'':22}" + "".join(f"{p:>32}" for p in PERIODS))
    portfolios = {"alone": 0 * butterfly, "P1": butterfly, "P2": butterfly + 0.2 * buyer}
    for portfolio, rest in portfolios.items():
        for i, name in enumerate(RULES):
            cells = ""
            for cut in PERIODS.values():
                s = np.array([score((r + rest)[cut]) for r in runs[i * 24 : i * 24 + 24]])
                a, d = np.median(s, 0)[:2]
                cells += f"{a:10.1f} /{d:6.1f} [{s[9, 0]:.1f} /{s[9, 1]:6.1f}]"
            print(f"{portfolio:6}{name:14}{cells}")


if __name__ == "__main__":
    main()
