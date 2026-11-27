"""Model-based replication of the "sell a 7-day option struck at the 30-day SMA" idea.

Prices come from Deribit's public API (hourly BTC-PERPETUAL closes as the spot proxy,
DVOL as implied volatility). Options are synthetic Black-Scholes prices at a flat DVOL:
no skew, no term structure, no bid-ask spread. Treat results as an approximation.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import sys
import urllib.parse
import urllib.request

API = "https://www.deribit.com/api/v2/public/"
HOUR_MS = 3_600_000
TRADE_HOUR = 9
FEE = 0.0003


def call(method: str, **params: object) -> dict:
    url = API + method + "?" + urllib.parse.urlencode(params)
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)["result"]


def daily_series(start: dt.date, end: dt.date) -> tuple[dict, dict]:
    spot: dict[dt.date, float] = {}
    vol: dict[dt.date, float] = {}
    cursor = dt.datetime.combine(start, dt.time(), dt.UTC)
    stop = dt.datetime.combine(end + dt.timedelta(days=1), dt.time(), dt.UTC)
    while cursor < stop:
        chunk_end = min(cursor + dt.timedelta(days=150), stop)
        a, b = int(cursor.timestamp() * 1000), int(chunk_end.timestamp() * 1000)
        bars = call(
            "get_tradingview_chart_data",
            instrument_name="BTC-PERPETUAL",
            start_timestamp=a,
            end_timestamp=b,
            resolution=60,
        )
        for ts, opened in zip(bars["ticks"], bars["open"], strict=True):
            when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC)
            if when.hour == TRADE_HOUR:
                spot[when.date()] = opened
        end_ts = b
        while True:
            page = call(
                "get_volatility_index_data",
                currency="BTC",
                start_timestamp=a,
                end_timestamp=end_ts,
                resolution=3600,
            )
            for ts, opened, *_ in page["data"]:
                when = dt.datetime.fromtimestamp(ts / 1000, dt.UTC)
                if when.hour == TRADE_HOUR:
                    vol[when.date()] = opened / 100
            if not page.get("continuation"):
                break
            end_ts = page["continuation"]
        cursor = chunk_end
    return spot, vol


def cdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def bs(spot: float, strike: float, years: float, iv: float, put: bool) -> float:
    if years <= 0:
        return max(strike - spot, 0) if put else max(spot - strike, 0)
    d1 = (math.log(spot / strike) + 0.5 * iv * iv * years) / (iv * math.sqrt(years))
    d2 = d1 - iv * math.sqrt(years)
    price = spot * cdf(d1) - strike * cdf(d2)
    return price - spot + strike if put else price


def run(spot, vol, start, end, tenor, fee, close_on_breach, iv_scale=1.0, leverage=1.0):
    days = [start + dt.timedelta(days=i) for i in range((end - start).days + 1)]
    equity, pos, peak, max_dd = 1.0, None, 1.0, 0.0
    rounds, wins, breaches, fees = 0, 0, 0, 0.0
    for day in days:
        window = [spot.get(day - dt.timedelta(days=i)) for i in range(30)]
        if day not in spot or day not in vol or None in window:
            continue
        s, iv, sma = spot[day], vol[day] * iv_scale, sum(window) / 30
        if pos:
            put, strike, expiry, qty, entry_equity = pos
            left = (expiry - day).days
            breached = s < strike if put else s > strike
            if left <= 0 or (close_on_breach and breached):
                cost = qty * bs(s, strike, max(left, 0) / 365, iv, put) / s
                charge = qty * fee if left > 0 else 0.0
                equity -= cost + charge
                fees += charge
                breaches += left > 0
                rounds += 1
                wins += equity > entry_equity
                pos = None
        if pos is None and day < end:
            put, qty = s > sma, equity * leverage
            entry_equity = equity
            equity += qty * bs(s, sma, tenor / 365, iv, put) / s - qty * fee
            fees += qty * fee
            pos = (put, sma, day + dt.timedelta(days=tenor), qty, entry_equity)
        mark = equity
        if pos:
            put, strike, expiry, qty, _ = pos
            mark -= qty * bs(s, strike, (expiry - day).days / 365, iv, put) / s
        peak = max(peak, mark)
        max_dd = min(max_dd, mark / peak - 1)
    years = (end - start).days / 365
    return {
        "pnl": round(mark - 1, 4),
        "cagr%": round((mark ** (1 / years) - 1) * 100, 1),
        "maxdd%": round(max_dd * 100, 1),
        "rounds": rounds,
        "win%": round(100 * wins / max(rounds, 1), 1),
        "breach": breaches,
        "fees": round(fees, 4),
    }


if __name__ == "__main__":
    end = dt.date(2026, 11, 24)
    spot, vol = daily_series(dt.date(2023, 10, 20), end)
    print("days", len(spot), len(vol), file=sys.stderr)
    one, three = dt.date(2025, 11, 25), dt.date(2023, 11, 25)
    cases = [
        ("1y 7d 3bp breach-close", one, 7, FEE, True, 1.0),
        ("3y 7d 3bp breach-close", three, 7, FEE, True, 1.0),
        ("1y 1d 0bp", one, 1, 0.0, False, 1.0),
        ("1y 1d 3bp", one, 1, FEE, False, 1.0),
        ("3y 7d 3bp, IV x0.8", three, 7, FEE, True, 0.8),
        ("3y 7d 3bp, IV x1.2", three, 7, FEE, True, 1.2),
        ("3y 7d 3bp, hold to expiry", three, 7, FEE, False, 1.0),
        ("3y 14d 3bp breach-close", three, 14, FEE, True, 1.0),
    ]
    for name, start, tenor, fee, breach, scale in cases:
        print(f"{name:28}", run(spot, vol, start, end, tenor, fee, breach, scale))
