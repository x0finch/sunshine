"""Cache one hour of real Deribit BTC option trades per day, starting at the trade time.

Each trade carries the price, the implied volatility and the index price, which is
what the backtest needs to price a synthetic option off the real market that day.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

URL = "https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?"
# BTC keeps the original cache location; any other currency gets its own folder.
CURRENCY = os.environ.get("BACKTEST_CCY", "BTC")
CACHE = pathlib.Path(__file__).parent / ".cache" / ("" if CURRENCY == "BTC" else CURRENCY)
TRADE_HOUR = 9
WINDOW_MS = 3_600_000
MAX_PAGES = 4


def fetch(day: dt.date) -> None:
    target = CACHE / f"{day}.json"
    if target.exists():
        return
    start = int(dt.datetime.combine(day, dt.time(TRADE_HOUR), dt.UTC).timestamp() * 1000)
    end, rows = start + WINDOW_MS, []
    for _ in range(MAX_PAGES):
        query = urllib.parse.urlencode(
            {
                "currency": CURRENCY,
                "kind": "option",
                "start_timestamp": start,
                "end_timestamp": end,
                "count": 1000,
                "sorting": "asc",
            }
        )
        request = urllib.request.Request(URL + query, headers={"User-Agent": "Mozilla/5.0"})
        for attempt in range(5):
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    result = json.load(response)["result"]
                break
            except OSError:
                time.sleep(2 * (attempt + 1))
        else:
            raise RuntimeError(f"giving up on {day}")
        trades = result["trades"]
        rows += [
            [t["instrument_name"], t["price"], t.get("iv"), t["index_price"], t["timestamp"]]
            for t in trades
        ]
        if not result.get("has_more") or not trades:
            break
        start = trades[-1]["timestamp"] + 1
    target.write_text(json.dumps(rows))


if __name__ == "__main__":
    CACHE.mkdir(parents=True, exist_ok=True)
    first, last = dt.date.fromisoformat(sys.argv[1]), dt.date.fromisoformat(sys.argv[2])
    days = [first + dt.timedelta(days=i) for i in range((last - first).days + 1)]
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch, days))
    print("cached", len(list(CACHE.glob("*.json"))))
