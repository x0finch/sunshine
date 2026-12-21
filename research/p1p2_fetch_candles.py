"""Cache hourly candles of expired Deribit BTC options, 2020-02 to 2026-12.

The venue's trade history now starts at 2024-11-21, but its chart endpoint still serves
expired contracts from the first weekend expiries on. Only hours that traded are kept.

    uv run python research/p1p2_fetch_candles.py fly|ma|trend [part/parts]
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from ma_strike_backtest import call
from service_rule_backtest import hourly_spot
from trend_long_options import ema

CACHE = pathlib.Path(__file__).parent / ".cache"
DB = CACHE / "candles.sqlite"
URL = "https://history.deribit.com/api/v2/public/get_tradingview_chart_data?"
FIRST, LAST = dt.date(2020, 2, 6), dt.date(2026, 12, 20)
DAY = dt.timedelta(days=1)
HOUR_MS = 3_600_000
WORKERS = 10
STRIKES_EACH_SIDE = 1
MAX_TENOR = 21


def ms(day: dt.date, hour: int = 0) -> int:
    return int(dt.datetime.combine(day, dt.time(hour), dt.UTC).timestamp() * 1000)


def spots() -> dict[int, float]:
    """BTC-PERPETUAL's open by hour, in ms."""
    hourly_spot(dt.date(2019, 12, 1), LAST)
    return {row[0]: row[1] for row in json.loads((CACHE / "hourly.json").read_text())}


def listing() -> dict[dt.date, list[tuple[float, str, int]]]:
    out: dict[dt.date, list[tuple[float, str, int]]] = {}
    for name, created, expires in json.loads((CACHE / "instruments.json").read_text()):
        day = dt.datetime.fromtimestamp(expires / 1000, dt.UTC).date()
        out.setdefault(day, []).append((float(name.split("-")[2]), name, created))
    return out


def wanted_fly(spot, listed) -> dict[str, tuple[int, int]]:
    out = {}
    day = dt.date(2020, 2, 7)
    while day <= LAST:
        s = spot[ms(day, 16)]
        for ahead in (1, 2, 3):
            for strike, name, _created in listed.get(day + ahead * DAY, []):
                # Out-of-the-money side only: put and call share one volatility a strike.
                beyond = (1 - strike / s) if name.endswith("P") else (strike / s - 1)
                if -0.006 <= beyond <= 0.07:
                    out[name] = (ms(day, 8), ms(day + ahead * DAY, 9))
        day += 7 * DAY
    return out


def wanted_ma(spot, listed) -> dict[str, tuple[int, int]]:
    out = {}
    day = FIRST
    while day <= LAST:
        average = sum(spot[ms(day - i * DAY, 9)] for i in range(30)) / 30
        kind = "P" if spot[ms(day, 9)] > average else "C"
        for ahead in range(1, MAX_TENOR + 1):
            expiry = day + ahead * DAY
            if expiry.weekday() != 4 and ahead > 8:
                continue
            rows = [r for r in listed.get(expiry, []) if r[2] <= ms(day, 9)]
            strikes = sorted({r[0] for r in rows})
            keep = set(
                [k for k in strikes if k < average][-STRIKES_EACH_SIDE:]
                + [k for k in strikes if k >= average][:STRIKES_EACH_SIDE]
            )
            for strike, name, _created in rows:
                if strike in keep and name.endswith(kind) and name not in out:
                    out[name] = (ms(day), ms(expiry, 9))
        day += DAY
    return out


def early_spots() -> dict[int, float]:
    """`spots` extended back to 2018-10, for the trend leg's averages and volatility rank."""
    path = CACHE / "early_hourly.json"
    if not path.exists():
        rows, start, stop = [], ms(dt.date(2018, 10, 1)), ms(dt.date(2019, 12, 2))
        while start < stop:
            end = min(start + 150 * 24 * HOUR_MS, stop)
            bars = call(
                "get_tradingview_chart_data",
                instrument_name="BTC-PERPETUAL",
                start_timestamp=start,
                end_timestamp=end,
                resolution=60,
            )
            rows += list(zip(bars["ticks"], bars["open"], strict=True))
            start = end
        path.write_text(json.dumps(rows))
    return {int(ts): price for ts, price in json.loads(path.read_text())} | spots()


