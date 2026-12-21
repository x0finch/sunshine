"""Does an hourly stop buy back at the bottom of a panic? For the live rule and for it with
scheme 6's features: how often spot is back on the safe side of the strike after a stop,
and what the result looks like when stops fill far above the mid price. All 24 hours.

Result: false alarms are common. Spot is back on the safe side a day later after 34-37% of
hourly stops against 23-24% of daily ones, and hourly checks stop out about 40-50% more
often. With the filters the hourly stop still halves the drawdown, even with stops filled
10% over mid, but it gives up return since 2023.

    uv run --with numpy python research/ma30_stop_whipsaw.py
"""

from __future__ import annotations

import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import ma30_drawdown_check as check
from ma30_drawdown_check import CUT, DAYS, LIVE, score
from p1p2_replicate import HOUR, Market, ma30

FILTERS = dict(near=0.01, far=0.2, least=0.002)
RULES = {
    "live, daily stop": {},
    "live, hourly stop": dict(hourly_stop=True),
    "filters, daily stop": FILTERS,
    "filters, hourly stop": FILTERS | dict(hourly_stop=True),
}


def run(job):
    extra, hour, worse = job
    m, stops = check.MARKET, []
    # A buy-back's fill is the only `buy`, so the markup lands on stops alone.
    rule = LIVE | dict(hour=hour, average_hour=hour) | extra
    returns = ma30(m, DAYS, **rule, buy=lambda p: p * (1 + worse), stops=stops)

    def safe(at, strike, put):
        spot = m.spot.get(at)
        return spot is not None and (spot > strike if put else spot < strike)

    back = []
    for at, strike, put, expiry in stops:
        next_check = at + 24 * HOUR
        ended = m.settle(expiry, m.spot.get(expiry, strike))
        back.append((safe(next_check, strike, put), ended > strike if put else ended < strike))
    return score(returns), score(returns[:CUT]), score(returns[CUT:]), len(stops), np.mean(back, 0)


def main() -> None:
    check.MARKET = Market()
    jobs = [(x, h, w) for x in RULES.values() for w in (0.02, 0.1, 0.2) for h in range(24)]
    with Pool(4) as pool:
        out = iter(pool.map(run, jobs, chunksize=12))
    print("medians over 24 hours: a year % / max drawdown %")
    for name in RULES:
        for worse in (0.02, 0.1, 0.2):
            rows = [next(out) for _ in range(24)]
            whole, early, late = (np.median([r[i] for r in rows], 0) for i in range(3))
            stops = np.median([r[3] for r in rows])
            back = np.mean([r[4] for r in rows], 0) * 100
            parts = {"whole": whole, "2020-22": early, "2023-26": late}
            cells = " | ".join(f"{n} {x[0]:5.1f} /{x[1]:6.1f}" for n, x in parts.items())
            print(f"{name:22} stops {worse:3.0%} over | {cells} | {stops:.0f} stops, safe again")
            print(f"{'':22} a day later {back[0]:.0f}%, at expiry {back[1]:.0f}%")


if __name__ == "__main__":
    main()
