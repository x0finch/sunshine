from __future__ import annotations

import base64
import hashlib
import hmac
import os
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import httpx

from arb.core.quote_board import Snapshot
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote
from arb.items.contracts import okx_dead_key_codes

BASE_URL = "https://www.okx.com"
HTTP_TIMEOUT_SECS = 10.0
# OKX answers the default client user agents with 403.
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"
DAY_MS = 86_400_000
# Hourly, so any whole-hour check time has a candle that opens on it.
CANDLE_BAR = "1H"
DAILY_BAR = "1Dutc"
CANDLE_PAGE = 100
MAX_CANDLE_PAGES = 12
# The venue allows ten candle requests in two seconds, shared with the poller's own
# reads; a long history stays under that.
LONG_HISTORY_PAUSE_SECS = 0.25


class OkxError(Exception):
    def __init__(self, message: str, code: str | None = None) -> None:
        super().__init__(message)
        # The venue's own error code, when it answered with one.
        self.code = code


# OKX's code for an instrument id it does not list.
UNKNOWN_INSTRUMENT = "51001"


@dataclass(frozen=True, slots=True)
class WorkingOrder:
    """An order working at the venue, as its order list shows it."""

    instrument: str
    # Empty for an order placed without one (by hand on the venue's site, for instance).
    client_order_id: str
    side: str
    size: Decimal


@dataclass(frozen=True, slots=True)
class AccountSnapshot:
    ts: datetime
    equity: Decimal | None
    margin_ratio: Decimal | None
    # Signed contracts by venue instrument id, e.g. "BTC-USD-261204-90000-P".
    positions: dict[str, Decimal]
    # Venue-reported floating profit on the option positions, in coin.
    unrealized: Decimal = Decimal(0)
    # The venue's average open price of each position, where it reports one.
    avg_prices: dict[str, Decimal] = field(default_factory=dict)


def _decimal(raw: Any) -> Decimal | None:
    return Decimal(raw) if raw not in (None, "") else None


def _contract(row: dict[str, Any], family: str) -> OptionContract:
    return OptionContract(
        instrument_id=row["instId"],
        family=family,
        kind=OptionKind.PUT if row["optType"] == "P" else OptionKind.CALL,
        strike=Decimal(row["stk"]),
        expiry=datetime.fromtimestamp(int(row["expTime"]) / 1000, UTC),
        multiplier=Decimal(row["ctVal"]) * Decimal(row["ctMult"]),
        lot_size=Decimal(row["lotSz"]),
        min_quantity=Decimal(row["minSz"]),
        price_tick=Decimal(row["tickSz"]),
    )


def auth_headers(api_key: str, secret: str, passphrase: str, request_path: str) -> dict[str, str]:
    timestamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    digest = hmac.new(
        secret.encode(), f"{timestamp}GET{request_path}".encode(), hashlib.sha256
    ).digest()
    return {
        "OK-ACCESS-KEY": api_key,
        "OK-ACCESS-SIGN": base64.b64encode(digest).decode(),
        "OK-ACCESS-TIMESTAMP": timestamp,
        "OK-ACCESS-PASSPHRASE": passphrase,
    }


@dataclass(frozen=True)
class DeadKey:
    """OKX's definite word that a key cannot be used: revoked, unknown, frozen, its IP list not
    admitting this machine (contracts/okx_key_errors.json). `reason` names which."""

    reason: str
    # OKX's code; compared by `reason` alone.
    code: str | None = field(default=None, compare=False)


# OKX's code for a key asked at the other environment's endpoint (contracts/okx_key_errors.json).
OTHER_ENVIRONMENT = "50101"
# Where a holder's key check puts the environment whose endpoint answered; OKX's own answer
# has no field of this name.
ANSWERED_ENV = "answered_env"


def key_config(
    api_key: str, secret: str, passphrase: str, demo: bool
) -> dict[str, Any] | DeadKey | None:
    """What the venue says of a key it is given (`/api/v5/account/config`): its account, a
    `DeadKey`, or None without an answer (no connection, a timeout, an HTTP 5xx, or any error
    code not in contracts/okx_key_errors.json, such as a rate limit).

    Used before a key is stored, so the key is passed in and kept nowhere.
    """
    path = "/api/v5/account/config"
    headers = {"User-Agent": USER_AGENT, **auth_headers(api_key, secret, passphrase, path)}
    if demo:
        headers["x-simulated-trading"] = "1"
    try:
        response = httpx.get(
            (os.environ.get("OKX_REST_BASE_URL") or BASE_URL) + path,
            headers=headers,
            timeout=HTTP_TIMEOUT_SECS,
        )
        body = response.json()
    except (httpx.HTTPError, ValueError):
        return None
    if response.status_code >= 500 or not isinstance(body, dict):
        return None
    code = str(body.get("code"))
    if response.status_code == 200 and code == "0":
        data = body.get("data")
        # A body of another shape says nothing about the key.
        if isinstance(data, list) and data and isinstance(data[0], dict):
            row: dict[str, Any] = data[0]
            return row
        return None
    # OKX answers a refused key with an HTTP 401 and its code in the body.
    dead = okx_dead_key_codes().get(code)
    return None if dead is None else DeadKey(dead, code)