def sma(values: list[float], n: int) -> list[float]:
    return [sum(values[max(0, i - n + 1) : i + 1]) / min(n, i + 1) for i in range(len(values))]


def wanted_trend(spot, listed) -> dict[str, tuple[int, int]]:
    """At-the-money contracts about 30 days out until DVOL starts, and what a cross may buy."""
    out = {}
    day = dt.date(2019, 1, 15)
    while day <= dt.date(2021, 4, 5):
        near = [e for e in listed if 15 <= (e - day).days <= 60]
        for expiry in sorted(near, key=lambda e: abs((e - day).days - 30))[:2]:
            rows = [r for r in listed[expiry] if r[2] <= ms(day, 9)]
            keep = sorted({r[0] for r in rows}, key=lambda k: abs(k - spot[ms(day, 9)]))[:2]
            for strike, name, created in rows:
                if strike in keep:
                    out[name] = (max(created, ms(expiry - 60 * DAY)), ms(expiry, 9))
        day += DAY
    days = [dt.date(2018, 10, 2) + i * DAY for i in range((LAST - dt.date(2018, 10, 2)).days + 1)]
    prices = [spot[ms(d, 9)] for d in days]
    for quick, slow in ((ema(prices, 6), ema(prices, 60)), (sma(prices, 6), sma(prices, 60))):
        for i in range(200, len(days)):
            put = quick[i] < slow[i]
            if put == (quick[i - 1] < slow[i - 1]):
                continue
            near = [e for e in listed if 8 <= (e - days[i]).days <= 21]
            for expiry in sorted(near, key=lambda e: abs((e - days[i]).days - 14))[:2]:
                for strike, name, _created in listed[expiry]:
                    beyond = (1 - strike / prices[i]) if put else (strike / prices[i] - 1)
                    if name.endswith("P" if put else "C") and -0.02 <= beyond <= 0.16:
                        out[name] = (ms(days[i]), ms(expiry, 9))
    return out


def fetch(item):
    name, (start, end) = item
    query = urllib.parse.urlencode(
        {
            "instrument_name": name,
            "start_timestamp": start,
            "end_timestamp": end,
            "resolution": 60,
        }
    )
    request = urllib.request.Request(URL + query, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                r = json.load(response)["result"]
            bars = zip(r["ticks"], r["open"], r["close"], r["volume"], strict=True)
            return name, json.dumps([b for b in bars if b[3] > 0])
        except urllib.error.HTTPError as error:
            if error.code == 400:
                return name, "[]"
            time.sleep(1.5 * (attempt + 1))
        except OSError:
            time.sleep(1.5 * (attempt + 1))
    return None


def main() -> None:
    spot = early_spots() if sys.argv[1] == "trend" else spots()
    wanted = {"fly": wanted_fly, "ma": wanted_ma, "trend": wanted_trend}[sys.argv[1]](
        spot, listing()
    )
    db = sqlite3.connect(DB, timeout=60)
    db.execute("pragma journal_mode=wal")
    db.execute("create table if not exists candles (name text primary key, bars text)")
    have = {n for (n,) in db.execute("select name from candles")}
    todo = [(n, w) for n, w in wanted.items() if n not in have]
    if len(sys.argv) > 2:  # split the work between processes
        part, parts = map(int, sys.argv[2].split("/"))
        todo = todo[part::parts]
    print("wanted", len(wanted), "to fetch", len(todo), flush=True)
    failed = 0
    with ThreadPoolExecutor(WORKERS) as pool:
        for i in range(0, len(todo), 200):
            rows = list(pool.map(fetch, todo[i : i + 200]))
            failed += sum(r is None for r in rows)
            db.executemany("insert or replace into candles values (?, ?)", [r for r in rows if r])
            db.commit()
            print(i + len(rows), "failed", failed, flush=True)


if __name__ == "__main__":
    main()
