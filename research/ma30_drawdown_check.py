"""Does the fitted MA30 rule's low drawdown hold up? Out of sample, with the spread paid.

Fixed before the first run: tune on 2020-02 to 2022-12, take the highest yearly return over
maximum drawdown, then run it untouched on 2023-01 to 2026-12, against the live rule. The
spread is measured on Deribit's own trades since 2024-11 (how far from the mark takers sold
and bought 4- to 21-day options near the money) and also run at three times that.

Result: neither rule is clearly better. The fair comparison is the median over all 24
check hours, because the live rule's 09:00 is the luckiest hour since 2023 (17.5% a year,
-8.2%) and the fitted rule's hour was picked to match a chart:

                 2020-02..2022-12    2023-01..2026-12
    live         18.4%, -22.8%        9.0%, -12.0%
    fitted       19.0%, -12.7%        6.4%,  -8.2%

The fitted rule draws down less in both periods and earns less since 2023, so return over
drawdown is about equal since then. Two cautions: its filters were fitted on the whole
period, so neither column is a clean test of it; and among the 864 rules here, ranks
before and after 2023 are nearly unrelated, so picking the best past rule does not work.

    uv run --with numpy python research/ma30_drawdown_check.py
"""

from __future__ import annotations

import datetime as dt
import itertools
import json
import pathlib
import sys
from multiprocessing import Pool

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from p1p2_fetch_candles import CACHE, DAY, LAST
from p1p2_replicate import START, Market, ma30

SPLIT = dt.date(2023, 1, 1)
DAYS = [START + i * DAY for i in range((LAST - START).days + 1)]
CUT = (SPLIT - START).days
EDGES = (0.0, 0.003, 0.006, 0.012, 0.025, 1.0)
LIVE = dict(tenor=(14, 8, 21), hour=9, average_hour=9, hourly_stop=False, nearest=False)
FITTED = dict(tenor=(7, 4, 10), hour=0, average_hour=0, hourly_stop=True, nearest=True,
              near=0.01, far=0.2, least=0.002)  # fmt: skip
GRID = [
    dict(tenor=t, hour=h, average_hour=h, hourly_stop=s, nearest=False, near=n, far=f, least=p)
    for t, h, s, n, f, p in itertools.product(
        ((7, 4, 10), (14, 8, 21)), range(0, 24, 3), (True, False),
        (0.0, 0.01, 0.02), (0.1, 0.2, 9.0), (0.0, 0.002, 0.004),
    )
]  # fmt: skip
MARKET: Market
SPREAD: list[tuple[float, float]]


def measure() -> list[tuple[float, float]]:
    """Mean taker discount and markup against the mark, in BTC, by option price."""
    sides = [([], []) for _ in EDGES[1:]]
    for path in CACHE.glob("202[4-6]-*.json"):
        day = dt.date.fromisoformat(path.stem)
        for name, price, _iv, index, _ts, side, mark, _amount in json.loads(path.read_text()):
            _, code, strike, _kind = name.split("-")
            ahead = (dt.datetime.strptime(code, "%d%b%y").date() - day).days
            if mark and 4 <= ahead <= 21 and abs(float(strike) / index - 1) < 0.15:
                bucket = min(int(np.searchsorted(EDGES, mark, "right")) - 1, len(sides) - 1)
                sides[bucket][side == "buy"].append(price - mark)
    for (low, high), (sold, bought) in zip(itertools.pairwise(EDGES), sides, strict=True):
        print(f"  price {low:.3f}-{high:.3f}: sold {-np.mean(sold):+.5f} under, bought "
              f"{np.mean(bought):+.5f} over ({len(sold)}+{len(bought)} trades)")  # fmt: skip
    return [(max(0.0, -float(np.mean(a))), max(0.0, float(np.mean(b)))) for a, b in sides]


def run(job):
    rule, times, delay = job

    def at(price):
        return SPREAD[min(int(np.searchsorted(EDGES, price, "right")) - 1, len(SPREAD) - 1)]

    return ma30(
        MARKET, DAYS, **rule, stop_delay=delay,
        sell=lambda p: max(p - times * at(p)[0], 0.0), buy=lambda p: p + times * at(p)[1],
    )  # fmt: skip


def score(returns) -> tuple[float, float, float]:
    value = np.cumprod(1 + returns)
    drawdown = (value / np.maximum.accumulate(np.r_[1, value])[1:] - 1).min()
    yearly = value[-1] ** (365 / len(value)) - 1
    return yearly * 100, drawdown * 100, yearly / max(-drawdown, 1e-9)


