"""What the advisor reads, all of it public, through its node's egress proxy: from OKX the
index at the daily check time and the option chain; from Deribit its 30-day implied
volatility index (DVOL).

OKX publishes no history of implied volatility, and the rule ranks today's level against the
last year. Nothing here places, amends or cancels an order.
"""

from __future__ import annotations

import math
import time as clock
from collections.abc import Callable
from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from typing import Any

import httpx

from trend_rule import DailyPrice, OptionContract, OptionKind, OptionQuote

OKX_URL = "https://www.okx.com"
OKX_TIMEOUT_SECS = 10.0
DERIBIT_URL = "https://www.deribit.com/api/v2/public/get_volatility_index_data"
DERIBIT_TIMEOUT_SECS = 20.0
# OKX answers the default client user agents with 403.
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"
DAY_MS = 86_400_000
HOUR_SECS = 3600
# Hourly, so any whole-hour check time has a candle that opens on it.
CANDLE_BAR = "1H"
CANDLE_PAGE = 100
# A long history is many pages: a pause between them keeps under the venue's rate limit.
PAGE_PAUSE_SECS = 0.25
MAX_VOLATILITY_PAGES = 40


class OkxError(Exception):
    pass


def _decimal(raw: Any) -> Decimal | None:
    return Decimal(raw) if raw not in (None, "") else None


def _positive(raw: Any) -> Decimal | None:
    value = _decimal(raw)
    return value if value and value > 0 else None


class OkxPublic:
    def __init__(
        self,
        demo: bool,
        check_time: time,
        transport: httpx.BaseTransport | None = None,
        pause: Callable[[float], None] = clock.sleep,
    ) -> None:
        self._check_time_ms = (check_time.hour * 3600 + check_time.minute * 60) * 1000
        self._pause = pause
        # Demo and live have separate books, so the demo header applies to public reads too.
        headers = {"User-Agent": USER_AGENT, **({"x-simulated-trading": "1"} if demo else {})}
        # httpx follows HTTPS_PROXY, which the runner points at the egress proxy.
        self._client = httpx.Client(
            base_url=OKX_URL, timeout=OKX_TIMEOUT_SECS, headers=headers, transport=transport
        )

    def close(self) -> None:
        self._client.close()

    def _get(self, path: str, params: dict[str, str]) -> list[Any]:
        response = self._client.get(path, params=params)
        response.raise_for_status()
        body = response.json()
        if body.get("code") != "0":
            raise OkxError(f"{path}: code {body.get('code')} {body.get('msg')}")
        data: list[Any] = body["data"]
        return data

    def daily_index_prices(self, index_symbol: str, days: int) -> list[DailyPrice]:
        """The index at the daily check time for the most recent `days` days: the open of the
        hourly candle that starts at the check time (OKX's daily candles open at 16:00 or
        00:00 UTC)."""
        found: dict[int, Decimal] = {}
        after = ""
        for page in range(math.ceil(days * 24 / CANDLE_PAGE) + 2):
            if page:
                self._pause(PAGE_PAUSE_SECS)
            params = {"instId": index_symbol, "bar": CANDLE_BAR, "limit": str(CANDLE_PAGE)}
            if after:
                params["after"] = after
            rows = self._get("/api/v5/market/history-index-candles", params)
            if not rows:
                break
            for row in rows:
                if int(row[0]) % DAY_MS == self._check_time_ms:
                    found[int(row[0])] = Decimal(row[1])
            after = rows[-1][0]
            if len(found) >= days:
                break
        return [
            DailyPrice(datetime.fromtimestamp(ts / 1000, UTC).date(), price)
            for ts, price in sorted(found.items())[-days:]
        ]

    def option_chain(self, family: str) -> list[OptionQuote]:
        """Every listed option of a family with its offer and Black-Scholes delta (not the
        venue's coin-margined one), named as the venue names it."""
        scope = {"instType": "OPTION", "instFamily": family}
        tickers = {r["instId"]: r for r in self._get("/api/v5/market/tickers", scope)}
        greeks = {
            r["instId"]: r for r in self._get("/api/v5/public/opt-summary", {"instFamily": family})
        }
        marks = {r["instId"]: r for r in self._get("/api/v5/public/mark-price", scope)}
        quotes = []
        for row in self._get("/api/v5/public/instruments", scope):
            if row.get("state") != "live":
                continue
            symbol = row["instId"]
            contract = OptionContract(
                instrument_id=symbol,
                kind=OptionKind.PUT if row["optType"] == "P" else OptionKind.CALL,
                strike=Decimal(row["stk"]),
                expiry=datetime.fromtimestamp(int(row["expTime"]) / 1000, UTC),
                multiplier=Decimal(row["ctVal"]) * Decimal(row["ctMult"]),
                lot_size=Decimal(row["lotSz"]),
                min_quantity=Decimal(row["minSz"]),
                price_tick=Decimal(row["tickSz"]),
            )
            ticker = tickers.get(symbol, {})
            quotes.append(
                OptionQuote(
                    contract=contract,
                    bid=_positive(ticker.get("bidPx")),
                    ask=_positive(ticker.get("askPx")),
                    delta=_decimal(greeks.get(symbol, {}).get("deltaBS")),
                    mark=_decimal(marks.get(symbol, {}).get("markPx")),
                )
            )
        return quotes


class Deribit:
    def __init__(self, transport: httpx.BaseTransport | None = None) -> None:
        self._client = httpx.Client(
            timeout=DERIBIT_TIMEOUT_SECS, headers={"User-Agent": USER_AGENT}, transport=transport
        )

    def close(self) -> None:
        self._client.close()

    def daily_volatility(
        self, currency: str, days: int, hour: int, now: datetime
    ) -> dict[date, float]:
        """The index at `hour` UTC for each of the last `days` days, as a fraction (0.45)."""
        end = int(now.timestamp() * 1000)
        start = int((now - timedelta(days=days + 1)).timestamp() * 1000)
        out: dict[date, float] = {}
        for _ in range(MAX_VOLATILITY_PAGES):
            response = self._client.get(
                DERIBIT_URL,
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
