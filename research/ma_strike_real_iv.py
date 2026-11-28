"""Replication of the SMA-strike option selling idea on real Deribit option trades.

Spot is the Deribit index at 09:00 UTC. Each option is priced with Black-Scholes at the
implied volatility of real trades printed that hour: the expiry closest to the wanted
tenor, the strike closest to ours. Still not a fill simulator: no bid-ask spread.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
import statistics
import sys

from ma_strike_backtest import bs

CURRENCY = os.environ.get("BACKTEST_CCY", "BTC")
CACHE = pathlib.Path(__file__).parent / ".cache" / ("" if CURRENCY == "BTC" else CURRENCY)
SMA_DAYS = 30


def load(day: dt.date):
    path = CACHE / f"{day}.json"
    if not path.exists():
        return None
    rows = json.loads(path.read_text())
    if not rows:
        return None
    surface: dict[int, list[tuple[float, bool, float]]] = {}
    for name, _price, iv, _index, _ts in rows:
        _, expiry, strike, kind = name.split("-")
        dte = (dt.datetime.strptime(expiry, "%d%b%y").date() - day).days
        if dte > 0 and iv and iv > 0:
            surface.setdefault(dte, []).append((float(strike), kind == "P", iv / 100))
    spot = statistics.median(r[3] for r in rows[:25])
    return spot, surface


def implied_vol(surface, dte: float, strike: float, put: bool) -> float | None:
    if not surface:
        return None
    nearest = min(surface, key=lambda d: abs(d - dte))
    quotes = [q for q in surface[nearest] if q[1] == put] or surface[nearest]
    best = min(abs(q[0] - strike) for q in quotes)
    return statistics.median(q[2] for q in quotes if abs(q[0] - strike) == best)


def run(data, start, end, tenor, fee, close_on_breach, listed_expiry=False, leverage=1.0):
    equity, pos, peak, max_dd, prev_mark = 1.0, None, 1.0, 0.0, 1.0
    out = dict(rounds=0, breach=0, fees=0.0, premium=0.0, paid=0.0, up_days=0, days=0)
    day = start
    while day <= end:
        window = [data.get(day - dt.timedelta(days=i)) for i in range(SMA_DAYS)]
        today = data.get(day)
        if today is None or None in window:
            day += dt.timedelta(days=1)
            continue
        spot, surface = today
        sma = sum(w[0] for w in window) / SMA_DAYS
        if pos:
            put, strike, expiry, qty = pos
            left = (expiry - day).days
            breached = spot < strike if put else spot > strike
            if left <= 0 or (close_on_breach and breached):
                iv = implied_vol(surface, left, strike, put) if left > 0 else 0.0
                cost = qty * bs(spot, strike, max(left, 0) / 365, iv or 0.0, put) / spot
                charge = qty * fee if left > 0 else 0.0
                equity -= cost + charge
                out["paid"] += cost
                out["fees"] += charge
                out["breach"] += left > 0
                out["rounds"] += 1
                pos = None
        if pos is None and day < end:
            put = spot > sma
            days_out = tenor
            if listed_expiry:
                days_out = min(surface, key=lambda d: abs(d - tenor), default=tenor)
            iv = implied_vol(surface, days_out, sma, put)
            if iv is not None:
                qty = equity * leverage
                premium = qty * bs(spot, sma, days_out / 365, iv, put) / spot
                equity += premium - qty * fee
                out["premium"] += premium
                out["fees"] += qty * fee
                pos = (put, sma, day + dt.timedelta(days=days_out), qty)
        mark = equity
        if pos:
            put, strike, expiry, qty = pos
            left = (expiry - day).days
            iv = implied_vol(surface, left, strike, put) or 0.5
            mark -= qty * bs(spot, strike, left / 365, iv, put) / spot
        out["days"] += 1
        out["up_days"] += mark > prev_mark
        prev_mark = mark
        peak = max(peak, mark)
        max_dd = min(max_dd, mark / peak - 1)
        day += dt.timedelta(days=1)
    years = (end - start).days / 365
    return {
        "pnl": round(mark - 1, 3),
        "cagr%": round((mark ** (1 / years) - 1) * 100, 1),
        "maxdd%": round(max_dd * 100, 1),
        "rounds": out["rounds"],
        "breach": out["breach"],
        "upday%": round(100 * out["up_days"] / out["days"], 1),
        "premium": round(out["premium"], 3),
        "paid": round(out["paid"], 3),
        "fees": round(out["fees"], 3),
    }


if __name__ == "__main__":
    end = dt.date(2026, 11, 24)
    first = dt.date(2023, 10, 20)
    data = {}
    for i in range((end - first).days + 1):
        day = first + dt.timedelta(days=i)
        # A day with no cached trades reuses the previous day's market, so one gap
        # does not blank the 30-day average that follows it.
        loaded = load(day) or data.get(day - dt.timedelta(days=1))
        if loaded:
            data[day] = loaded
    print("days with trades:", len(data), file=sys.stderr)
    one, three = dt.date(2025, 11, 25), dt.date(2023, 11, 25)
    cases = [
        ("3y 7d 3bp breach-close", three, 7, 0.0003, True, False),
        ("1y 7d 3bp breach-close", one, 7, 0.0003, True, False),
        ("3y listed~7d 3bp breach", three, 7, 0.0003, True, True),
        ("3y 14d 3bp breach-close", three, 14, 0.0003, True, False),
        ("3y 7d 3bp hold to expiry", three, 7, 0.0003, False, False),
        ("1y 1d 0bp", one, 1, 0.0, False, False),
        ("1y 1d 3bp", one, 1, 0.0003, False, False),
        ("3y 7d 3bp breach, 2x", three, 7, 0.0003, True, False, 2.0),
    ]
    for name, *args in cases:
        print(f"{name:26}", run(data, args[0], end, *args[1:]))
