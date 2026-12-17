"""What the collar advisor reads, through its node's egress proxy: from OKX's public REST
endpoints the index's daily closes, the index now and the option chain; from alternative.me
the Crypto Fear & Greed index, one public number a day. No key is used and nothing here
places, amends or cancels an order.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import httpx

from collar_rule import DailyPrice, Mood, OptionContract, OptionKind, OptionQuote

BASE_URL = "https://www.okx.com"
MOOD_URL = "https://api.alternative.me/fng/"
HTTP_TIMEOUT_SECS = 10.0
# OKX answers the default client user agents with 403.
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"
DAILY_BAR = "1Dutc"
CANDLE_PAGE = 100
# The venue allows ten candle requests in two seconds; a long history stays under that.
LONG_HISTORY_PAUSE_SECS = 0.25


class OkxError(Exception):
    pass


def _positive(raw: Any) -> Decimal | None:
    value = Decimal(raw) if raw not in (None, "") else None
    return value if value and value > 0 else None


class Reads:
    def __init__(self, demo: bool) -> None:
        # Demo and live have separate books, so the demo header applies to public reads too.
        headers = {"User-Agent": USER_AGENT, **({"x-simulated-trading": "1"} if demo else {})}
        # httpx follows HTTPS_PROXY, which the runner points at the egress proxy.
        self._okx = httpx.Client(base_url=BASE_URL, timeout=HTTP_TIMEOUT_SECS, headers=headers)
        self._other = httpx.Client(timeout=HTTP_TIMEOUT_SECS)

    def close(self) -> None:
        self._okx.close()
        self._other.close()

    def _get(self, path: str, params: dict[str, str]) -> list[Any]:
        response = self._okx.get(path, params=params)
        response.raise_for_status()
        body = response.json()
        if body.get("code") != "0":
            raise OkxError(f"{path}: code {body.get('code')} {body.get('msg')}")
        data: list[Any] = body["data"]
        return data

    def daily_index_closes(self, index_symbol: str, days: int) -> list[DailyPrice]:
        """The index at the end of each of the last `days` completed UTC days."""
        found: dict[int, Decimal] = {}
        after = ""
        for page in range(days // CANDLE_PAGE + 2):
            if page:
                time.sleep(LONG_HISTORY_PAUSE_SECS)
            params = {"instId": index_symbol, "bar": DAILY_BAR, "limit": str(CANDLE_PAGE)}
            if after:
                params["after"] = after
            rows = self._get("/api/v5/market/history-index-candles", params)
            if not rows:
                break
            for row in rows:
                # The last field marks a finished candle; today's is still moving.
                if row[5] == "1":
                    found[int(row[0])] = Decimal(row[4])
            after = rows[-1][0]
            if len(found) >= days:
                break
        return [
            DailyPrice(datetime.fromtimestamp(ts / 1000, UTC).date(), price)
            for ts, price in sorted(found.items())[-days:]
        ]

    def index_price(self, index_symbol: str) -> Decimal:
        rows = self._get("/api/v5/market/index-tickers", {"instId": index_symbol})
        return Decimal(rows[0]["idxPx"])

    def option_chain(self, family: str) -> list[OptionQuote]:
        """Every listed option of a family with its bid and offer."""
        scope = {"instType": "OPTION", "instFamily": family}
        tickers = {r["instId"]: r for r in self._get("/api/v5/market/tickers", scope)}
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
            )
            ticker = tickers.get(symbol, {})
            quotes.append(
                OptionQuote(
                    contract, _positive(ticker.get("bidPx")), _positive(ticker.get("askPx"))
                )
            )
        return quotes

    def fear_greed(self) -> Mood:
        response = self._other.get(MOOD_URL, params={"limit": "1"})
        response.raise_for_status()
        row = response.json()["data"][0]
        return Mood(
            day=datetime.fromtimestamp(int(row["timestamp"]), UTC).date(),
            value=int(row["value"]),
            label=row["value_classification"],
        )