def key_config_either_env(
    api_key: str, secret: str, passphrase: str
) -> dict[str, Any] | DeadKey | None:
    """`key_config` at the live endpoint, and at the demo one only when live says the key is
    not for it (50101); the answer carries the environment that answered as `ANSWERED_ENV`.

    A key is either a live key or a demo key at OKX, so the environment is learnt from the key
    and never chosen for it. Live is asked first: a live key is never sent to the demo endpoint.
    """
    answer = key_config(api_key, secret, passphrase, demo=False)
    env = "live"
    if isinstance(answer, DeadKey) and answer.code == OTHER_ENVIRONMENT:
        answer = key_config(api_key, secret, passphrase, demo=True)
        env = "demo"
    if isinstance(answer, dict):
        return {**answer, ANSWERED_ENV: env}
    return answer


def answered_env(config: Any) -> str | None:
    """The environment a key check found the key in, or None when it does not say."""
    if not isinstance(config, Mapping):
        return None
    env = config.get(ANSWERED_ENV)
    return env if env in ("demo", "live") else None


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
            # Only a local rehearsal points this at a fake venue.
            base_url=os.environ.get("OKX_REST_BASE_URL") or BASE_URL,
            timeout=HTTP_TIMEOUT_SECS,
            headers={"User-Agent": USER_AGENT},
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
            code = str(body.get("code"))
            raise OkxError(f"{path}: code {code} {body.get('msg')}", code)
        data: list[Any] = body["data"]
        return data

    def _auth_headers(self, request_path: str) -> dict[str, str]:
        # Read at call time and kept out of attributes so the secret is never retained.
        return auth_headers(
            os.environ["OKX_API_KEY"],
            os.environ["OKX_API_SECRET"],
            os.environ["OKX_API_PASSPHRASE"],
            request_path,
        )

    def key_permissions(self) -> str:
        """The requesting key's permissions, for example "read_only" (docs/findings.md)."""
        rows = self._get("/api/v5/account/config", {}, signed=True)
        return str(rows[0].get("perm", "")) if rows else ""

    def daily_index_prices(
        self, index_symbol: str, days: int, max_pages: int = MAX_CANDLE_PAGES
    ) -> list[DailyPrice]:
        """Index price at the daily check time for the most recent `days` days.

        OKX daily candles open at 16:00 or 00:00 UTC, so the value is the open of the
        intraday candle that starts at the check time.
        """
        found: dict[int, Decimal] = {}
        after = ""
        for page in range(max_pages):
            if page and max_pages > MAX_CANDLE_PAGES:
                time.sleep(LONG_HISTORY_PAUSE_SECS)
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
            rows = self._get("/api/v5/market/history-index-candles", params, signed=False)
            if not rows:
                break
            for row in rows:
                # The last field marks a finished candle; today's is still moving.
                if row[5] == "1":
                    found[int(row[0])] = Decimal(row[4])
            after = rows[-1][0]
            if len(found) >= days:
                break
        latest = sorted(found.items())[-days:]
        return [
            DailyPrice(datetime.fromtimestamp(ts / 1000, UTC).date(), price) for ts, price in latest
        ]

    def index_price(self, index_symbol: str) -> Decimal:
        rows = self._get("/api/v5/market/index-tickers", {"instId": index_symbol}, signed=False)
        return Decimal(rows[0]["idxPx"])

    def option_chain(self, family: str) -> list[OptionQuote]:
        """Every listed option of a family with its offer and delta, from public endpoints.

        For advice only: the trading path reads its quotes from the framework's streams.
        """
        scope = {"instType": "OPTION", "instFamily": family}
        tickers = {r["instId"]: r for r in self._get("/api/v5/market/tickers", scope, False)}
        greeks = {
            r["instId"]: r
            for r in self._get("/api/v5/public/opt-summary", {"instFamily": family}, False)
        }
        marks = {r["instId"]: r for r in self._get("/api/v5/public/mark-price", scope, False)}
        now = datetime.now(UTC)
        quotes = []
        for row in self._get("/api/v5/public/instruments", scope, signed=False):
            if row.get("state") != "live":
                continue
            symbol = row["instId"]
            contract = _contract(row, family)
            ticker = tickers.get(symbol, {})
            bid, ask = _decimal(ticker.get("bidPx")), _decimal(ticker.get("askPx"))
            quotes.append(
                OptionQuote(
                    contract=contract,
                    bid=bid if bid and bid > 0 else None,
                    ask=ask if ask and ask > 0 else None,
                    # The Black-Scholes delta, not the venue's coin-margined one.
                    delta=_decimal(greeks.get(symbol, {}).get("deltaBS")),
                    mark=_decimal(marks.get(symbol, {}).get("markPx")),
                    ts=now,
                )
            )
        return quotes

    def instrument(self, symbol: str, family: str) -> OptionContract | None:
        """One option's terms from the venue's definition, or None if it is not listed."""
        try:
            rows = self._get(
                "/api/v5/public/instruments",
                {"instType": "OPTION", "instFamily": family, "instId": symbol},
                signed=False,
            )
        except OkxError as error:
            # Asked for one id, OKX answers an error, not an empty list, when it lists none.
            if error.code == UNKNOWN_INSTRUMENT:
                return None
            raise
        row = next((r for r in rows if r.get("instId") == symbol), None)
        if row is None or row.get("state", "live") != "live":
            return None
        return _contract(row, family)

    def option_quote(self, contract: OptionContract) -> OptionQuote:
        """Book, mark and Black-Scholes delta of one option, as the venue has them now."""
        snap = self.snapshot(contract.instrument_id)
        greeks = self._get(
            "/api/v5/public/opt-summary", {"instFamily": contract.family}, signed=False
        )
        row: dict[str, Any] = next(
            (r for r in greeks if r.get("instId") == contract.instrument_id), {}
        )
        delta = _decimal(row.get("deltaBS"))
        return OptionQuote(
            contract=contract,
            bid=snap.bid,
            ask=snap.ask,
            delta=delta,
            mark=snap.mark,
            ts=snap.ts,
            greeks_ts=snap.ts if delta is not None else None,
        )

    def snapshot(self, symbol: str) -> Snapshot:
        """Top of book and mark of one contract, as the venue has them right now.

        Demo and live have separate books, so the demo header applies to these public
        endpoints too.
        """
        ticker = self._get("/api/v5/market/ticker", {"instId": symbol}, signed=False)
        marks = self._get(
            "/api/v5/public/mark-price", {"instType": "OPTION", "instId": symbol}, signed=False
        )
        row = ticker[0] if ticker else {}
        bid, ask = _decimal(row.get("bidPx")), _decimal(row.get("askPx"))
        return Snapshot(
            bid=bid if bid and bid > 0 else None,
            ask=ask if ask and ask > 0 else None,
            mark=_decimal(marks[0].get("markPx")) if marks else None,
            ts=datetime.now(UTC),
        )

    def working_orders(self, family: str) -> list[WorkingOrder]:
        """The account's orders still working at the venue, of any placer."""
        rows = self._get(
            "/api/v5/trade/orders-pending",
            {"instType": "OPTION", "instFamily": family},
            signed=True,
        )
        return [
            WorkingOrder(
                instrument=str(row["instId"]),
                client_order_id=str(row.get("clOrdId") or ""),
                side=str(row.get("side", "")),
                size=_decimal(row.get("sz")) or Decimal(0),
            )
            for row in rows
        ]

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
        cost: dict[str, Decimal] = {}
        unrealized = Decimal(0)
        for row in rows:
            size = _decimal(row.get("pos"))
            if size:
                positions[row["instId"]] = positions.get(row["instId"], Decimal(0)) + size
                unrealized += _decimal(row.get("upl")) or Decimal(0)
                avg = _decimal(row.get("avgPx"))
                if avg is not None:
                    cost[row["instId"]] = cost.get(row["instId"], Decimal(0)) + abs(size) * avg
        # Weighted by size where the venue reports more than one row for an instrument.
        avg_prices = {
            i: cost[i] / abs(positions[i]) for i in cost if positions.get(i, Decimal(0)) != 0
        }
        return AccountSnapshot(
            datetime.now(UTC), equity, margin_ratio, positions, unrealized, avg_prices
        )
