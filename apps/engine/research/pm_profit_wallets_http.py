"""Cached, rate-limited GET for Polymarket's public read-only APIs.

Every response is cached on disk under research/.cache/pm_profit_wallets/http/
so analysis can be re-run without touching the network.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

CACHE = Path(__file__).resolve().parent / ".cache" / "pm_profit_wallets" / "http"
CACHE.mkdir(parents=True, exist_ok=True)
DATA = "https://data-api.polymarket.com/v2"
GAMMA = "https://gamma-api.polymarket.com"
USER_AGENT = "research-client/1.0"
MIN_INTERVAL_S = 0.1  # at most ~10 req/s; the documented v2 limit is 800 per 10 s

_lock = threading.Lock()
_last = [0.0]


def _throttle() -> None:
    with _lock:
        wait = _last[0] + MIN_INTERVAL_S - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.monotonic()


def get(
    base: str, path: str, params: dict[str, Any] | None = None, *, refresh: bool = False
) -> Any:
    query = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None})
    url = f"{base}{path}" + (f"?{query}" if query else "")
    key = CACHE / (hashlib.sha1(url.encode()).hexdigest() + ".json")
    if key.exists() and not refresh:
        try:
            return json.loads(key.read_text())
        except json.JSONDecodeError:
            pass  # a run killed mid-write leaves a truncated file; fetch again
    delay = 5.0
    for attempt in range(8):
        _throttle()
        req = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.loads(resp.read())
            key.write_text(json.dumps(body))
            return body
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < 7:
                retry_after = e.headers.get("Retry-After") if e.headers else None
                time.sleep(float(retry_after) if retry_after and retry_after.isdigit() else delay)
                delay = min(delay * 2, 120)
                continue
            if e.code in (400, 404):
                body = {"_error": e.code, "_detail": e.read()[:300].decode(errors="replace")}
                key.write_text(json.dumps(body))
                return body
            raise
        except (urllib.error.URLError, TimeoutError):
            if attempt < 7:
                time.sleep(delay)
                delay *= 2
                continue
            raise
    raise RuntimeError(url)


def time_paged(path: str, params: dict[str, Any], max_rows: int) -> list[dict]:
    """Walk a user feed (/trades, /activity) backwards by moving `end`.

    Following next_cursor on the user-anchored feeds returns an empty page or a
    400 ("user not provided"), so pages are cut by timestamp instead. `end` is
    inclusive: rows at the boundary second are dropped and re-read whole from
    the next page (identical fills in one transaction are real, so no de-dup).
    """
    rows: list[dict] = []
    end = params.get("end")
    limit = params.get("limit") or 100
    while len(rows) < max_rows:
        body = get(DATA, path, {**params, "end": end})
        page = body.get("data", []) if isinstance(body, dict) else []
        if end is not None:
            rows = [r for r in rows if r["timestamp"] > end]
        rows.extend(page)
        if len(page) < limit:
            break
        oldest = min(r["timestamp"] for r in page)
        # A full page inside one second cannot be split further; step past it.
        end = oldest if oldest != max(r["timestamp"] for r in page) else oldest - 1
        if params.get("start") and end < params["start"]:
            break
    return rows[:max_rows]


def paged(path: str, params: dict[str, Any], max_rows: int) -> list[dict]:
    """Follow next_cursor on a data-api v2 feed until max_rows or the end."""
    rows: list[dict] = []
    body = get(DATA, path, params)
    while True:
        if not isinstance(body, dict) or "data" not in body:
            return rows
        rows.extend(body["data"])
        cursor = (body.get("pagination") or {}).get("next_cursor")
        if not cursor or len(rows) >= max_rows:
            return rows[:max_rows] if len(rows) > max_rows else rows
        body = get(DATA, path, {"cursor": cursor})