def line(name: str, returns) -> None:
    parts = (returns[:CUT], returns[CUT:], returns)
    print(f"{name:42}" + "".join("{:8.1f} {:6.1f} {:5.2f} ".format(*score(p)) for p in parts))


def text(rule) -> str:
    stop = "hourly" if rule["hourly_stop"] else "daily"
    return (f"{rule['tenor'][0]}d {rule['hour']:02}h {stop} near {rule.get('near', 0)} "
            f"far {rule.get('far', 9)} min {rule.get('least', 0)}")  # fmt: skip


def main() -> None:
    global MARKET, SPREAD
    print("## Spread measured, in BTC per BTC of notional")
    SPREAD, MARKET = measure(), Market()
    with Pool(4) as pool:
        grid = pool.map(run, [(r, 1, 0) for r in GRID], chunksize=18)
        train = [score(r[:CUT]) for r in grid]
        test = [score(r[CUT:]) for r in grid]
        order = sorted(range(len(GRID)), key=lambda i: -train[i][2])
        chosen = GRID[order[0]]
        costs = {
            "no spread": (0, 0),
            "measured": (1, 0),
            "3x": (3, 0),
            "measured, stop 1h late": (1, 1),
        }
        named = {"live": LIVE, "fitted to chart": FITTED, "chosen on 2020-22": chosen}
        jobs = [(n, c) for n in named for c in costs]
        results = pool.map(run, [(named[n], *costs[c]) for n, c in jobs])
        steps = {
            "live": LIVE,
            "+ hourly stop": LIVE | dict(hourly_stop=True),
            "+ 7 days": LIVE | dict(tenor=(7, 4, 10)),
            "+ filters": LIVE | dict(near=0.01, far=0.2, least=0.002),
            "+ hourly stop, 7 days": LIVE | dict(hourly_stop=True, tenor=(7, 4, 10)),
            "+ all three": LIVE
            | dict(hourly_stop=True, tenor=(7, 4, 10), near=0.01, far=0.2, least=0.002),
        }
        attributed = pool.map(run, [(r, 1, 0) for r in steps.values()])
        hours = pool.map(run, [(base | dict(hour=h, average_hour=h), 1, 0)
                               for base in (LIVE, FITTED) for h in range(24)])  # fmt: skip
    print(f"\n{'':42}|  2020-02..2022-12   |  2023-01..2026-12   |  whole\n"
          f"{'':42}" + "  a year%  maxdd ratio" * 3)  # fmt: skip
    print("chosen:", text(chosen))
    for (n, c), r in zip(jobs, results, strict=True):
        line(f"{n}, {c}", r)
    print("\n## What each change does to the live rule (measured spread)")
    for n, r in zip(steps, attributed, strict=True):
        line(n, r)
    print("\n## Every hour of the day, measured spread, 2023 on: median [worst, best]")
    for n, part in (("live", hours[:24]), ("fitted to chart", hours[24:])):
        for label, cut in (("2020-22", slice(None, CUT)), ("2023-26", slice(CUT, None))):
            s = np.array([score(r[cut]) for r in part])
            print(f"{n:18}{label}  a year {np.median(s[:, 0]):5.1f} [{s[:, 0].min():.1f}, "
                  f"{s[:, 0].max():.1f}]  maxdd {np.median(s[:, 1]):6.1f} "
                  f"[{s[:, 1].min():.1f}, {s[:, 1].max():.1f}]")  # fmt: skip
    a, b = np.array(train), np.array(test)

    def rank(x):
        return np.argsort(np.argsort(x))

    print(f"\n## {len(GRID)} rules: does 2020-22 predict 2023-26? rank correlation")
    for k, n in enumerate(("return", "drawdown", "ratio")):
        print(f"  {n}: {np.corrcoef(rank(a[:, k]), rank(b[:, k]))[0, 1]:+.2f}")
    print("top 10 on 2020-22, then on 2023-26:")
    for i in order[:10]:
        print(
            f"  {text(GRID[i]):46}"
            + "  ->  ".join("{:5.1f} {:6.1f} {:5.2f}".format(*x[i]) for x in (train, test))
        )
    for stop, tenor in itertools.product((True, False), (7, 14)):
        pick = [
            i for i, r in enumerate(GRID) if r["hourly_stop"] is stop and r["tenor"][0] == tenor
        ]
        before, after = (np.median(x[pick], 0).round(1) for x in (a, b))
        name = f"{'hourly' if stop else 'daily'} stop {tenor}d"
        print(f"  {name}: 2020-22 median {before}  2023-26 median {after}")


if __name__ == "__main__":
    main()
