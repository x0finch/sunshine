"""Deribit's 30-day implied volatility index (DVOL), read from its public API.

OKX publishes no history of implied volatility, and the trend rule ranks today's level
against the last year. Advice only: nothing on the order path depends on this.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import httpx

URL = "https://www.deribit.com/api/v2/public/get_volatility_index_data"
HTTP_TIMEOUT_SECS = 20.0
HOUR_SECS = 3600
MAX_PAGES = 40
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"


def daily_volatility(
    currency: str, days: int, hour: int, now: datetime, client: httpx.Client | None = None
) -> dict[date, float]:
    """The index at `hour` UTC for each of the last `days` days, as a fraction (0.45)."""
    own = client is None
    http = client or httpx.Client(timeout=HTTP_TIMEOUT_SECS, headers={"User-Agent": USER_AGENT})
    try:
        end = int(now.timestamp() * 1000)
        start = int((now - timedelta(days=days + 1)).timestamp() * 1000)
        out: dict[date, float] = {}
        for _ in range(MAX_PAGES):
            response = http.get(
                URL,
                params={
                    "currency": currency,
                    "start_timestamp": start,
                    "end_timestamp": end,
                    "resolution": HOUR_SECS,
                },
            )
            response.raise_for_status()
            result = response.json()["result"]
            for ts, opened, *_rest in result["data"]:
                when = datetime.fromtimestamp(ts / 1000, UTC)
                if when.hour == hour:
                    out[when.date()] = float(opened) / 100
            # The API pages backwards from the end of the range.
            end = result.get("continuation")
            if not end:
                break
        return out
    finally:
        if own:
            http.close()
