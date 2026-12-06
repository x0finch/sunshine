"""Backtest: hold 1 BTC and add a zero-cost collar whenever sentiment is greedy.

Each day at 09:00 UTC, with no collar open and the alternative.me Fear & Greed index at
or above a threshold, buy a put `floor` below spot and sell the highest call of the same
expiry that still pays for it. Hold both to expiry, then look again.

Prices are Black-Scholes at the median implied volatility each contract really traded at
on Deribit that day, so only contracts that traded can be chosen. The put is bought
`HAIRCUT` above that price and the call sold `HAIRCUT` below it, plus the venue fee.

    uv run python research/collar_greed_backtest.py
"""

from __future__ import annotations

import datetime as dt
import json
import math
import pathlib
import statistics
from collections import defaultdict

CACHE = pathlib.Path(__file__).parent / ".cache"
MONTHS = {
    m: i + 1
    for i, m in enumerate(
        ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
    )
}
CHECK_HOUR = 9
EXPIRY_HOUR = 8
# Paid on top of the traded price when buying, given up when selling: half a spread.
HAIRCUT = 0.05
# Deribit: 0.03% of the underlying per leg, capped at 12.5% of the premium.
FEE_RATE, FEE_CAP = 0.0003, 0.125
TENOR_SLACK = 0.5


def norm_cdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def black_scholes(spot: float, strike: float, years: float, vol: float, put: bool) -> float:
    if years <= 0 or vol <= 0:
        return max(strike - spot, 0) if put else max(spot - strike, 0)
    d1 = (math.log(spot / strike) + 0.5 * vol * vol * years) / (vol * math.sqrt(years))
    d2 = d1 - vol * math.sqrt(years)
    if put:
        return strike * norm_cdf(-d2) - spot * norm_cdf(-d1)
    return spot * norm_cdf(d1) - strike * norm_cdf(d2)


def expiry_of(code: str) -> dt.date:
    return dt.date(2000 + int(code[-2:]), MONTHS[code[-5:-2]], int(code[:-5]))


def hourly_spot() -> dict[dt.datetime, float]:
    rows = json.loads((CACHE / "hourly.json").read_text())
    return {dt.datetime.fromtimestamp(r[0] / 1000, dt.UTC): r[1] for r in rows}


def sentiment() -> dict[dt.date, int]:
    rows = json.loads((CACHE / "fng.json").read_text())["data"]
    return {
        dt.datetime.fromtimestamp(int(r["timestamp"]), dt.UTC).date(): int(r["value"]) for r in rows
    }


def traded_vols(day: dt.date) -> dict[tuple[dt.date, float, bool], float]:
    """Median traded implied volatility per (expiry, strike, is_put) on one day."""
    path = CACHE / f"{day}.json"
    if not path.exists():
        return {}
    seen: dict[tuple[dt.date, float, bool], list[float]] = defaultdict(list)
    for row in json.loads(path.read_text()):
        parts = row[0].split("-")
        if len(parts) != 4 or not row[2]:
            continue
        seen[(expiry_of(parts[1]), float(parts[2]), parts[3] == "P")].append(row[2] / 100)
    return {key: statistics.median(vols) for key, vols in seen.items()}


def fee(premium: float, spot: float) -> float:
    return min(FEE_RATE * spot, FEE_CAP * premium)


def open_collar(day, spot, vols, floor, tenor):
    """(expiry, put strike, call strike, net credit in USD) or None when nothing fits."""
    best = None
    for expiry in sorted({key[0] for key in vols}):
        days = (expiry - day).days
        if abs(days - tenor) > tenor * TENOR_SLACK:
            continue
        years = (
            dt.datetime.combine(expiry, dt.time(EXPIRY_HOUR))
            - dt.datetime.combine(day, dt.time(CHECK_HOUR))
        ).total_seconds() / (365 * 86400)
        puts = [k for (e, k, p) in vols if e == expiry and p and k < spot]
        calls = [k for (e, k, p) in vols if e == expiry and not p and k > spot]
        if not puts or not calls:
            continue
        put_strike = min(puts, key=lambda k: abs(k - spot * (1 - floor)))
        if abs(put_strike / spot - (1 - floor)) > 0.04:
            continue
        price = black_scholes(spot, put_strike, years, vols[(expiry, put_strike, True)], True)
        cost = price * (1 + HAIRCUT) + fee(price, spot)
        for call_strike in sorted(calls, reverse=True):
            price = black_scholes(
                spot, call_strike, years, vols[(expiry, call_strike, False)], False
            )
            income = price * (1 - HAIRCUT) - fee(price, spot)
            if income >= cost:
                found = (abs(days - tenor), expiry, put_strike, call_strike, income - cost)
                if best is None or found[0] < best[0]:
                    best = found
                break
    return best[1:] if best else None


