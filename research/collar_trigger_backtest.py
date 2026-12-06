"""Which signal, if any, times a zero-cost collar well enough to beat plain holding?

Same collar and pricing as `collar_greed_backtest.py`; only the reason to open one
changes. Each trigger is scored on the whole period and on its two halves, because a
rule that works in one half only is luck.

    uv run python research/collar_trigger_backtest.py
"""

from __future__ import annotations

import datetime as dt
import statistics

import collar_greed_backtest as base

FIRST, LAST = dt.date(2020, 1, 1), dt.date(2026, 11, 28)
SPLIT = dt.date(2023, 1, 1)
# The highest daily price before the data starts (December 2017).
EARLIER_HIGH = 19_500.0
SKEW_TENOR = (15, 45)
SHAPES = ((30, 0.10), (30, 0.20), (90, 0.10))


def daily_prices() -> dict[dt.date, float]:
    return {
        when.date(): price
        for when, price in base.hourly_spot().items()
        if when.hour == base.CHECK_HOUR
    }


def indicators():
    prices = daily_prices()
    days = sorted(prices)
    greed = base.sentiment()
    average, change30, change90, from_high = {}, {}, {}, {}
    high = EARLIER_HIGH
    for i, day in enumerate(days):
        high = max(high, prices[day])
        from_high[day] = prices[day] / high - 1
        if i >= 200:
            average[day] = prices[day] / statistics.mean(prices[d] for d in days[i - 199 : i + 1])
        if i >= 30:
            change30[day] = prices[day] / prices[days[i - 30]] - 1
        if i >= 90:
            change90[day] = prices[day] / prices[days[i - 90]] - 1
    return prices, greed, average, change30, change90, from_high


def skew(day: dt.date, spot: float) -> float | None:
    """How much dearer calls 5-20% above spot trade than puts 5-20% below it."""
    calls, puts = [], []
    for (expiry, strike, is_put), vol in base.traded_vols(day).items():
        if not SKEW_TENOR[0] <= (expiry - day).days <= SKEW_TENOR[1]:
            continue
        ratio = strike / spot
        if is_put and 0.80 <= ratio <= 0.95:
            puts.append(vol)
        if not is_put and 1.05 <= ratio <= 1.20:
            calls.append(vol)
    if len(calls) < 3 or len(puts) < 3:
        return None
    return statistics.median(calls) - statistics.median(puts)


def main() -> None:
    prices, greed, average, change30, change90, from_high = indicators()
    skews: dict[dt.date, float | None] = {}

    def skew_on(day):
        if day not in skews:
            skews[day] = skew(day, prices[day]) if day in prices else None
        return skews[day]

    def above(table, level):
        return lambda day: table.get(day, -9) >= level

    triggers = {
        "always": lambda day: True,
        "greed>=75": above(greed, 75),
        "price/200d>=1.3": above(average, 1.3),
        "price/200d>=1.5": above(average, 1.5),
        "price/200d>=1.8": above(average, 1.8),
        "price/200d>=2.2": above(average, 2.2),
        "30d rise>=20%": above(change30, 0.20),
        "30d rise>=35%": above(change30, 0.35),
        "30d rise>=50%": above(change30, 0.50),
        "90d rise>=60%": above(change90, 0.60),
        "90d rise>=100%": above(change90, 1.00),
        "within 3% of high": above(from_high, -0.03),
        "new high, 30d rise<10%": lambda d: (
            from_high.get(d, -9) >= -0.03 and change30.get(d, 9) < 0.10
        ),
        "call skew>=+5pt": lambda d: (skew_on(d) or -9) >= 0.05,
        "call skew>=+10pt": lambda d: (skew_on(d) or -9) >= 0.10,
        "greed>=75 & 200d>=1.5": lambda d: greed.get(d, 0) >= 75 and average.get(d, 0) >= 1.5,
        "greed>=75 & skew>=+5": lambda d: greed.get(d, 0) >= 75 and (skew_on(d) or -9) >= 0.05,
        "200d>=1.5 & 30d rise<0": lambda d: average.get(d, 0) >= 1.5 and change30.get(d, 9) < 0,
        "greed fell 15 in 7d from>=75": lambda d: (
            max((greed.get(d - dt.timedelta(days=k), 0) for k in range(1, 8)), default=0) >= 75
            and greed.get(d, 99)
            <= max(greed.get(d - dt.timedelta(days=k), 0) for k in range(1, 8)) - 15
        ),
    }
    days = [d for d in sorted(prices) if FIRST <= d <= LAST]
    print(f"hold 1 BTC {FIRST} -> {LAST}: {prices[FIRST]:,.0f} -> {prices[LAST]:,.0f} USD")
    print("net USD per BTC against plain holding: whole period (first half / second half)\n")
    header = "".join(f"{f'{t}d -{f:.0%}':>34}" for t, f in SHAPES)
    print(f"{'trigger':30}{'days on':>8}{header}")
    for name, wanted in triggers.items():
        share = sum(1 for d in days if wanted(d)) / len(days)
        cells = []
        for tenor, floor in SHAPES:
            collars = base.run(floor, tenor, 0, FIRST, LAST, wanted)
            total = sum(c["pnl"] for c in collars)
            early = sum(c["pnl"] for c in collars if c["day"] < SPLIT)
            cells.append(
                f"{len(collars):3d}x {total:+9,.0f} ({early:+8,.0f}/{total - early:+8,.0f})"
            )
        print(f"{name:30}{share:8.0%}" + "".join(f"{c:>34}" for c in cells))


if __name__ == "__main__":
    main()
