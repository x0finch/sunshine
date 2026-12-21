"""Cache what the P1/P2 replication needs beyond the daily 09:00 trades.

- One hour of Deribit BTC option trades from 16:00 UTC every Friday, the weekend
  butterfly's entry time (daily expiries, and so weekend ones, start 2020-02-07).
- Deribit's daily delivery prices for btc_usd: the price options settle on at 08:00 UTC.

    uv run python research/p1p2_fetch.py 2020-02-07 2026-12-18
"""

from __future__ import annotations

import datetime as dt
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

HERE = pathlib.Path(__file__).parent
CACHE = HERE / ".cache"
FRIDAY = CACHE / "fri16"
TRADES = "https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?"
DELIVERY = "https://www.deribit.com/api/v2/public/get_delivery_prices?"
ENTRY_HOUR = 16
WINDOW_MS = 3_600_000
MAX_PAGES = 6


def get(url: str) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)["result"]
        except OSError:
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"giving up on {url}")


def fetch_friday(day: dt.date) -> None:
    target = FRIDAY / f"{day}.json"
    if target.exists():
        return
    start = int(dt.datetime.combine(day, dt.time(ENTRY_HOUR), dt.UTC).timestamp() * 1000)
    end, rows = start + WINDOW_MS, []
    for _ in range(MAX_PAGES):
        query = urllib.parse.urlencode(
            {
                "currency": "BTC",
                "kind": "option",
                "start_timestamp": start,
                "end_timestamp": end,
                "count": 1000,
                "sorting": "asc",
            }
        )
        result = get(TRADES + query)
        trades = result["trades"]
        rows += [
            [
                t["instrument_name"],
                t["price"],
                t.get("iv"),
                t["index_price"],
                t["timestamp"],
                t["direction"],
                t.get("mark_price"),
                t["amount"],
            ]
            for t in trades
        ]
        if not result.get("has_more") or not trades:
            break
        start = trades[-1]["timestamp"] + 1
    target.write_text(json.dumps(rows))


def fetch_delivery() -> None:
    target = CACHE / "delivery_btc.json"
    rows, offset = [], 0
    while True:
        query = urllib.parse.urlencode({"index_name": "btc_usd", "offset": offset, "count": 1000})
        page = get(DELIVERY + query)
        rows += page["data"]
        offset += len(page["data"])
        if not page["data"] or offset >= page["records_total"]:
            break
    target.write_text(json.dumps({r["date"]: r["delivery_price"] for r in rows}))


if __name__ == "__main__":
    FRIDAY.mkdir(parents=True, exist_ok=True)
    fetch_delivery()
    first, last = dt.date.fromisoformat(sys.argv[1]), dt.date.fromisoformat(sys.argv[2])
    fridays = [first + dt.timedelta(days=i) for i in range(0, (last - first).days + 1, 7)]
    assert all(d.weekday() == 4 for d in fridays)
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(fetch_friday, fridays))
    print("fridays", len(list(FRIDAY.glob("*.json"))))
