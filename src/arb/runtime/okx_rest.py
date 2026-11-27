from __future__ import annotations

import base64
import hashlib
import hmac
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import httpx

from arb.core.types import DailyPrice

BASE_URL = "https://www.okx.com"
HTTP_TIMEOUT_SECS = 10.0
# OKX answers the default client user agents with 403.
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"
DAY_MS = 86_400_000
# Hourly, so any whole-hour check time has a candle that opens on it.
CANDLE_BAR = "1H"
CANDLE_PAGE = 100
MAX_CANDLE_PAGES = 12


class OkxError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class AccountSnapshot:
    ts: datetime
    equity: Decimal | None
    margin_ratio: Decimal | None
    # Signed contracts by venue instrument id, e.g. "BTC-USD-261204-90000-P".
    positions: dict[str, Decimal]
    # Venue-reported floating profit on the option positions, in coin.
    unrealized: Decimal = Decimal(0)


@dataclass(frozen=True, slots=True)
class ChainRow:
    bid: Decimal | None
    ask: Decimal | None
    mark: Decimal | None
    delta: Decimal | None


@dataclass(frozen=True, slots=True)
class ChainSnapshot:
    ts: datetime
    rows: dict[str, ChainRow]


def _decimal(raw: Any) -> Decimal | None:
    return Decimal(raw) if raw not in (None, "") else None


class OkxRest:
    """The few OKX endpoints the framework adapter does not cover.

    The adapter drops venue equity and margin ratio, has no index candles and raises no
    event when an option settles, so those are read here. This client never places,
    amends or cancels an order.
    """

    def __init__(self, demo: bool, check_time_ms: int) -> None:
        self._demo = demo
        self._check_time_ms = check_time_ms
        self._client = httpx.Client(
            base_url=BASE_URL, timeout=HTTP_TIMEOUT_SECS, headers={"User-Agent": USER_AGENT}
        )

    def close(self) -> None:
        self._client.close()

    @staticmethod
    def has_credentials() -> bool:
        return all(
            os.environ.get(name) for name in ("OKX_API_KEY", "OKX_API_SECRET", "OKX_API_PASSPHRASE")
        )

    def _get(self, path: str, params: dict[str, str], signed: bool) -> list[Any]:
        request = self._client.build_request("GET", path, params=params)
        if self._demo:
            request.headers["x-simulated-trading"] = "1"
        if signed:
            request.headers.update(self._auth_headers(request.url.raw_path.decode()))
        response = self._client.send(request)
        response.raise_for_status()
        body = response.json()
        if body.get("code") != "0":
            raise OkxError(f"{path}: code {body.get('code')} {body.get('msg')}")
        data: list[Any] = body["data"]
        return data

    def _auth_headers(self, request_path: str) -> dict[str, str]:
        # Read at call time and kept out of attributes so the secret is never retained.
        timestamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
        digest = hmac.new(
            os.environ["OKX_API_SECRET"].encode(),
            f"{timestamp}GET{request_path}".encode(),
            hashlib.sha256,
        ).digest()
        return {
            "OK-ACCESS-KEY": os.environ["OKX_API_KEY"],
            "OK-ACCESS-SIGN": base64.b64encode(digest).decode(),
            "OK-ACCESS-TIMESTAMP": timestamp,
            "OK-ACCESS-PASSPHRASE": os.environ["OKX_API_PASSPHRASE"],
        }

    def daily_index_prices(self, index_symbol: str, days: int) -> list[DailyPrice]:
        """Index price at the daily check time for the most recent `days` days.

        OKX daily candles open at 16:00 or 00:00 UTC, so the value is the open of the
        intraday candle that starts at the check time.
        """
        found: dict[int, Decimal] = {}
        after = ""
        for _ in range(MAX_CANDLE_PAGES):
            params = {"instId": index_symbol, "bar": CANDLE_BAR, "limit": str(CANDLE_PAGE)}
            if after:
                params["after"] = after
            rows = self._get("/api/v5/market/history-index-candles", params, signed=False)
            if not rows:
                break
            for row in rows:
                ts = int(row[0])
                if ts % DAY_MS == self._check_time_ms:
                    found[ts] = Decimal(row[1])
            after = rows[-1][0]
            if len(found) >= days:
                break
        latest = sorted(found.items())[-days:]
        return [
            DailyPrice(datetime.fromtimestamp(ts / 1000, UTC).date(), price) for ts, price in latest
        ]

    def chain(self, family: str) -> ChainSnapshot:
        """Quotes, marks and Black-Scholes deltas for every option in the family.

        Three family-wide calls replace hundreds of per-contract stream subscriptions,
        which OKX throttles hard enough to starve the feed. Demo and live have separate
        books, so the demo header applies to these public endpoints too.
        """
        family_params = {"instType": "OPTION", "instFamily": family}
        tickers = self._get("/api/v5/market/tickers", family_params, signed=False)
        marks = self._get("/api/v5/public/mark-price", family_params, signed=False)
        summary = self._get("/api/v5/public/opt-summary", {"instFamily": family}, signed=False)
        mark_by_id = {row["instId"]: _decimal(row.get("markPx")) for row in marks}
        delta_by_id = {row["instId"]: _decimal(row.get("deltaBS")) for row in summary}
        rows = {
            row["instId"]: ChainRow(
                bid=_decimal(row.get("bidPx")),
                ask=_decimal(row.get("askPx")),
                mark=mark_by_id.get(row["instId"]),
                delta=delta_by_id.get(row["instId"]),
            )
            for row in tickers
        }
        return ChainSnapshot(datetime.now(UTC), rows)

    def account(self, currency: str, family: str) -> AccountSnapshot:
        balance = self._get("/api/v5/account/balance", {"ccy": currency}, signed=True)
        equity: Decimal | None = None
        margin_ratio: Decimal | None = None
        if balance:
            account = balance[0]
            margin_ratio = _decimal(account.get("mgnRatio"))
            for detail in account.get("details", []):
                if detail.get("ccy") == currency:
                    equity = _decimal(detail.get("eq"))
                    # Single-currency margin accounts report the ratio per currency.
                    margin_ratio = _decimal(detail.get("mgnRatio")) or margin_ratio
        rows = self._get(
            "/api/v5/account/positions", {"instType": "OPTION", "instFamily": family}, signed=True
        )
        positions: dict[str, Decimal] = {}
        unrealized = Decimal(0)
        for row in rows:
            size = _decimal(row.get("pos"))
            if size:
                positions[row["instId"]] = positions.get(row["instId"], Decimal(0)) + size
                unrealized += _decimal(row.get("upl")) or Decimal(0)
        return AccountSnapshot(datetime.now(UTC), equity, margin_ratio, positions, unrealized)
