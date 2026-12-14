"""What the seller reads from OKX's public REST endpoints, through its node's egress proxy:
the index at the daily check time and now, the option chain, and the book of the contracts
in focus.

The framework's OKX adapter has no index candles, so they are read here; the chain and the
book are read here too, so a decision rests on one consistent read of the venue. Nothing here
places, amends or cancels an order.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, time
from decimal import Decimal
from typing import Any

import httpx

from rule import DailyPrice, OptionContract, OptionKind, OptionQuote

log = logging.getLogger(__name__)

BASE_URL = "https://www.okx.com"
HTTP_TIMEOUT_SECS = 10.0
# OKX answers the default client user agents with 403.
USER_AGENT = "Mozilla/5.0 (compatible; arb-service)"
DAY_MS = 86_400_000
# Hourly, so any whole-hour check time has a candle that opens on it.
CANDLE_BAR = "1H"
CANDLE_PAGE = 100
MAX_CANDLE_PAGES = 12
FAILURES_BEFORE_ALERT = 6


class OkxError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Snapshot:
    """One contract's book and mark, read from the venue in a single request."""

    bid: Decimal | None
    ask: Decimal | None
    mark: Decimal | None


def _decimal(raw: Any) -> Decimal | None:
    return Decimal(raw) if raw not in (None, "") else None


def _positive(raw: Any) -> Decimal | None:
    value = _decimal(raw)
    return value if value and value > 0 else None


class OkxPublic:
    def __init__(self, demo: bool, check_time: time) -> None:
        self._check_time_ms = (check_time.hour * 3600 + check_time.minute * 60) * 1000
        # Demo and live have separate books, so the demo header applies to public reads too.
        headers = {"User-Agent": USER_AGENT, **({"x-simulated-trading": "1"} if demo else {})}
        # httpx follows HTTPS_PROXY, which the runner points at the egress proxy.
        self._client = httpx.Client(base_url=BASE_URL, timeout=HTTP_TIMEOUT_SECS, headers=headers)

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
        for _ in range(MAX_CANDLE_PAGES):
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

    def option_chain(self, family: str, venue: str) -> list[OptionQuote]:
        """Every listed option of a family with its book, mark and Black-Scholes delta (not the
        venue's coin-margined one), its instrument ids carrying the venue as the node's do."""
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
                instrument_id=f"{symbol}.{venue}",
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

    def index_price(self, index_symbol: str) -> Decimal | None:
        """The index right now, as the venue publishes it."""
        rows = self._get("/api/v5/market/index-tickers", {"instId": index_symbol})
        return _positive(rows[0].get("idxPx")) if rows else None

    def snapshot(self, symbol: str) -> Snapshot:
        """Top of book and mark of one contract, as the venue has them right now."""
        ticker = self._get("/api/v5/market/ticker", {"instId": symbol})
        marks = self._get("/api/v5/public/mark-price", {"instType": "OPTION", "instId": symbol})
        row = ticker[0] if ticker else {}
        return Snapshot(
            bid=_positive(row.get("bidPx")),
            ask=_positive(row.get("askPx")),
            mark=_decimal(marks[0].get("markPx")) if marks else None,
        )


class Poller:
    """Keeps the index history and the book of the contracts in focus (held, or being
    worked) fresh, on its own thread, so a slow request never stalls the node; readers get
    the last good read."""

    def __init__(
        self,
        okx: OkxPublic,
        index_symbol: str,
        history_days: int,
        check_time: time,
        interval_secs: float,
        on_error: Callable[[str], None],
    ) -> None:
        self._okx = okx
        self._index_symbol = index_symbol
        self._history_days = history_days
        self._check_time = check_time
        self._interval = interval_secs
        self._on_error = on_error
        self._lock = threading.Lock()
        self._history: list[DailyPrice] = []
        self._focus: frozenset[str] = frozenset()
        self._snapshots: dict[str, Snapshot] = {}
        self._spot: Decimal | None = None
        self._stop = threading.Event()
        self._failures = 0
        self._thread = threading.Thread(target=self._run, name="venue-poller", daemon=True)

    def start(self) -> None:
        self.refresh()
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(self._interval + 15)

    def set_focus(self, symbols: frozenset[str]) -> None:
        """Venue symbols whose book is read on every poll."""
        with self._lock:
            self._focus = symbols
            self._snapshots = {s: q for s, q in self._snapshots.items() if s in symbols}

    def snapshots(self) -> dict[str, Snapshot]:
        with self._lock:
            return dict(self._snapshots)

    def history(self) -> list[DailyPrice]:
        with self._lock:
            return list(self._history)

    def spot(self) -> Decimal | None:
        """The index at the last poll, for the report only: decisions use the daily price."""
        with self._lock:
            return self._spot

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            self.refresh()

    def _history_due(self, now: datetime) -> bool:
        latest = self._history[-1].day if self._history else None
        return latest is None or (now.time() >= self._check_time and latest < now.date())

    def refresh(self) -> None:
        try:
            if self._history_due(datetime.now(UTC)):
                history = self._okx.daily_index_prices(self._index_symbol, self._history_days)
                with self._lock:
                    self._history = history
            spot = self._okx.index_price(self._index_symbol)
            with self._lock:
                self._spot = spot
                focus = self._focus
            for symbol in sorted(focus):
                snapshot = self._okx.snapshot(symbol)
                with self._lock:
                    if symbol in self._focus:
                        self._snapshots[symbol] = snapshot
            self._failures = 0
        except (httpx.HTTPError, OkxError, KeyError, ValueError) as exc:
            self._failures += 1
            log.warning("venue poll failed: %s", type(exc).__name__)
            if self._failures == FAILURES_BEFORE_ALERT:
                self._on_error(f"venue polling has failed {self._failures} times in a row")
