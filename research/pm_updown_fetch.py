"""Cache Polymarket BTC 5-minute Up/Down markets: every trade, the result, and 1s spot.

    uv run python research/pm_updown_fetch.py 7      # the last 7 full UTC days

One file per day under research/.cache/pm/. Trades and results come through the
framework's `PolymarketDataLoader` (public, no keys), and one-second BTC-USDT closes from
OKX stand in for the Chainlink stream the markets settle on (no public history exists for that).
"""

from __future__ import annotations

import asyncio
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from nautilus_trader.adapters.polymarket import PolymarketDataLoader
from nautilus_trader.model import AggressorSide

CACHE = pathlib.Path(__file__).parent / ".cache" / "pm"
CANDLES = "https://www.okx.com/api/v5/market/history-candles"
WINDOW = 300
DAY = 86_400
MARKETS_AT_ONCE = 6
OUTCOME_INDEXES = (0, 1)
NANOS = 1_000_000_000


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


async def market(start: int, gate: asyncio.Semaphore):
    """One resolved market: its result and every trade, through the framework's loader."""
    slug = f"btc-updown-5m-{start}"
    async with gate:
        for attempt in range(4):
            try:
                info = await PolymarketDataLoader.query_market_by_slug(slug)
                prices = json.loads(info.get("outcomePrices") or "[]")
                if not info.get("closed") or not prices or prices[0] not in ("0", "1"):
                    return None
                trades = []
                for index in OUTCOME_INDEXES:
                    loader = await PolymarketDataLoader.from_market_slug(slug, token_index=index)
                    trades += [
                        [
                            tick.ts_event // NANOS - start,
                            index,
                            "BUY" if tick.aggressor_side == AggressorSide.BUY else "SELL",
                            float(tick.price),
                            float(tick.size),
                        ]
                        for tick in await loader.load_trades()
                    ]
                return {"start": start, "up_won": prices[0] == "1", "trades": trades}
            except (RuntimeError, ValueError, OSError):
                await asyncio.sleep(1.5 * (attempt + 1))
    return None


async def markets_of(day_start: int):
    gate = asyncio.Semaphore(MARKETS_AT_ONCE)
    starts = range(day_start, day_start + DAY, WINDOW)
    return [m for m in await asyncio.gather(*(market(s, gate) for s in starts)) if m]


def spot(until_ms: int):
    page = get(CANDLES, instId="BTC-USDT", bar="1s", after=str(until_ms), limit="100")
    return [(int(c[0]) // 1000, float(c[4])) for c in (page or {}).get("data", [])]


def fetch_day(day_start: int) -> None:
    target = CACHE / f"{time.strftime('%Y-%m-%d', time.gmtime(day_start))}.json"
    if target.exists():
        return
    markets = asyncio.run(markets_of(day_start))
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
