"""Shared helpers for the pm_profit_mechanical research scripts.

Read-only public Polymarket endpoints, a generic User-Agent, modest request rates and
retries with back-off. Nothing here holds a key or places an order.
"""

from __future__ import annotations

import json
import pathlib
import time
from typing import Any

import httpx

CACHE = pathlib.Path(__file__).parent / ".cache" / "pm_profit_mechanical"
CACHE.mkdir(parents=True, exist_ok=True)
GAMMA = "https://gamma-api.polymarket.com"
CLOB = "https://clob.polymarket.com"
HEADERS = {"User-Agent": "research-client/1.0", "Accept-Encoding": "gzip"}
MIN_INTERVAL = 0.12
BOOK_BATCH = 500

_client = httpx.Client(headers=HEADERS, timeout=30.0)
_last = [0.0]


def get(
    url: str, params: dict[str, Any] | None = None, method: str = "GET", body: Any = None
) -> Any:
    for attempt in range(6):
        wait = MIN_INTERVAL - (time.time() - _last[0])
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        try:
            if method == "POST":
                r = _client.post(url, json=body)
            else:
                r = _client.get(url, params=params)
            if r.status_code == 200:
                return r.json()
            if r.status_code in (429, 500, 502, 503, 504):
                time.sleep(2**attempt)
                continue
            return None
        except (httpx.HTTPError, json.JSONDecodeError):
            time.sleep(2**attempt)
    return None


def active_events() -> list[dict]:
    events: list[dict] = []
    cursor = None
    while True:
        params: dict[str, Any] = {"closed": "false", "limit": 500}
        if cursor:
            params["after_cursor"] = cursor
        page = get(f"{GAMMA}/events/keyset", params)
        if not page:
            break
        events.extend(page.get("events") or page.get("data") or [])
        cursor = page.get("next_cursor")
        if not cursor:
            break
    return events


def books(token_ids: list[str]) -> dict[str, dict]:
    """Best levels per token: asks ascending, bids descending, as (price, size) floats."""
    out: dict[str, dict] = {}
    for i in range(0, len(token_ids), BOOK_BATCH):
        chunk = token_ids[i : i + BOOK_BATCH]
        res = get(f"{CLOB}/books", method="POST", body=[{"token_id": t} for t in chunk]) or []
        for b in res:
            asks = sorted((float(x["price"]), float(x["size"])) for x in b.get("asks", []))
            bids = sorted(
                ((float(x["price"]), float(x["size"])) for x in b.get("bids", [])), reverse=True
            )
            out[b["asset_id"]] = {
                "asks": asks,
                "bids": bids,
                "ts": int(b.get("timestamp", 0)) / 1000,
            }
    return out


def fee_per_share(market: dict, price: float) -> float:
    """Taker fee per share from the market's own schedule: rate * (p(1-p))^exponent."""
    if not market.get("feesEnabled"):
        return 0.0
    fs = market.get("feeSchedule") or {}
    rate = float(fs.get("rate") or 0.0)
    exp = float(fs.get("exponent") or 1.0)
    return rate * (price * (1.0 - price)) ** exp


def tokens(market: dict) -> list[str]:
    raw = market.get("clobTokenIds")
    if not raw:
        return []
    return json.loads(raw) if isinstance(raw, str) else list(raw)


def save(name: str, obj: Any) -> pathlib.Path:
    p = CACHE / name
    p.write_text(json.dumps(obj))
    return p
