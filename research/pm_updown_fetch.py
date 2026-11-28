"""Cache Polymarket BTC 5-minute Up/Down markets: every trade, the result, and 1s spot.

    python research/pm_updown_fetch.py 7      # the last 7 full UTC days

One file per day under research/.cache/pm/. Trades come from Polymarket's public data
API, results from the Gamma API, and one-second BTC-USDT closes from OKX as a stand-in
for the Chainlink stream the markets settle on (no public history exists for that).
"""

from __future__ import annotations

import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

CACHE = pathlib.Path(__file__).parent / ".cache" / "pm"
GAMMA = "https://gamma-api.polymarket.com/events"
TRADES = "https://data-api.polymarket.com/v2/trades"
CANDLES = "https://www.okx.com/api/v5/market/history-candles"
WINDOW = 300
DAY = 86_400
MAX_TRADE_PAGES = 12


def get(url: str, **params: str):
    query = url + ("?" + urllib.parse.urlencode(params) if params else "")
    request = urllib.request.Request(query, headers={"User-Agent": "Mozilla/5.0"})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(request, timeout=25) as response:
                return json.loads(response.read())
        except OSError:
            time.sleep(1.5 * (attempt + 1))
    return None


def market(start: int):
    event = get(GAMMA, slug=f"btc-updown-5m-{start}")
    if not event:
        return None
    info = event[0]["markets"][0]
    prices = json.loads(info.get("outcomePrices") or "[]")
    if not info.get("closed") or not prices or prices[0] not in ("0", "1"):
        return None
    trades, cursor = [], None
    for _ in range(MAX_TRADE_PAGES):
        params = {"condition_id": info["conditionId"], "limit": "1000"}
        if cursor:
            params["cursor"] = cursor
        page = get(TRADES, **params)
        if not page:
            break
        trades += [
            [t["timestamp"] - start, t["outcome_index"], t["side"], t["price"], t["size"]]
            for t in page["data"]
        ]
        paging = page.get("pagination", {})
        if not paging.get("has_more") or paging.get("next_cursor") == cursor:
            break
        cursor = paging.get("next_cursor")
    return {"start": start, "up_won": prices[0] == "1", "trades": trades}


def spot(until_ms: int):
    page = get(CANDLES, instId="BTC-USDT", bar="1s", after=str(until_ms), limit="100")
    return [(int(c[0]) // 1000, float(c[4])) for c in (page or {}).get("data", [])]


def fetch_day(day_start: int) -> None:
    target = CACHE / f"{time.strftime('%Y-%m-%d', time.gmtime(day_start))}.json"
    if target.exists():
        return
    starts = range(day_start, day_start + DAY, WINDOW)
    with ThreadPoolExecutor(6) as pool:
        markets = [m for m in pool.map(market, starts) if m]
    lo, hi = day_start - 400, day_start + DAY + 320
    prices: dict[int, float] = {}
    with ThreadPoolExecutor(4) as pool:
        for part in pool.map(spot, [(t + 100) * 1000 for t in range(lo, hi, 100)]):
            prices.update(part)
    target.write_text(json.dumps({"markets": markets, "spot": sorted(prices.items())}))
    print(
        target.name,
        "markets",
        len(markets),
        "trades",
        sum(len(m["trades"]) for m in markets),
        "spot secs",
        len(prices),
        flush=True,
    )


if __name__ == "__main__":
    CACHE.mkdir(parents=True, exist_ok=True)
    days = int(sys.argv[1]) if len(sys.argv) > 1 else 7
    today = int(time.time()) // DAY * DAY
    for back in range(1, days + 1):
        fetch_day(today - back * DAY)
