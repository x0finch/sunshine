"""Two diagnostics behind the `explore_others_research` results.

1. The volatility risk premium per year: 14-day at-the-money implied volatility at the
   09:00 check against the volatility BTC then realised over the next 14 days, from
   hourly and from daily returns.
2. Where the SMA-strike rule's return comes from: the same rule with its spot exposure
   removed by the perpetual (daily, and every 6 hours). What is left is the option
   premium against realised movement; the difference is the directional part.

    uv run python research/explore_others_diagnostics.py
"""

from __future__ import annotations

import datetime as dt
import math
import pathlib
import statistics
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import itertools

from explore_others_data import load
from explore_others_engine import END, IS_END, IS_START, OOS_START, Market, Spec, simulate

HORIZON = 14


def premium_by_year(market: Market) -> None:
    hourly = market.hourly
    print("## 14-day ATM implied vs next-14-day realised volatility (mean, vol points)")
    print("year   implied  realised(hourly)  realised(daily)  gap(hourly)  share of days IV>RV")
    rows: dict[int, list[tuple[float, float, float]]] = {}
    for day in sorted(market.days):
        iv = market.atm_iv(day)
        path = [b[0] for i in range(HORIZON) for b in hourly.get(day + dt.timedelta(days=i), [])]
        daily = [market.spot.get(day + dt.timedelta(days=i)) for i in range(HORIZON + 1)]
        if not iv or len(path) < HORIZON * 24 - 5 or None in daily:
            continue
        rh = sum(math.log(b / a) ** 2 for a, b in itertools.pairwise(path))
        rd = sum(math.log(b / a) ** 2 for a, b in itertools.pairwise(daily))
        years = HORIZON / 365
        rows.setdefault(day.year, []).append((iv, math.sqrt(rh / years), math.sqrt(rd / years)))
    for year, r in sorted(rows.items()):
        iv, rh, rd = (statistics.mean(x[i] for x in r) for i in range(3))
        share = sum(x[0] > x[1] for x in r) / len(r)
        print(
            f"{year}  {iv * 100:7.1f} {rh * 100:12.1f} {rd * 100:16.1f} {(iv - rh) * 100:12.1f}"
            f" {share:14.0%}"
        )


def decomposition(market: Market) -> None:
    print("\n## SMA-strike rule, 1x, at mark: as is, and with spot exposure hedged away")
    specs = [
        Spec("as is", structure="sma", breach=True),
        Spec("hedged daily", structure="sma", breach=True, hedge_hours=()),
        Spec("hedged every 6h", structure="sma", breach=True, hedge_hours=(6, 12, 18)),
    ]
    for spec in specs:
        for label, (a, b) in (
            ("in", (IS_START, IS_END)),
            ("out", (OOS_START, END)),
            ("all", (IS_START, END)),
        ):
            r = simulate(market, spec, a, b)
            print(
                f"{spec.name:16} [{label:3}] cagr {r['cagr%']:6} maxdd {r['maxdd%']:6} "
                f"worst day {r['worst_day%']:6} hedge fees {r['hedge_fees']} "
                f"funding {r['funding']}"
            )


def main() -> None:
    market = Market(load(), "mark")
    premium_by_year(market)
    decomposition(market)


if __name__ == "__main__":
    main()