def run(floor: float, tenor: int, threshold: int, first: dt.date, last: dt.date, wanted=None):
    """`wanted(day)` replaces the sentiment threshold when given."""
    spots, greed = hourly_spot(), sentiment()
    collars = []
    day, busy_until = first, first
    while day <= last:
        level = greed.get(day)
        spot = spots.get(dt.datetime.combine(day, dt.time(CHECK_HOUR), dt.UTC))
        fire = wanted(day) if wanted else level is not None and level >= threshold
        if day >= busy_until and fire and spot:
            found = open_collar(day, spot, traded_vols(day), floor, tenor)
            if found:
                expiry, put_strike, call_strike, credit = found
                settle = spots.get(dt.datetime.combine(expiry, dt.time(EXPIRY_HOUR), dt.UTC))
                if settle and expiry <= last:
                    paid = max(put_strike - settle, 0)
                    owed = max(settle - call_strike, 0)
                    collars.append(
                        {
                            "day": day,
                            "expiry": expiry,
                            "greed": level or 0,
                            "spot": spot,
                            "put": put_strike,
                            "call": call_strike,
                            "credit": credit,
                            "settle": settle,
                            "paid": paid,
                            "owed": owed,
                            "pnl": credit + paid - owed,
                        }
                    )
                    busy_until = expiry
        day += dt.timedelta(days=1)
    return collars


def summary(collars) -> str:
    total = sum(c["pnl"] for c in collars)
    saved = sum(c["paid"] for c in collars)
    lost = sum(c["owed"] for c in collars)
    credit = sum(c["credit"] for c in collars)
    protected = sum(1 for c in collars if c["paid"] > 0)
    capped = sum(1 for c in collars if c["owed"] > 0)
    width = statistics.mean(c["call"] / c["spot"] - 1 for c in collars) if collars else 0
    return (
        f"{len(collars):3d} collars  put paid {protected:2d} (+{saved:9,.0f})  "
        f"call capped {capped:2d} (-{lost:9,.0f})  credit +{credit:7,.0f}  "
        f"net {total:+10,.0f}  avg call +{width:.0%}"
    )


def main() -> None:
    first, last = dt.date(2019, 7, 1), dt.date(2026, 11, 28)
    spots = hourly_spot()
    start = spots[dt.datetime.combine(first, dt.time(CHECK_HOUR), dt.UTC)]
    end = spots[dt.datetime.combine(last, dt.time(CHECK_HOUR), dt.UTC)]
    print(f"hold 1 BTC {first} -> {last}: {start:,.0f} -> {end:,.0f} USD")
    print("\nnet = USD added to (or taken from) holding 1 BTC, per BTC, never reinvested")
    for threshold in (55, 75, 90):
        for tenor in (30, 60, 90):
            for floor in (0.10, 0.15, 0.20):
                collars = run(floor, tenor, threshold, first, last)
                print(f"greed>={threshold} {tenor:2d}d floor -{floor:.0%}: {summary(collars)}")
        print()

    print("by year, greed>=75, 30 days, floor -10%")
    collars = run(0.10, 30, 75, first, last)
    for year in range(first.year, last.year + 1):
        rows = [c for c in collars if c["day"].year == year]
        if rows:
            print(f"  {year}: {summary(rows)}")
    print("\nevery collar, greed>=75, 30 days, floor -10%")
    for c in collars:
        print(
            f"  {c['day']} greed {c['greed']:2d} spot {c['spot']:8,.0f} "
            f"put {c['put']:8,.0f} call {c['call']:8,.0f} credit {c['credit']:6,.0f} "
            f"-> {c['expiry']} {c['settle']:8,.0f}  pnl {c['pnl']:+9,.0f}"
        )


if __name__ == "__main__":
    main()
