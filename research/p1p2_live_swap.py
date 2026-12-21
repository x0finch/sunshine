"""P1 and P2 with the live MA30 rule in place of the fitted "scheme 6", spread paid.

The spread is measured by option price on Deribit's trades since 2024-11: the 09:00 hour
for 4- to 21-day options, the Friday 16:00 hour for the butterfly's two-day ones.

Result: over the whole period P1 earns about the same either way (36% and 37% a year) with
a smaller drawdown on scheme 6 (-16% against -23%). The live rule's lead since 2023 (41%
against 28%) is mostly its lucky 09:00: over all 24 hours the median is 30%.

    uv run --with numpy python research/p1p2_live_swap.py
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import ma30_drawdown_check as check
from ma30_drawdown_check import CUT, DAYS, FITTED, LIVE, line
from p1p2_fetch_candles import CACHE
from p1p2_replicate import Market, fly, ma30, trend

EDGES = check.EDGES


def friday_spread() -> list[tuple[float, float]]:
    sides = [([], []) for _ in EDGES[1:]]
    for path in (CACHE / "fri16").glob("202[4-6]-*.json"):
        day = dt.date.fromisoformat(path.stem)
        for name, price, _iv, index, _ts, side, mark, _amount in json.loads(path.read_text()):
            _, code, strike, _kind = name.split("-")
            ahead = (dt.datetime.strptime(code, "%d%b%y").date() - day).days
            if mark and 1 <= ahead <= 3 and abs(float(strike) / index - 1) < 0.07:
                bucket = min(int(np.searchsorted(EDGES, mark, "right")) - 1, len(sides) - 1)
                sides[bucket][side == "buy"].append(price - mark)
    print("Friday spread (sold under, bought over, trades):")
    for low, (a, b) in zip(EDGES, sides, strict=False):
        print(f"  from {low:.3f}: {-np.mean(a):+.5f} {np.mean(b):+.5f} {len(a) + len(b)}")
    return [(max(0.0, -float(np.mean(a))), max(0.0, float(np.mean(b)))) for a, b in sides]


def fills(spread, times):
    def at(price):
        return spread[min(int(np.searchsorted(EDGES, price, "right")) - 1, len(spread) - 1)]

    return dict(sell=lambda p: max(p - times * at(p)[0], 0.0), buy=lambda p: p + times * at(p)[1])


def main() -> None:
    weekly, friday, m = check.measure(), friday_spread(), Market()
    print(f"\n{'':42}|  2020-02..2022-12   |  2023-01..2026-12   |  whole")
    print(f"{'':42}" + "  a year%  maxdd ratio" * 3)
    for times in (0, 1, 3):
        print(f"-- spread x{times}")
        week, two_day = fills(weekly, times), fills(friday, times)
        live, fitted = ma30(m, DAYS, **LIVE, **week), ma30(m, DAYS, **FITTED, **week)
        butterfly = fly(m, DAYS, 0.045, **two_day)
        buyer = trend(m, DAYS, "EMA", 9, buy=week["buy"])
        line("live", live)
        line("butterfly", butterfly)
        line("trend, EMA 09:00", buyer)
        line("P1, scheme 6", fitted + butterfly)
        line("P1, live", live + butterfly)
        line("P2, scheme 6", fitted + butterfly + 0.2 * buyer)
        line("P2, live", live + butterfly + 0.2 * buyer)
        line("half of P1, live", (live + butterfly) / 2)
        if times == 1:
            other = [
                ma30(m, DAYS, **(LIVE | dict(hour=h, average_hour=h)), **week) for h in range(24)
            ]
            for name, part in (("2020-22", slice(None, CUT)), ("2023-26", slice(CUT, None))):
                s = np.array([check.score((r + butterfly)[part]) for r in other])
                print(f"  P1, live rule at any hour, {name}: median a year {np.median(s[:, 0]):.1f}"
                      f" maxdd {np.median(s[:, 1]):.1f}, worst {s[:, 0].min():.1f}"
                      f" / {s[:, 1].min():.1f}")  # fmt: skip
            weeks = range(0, len(DAYS), 7)
            both = [np.add.reduceat(x, weeks) for x in (live, butterfly)]
            print(f"  weekly correlation live/butterfly: {np.corrcoef(*both)[0, 1]:.2f}")
            for year in range(2020, 2027):
                part = [i for i, d in enumerate(DAYS) if d.year == year]
                print(f"  {year}: " + "  ".join(
                    f"{n} {100 * (np.prod(1 + r[part]) - 1):+.0f}%" for n, r in (
                        ("live", live), ("butterfly", butterfly), ("P1", live + butterfly),
                        ("P2", live + butterfly + 0.2 * buyer))))  # fmt: skip


if __name__ == "__main__":
    main()
