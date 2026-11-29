"""Chainlink reference prices from Polymarket's public real-time feed.

The framework's own Chainlink streams (`PolymarketCryptoPrice`, `PolymarketCryptoTwap`)
need venue API credentials, which a validation environment must not hold. This feed needs
none. It delivers about one sample a second and drops some, so consumers check coverage.
"""

from __future__ import annotations

import json
import logging
import threading
from typing import Any

from websockets.exceptions import WebSocketException
from websockets.sync.client import connect

from arb.core.tape import PriceTape

log = logging.getLogger(__name__)

URL = "wss://ws-live-data.polymarket.com"
TOPIC = "crypto_prices_chainlink"
# The server stops publishing to a client that does not ping.
PING_INTERVAL_SECS = 5.0
SILENCE_SECS = 20.0
RECONNECT_SECS = 1.0


def subscription(symbol: str) -> str:
    # The server compares the filter as text: it must be compact JSON.
    filters = json.dumps({"symbol": symbol}, separators=(",", ":"))
    return json.dumps(
        {
            "action": "subscribe",
            "subscriptions": [{"topic": TOPIC, "type": "*", "filters": filters}],
        }
    )


def parse(raw: str | bytes, symbol: str) -> list[tuple[int, float]]:
    """(timestamp in ms, price) for every sample in a message; empty for anything else."""
    if not raw:
        return []
    try:
        message = json.loads(raw)
    except ValueError:
        return []
    payload: Any = message.get("payload") if isinstance(message, dict) else None
    if not isinstance(payload, dict) or payload.get("symbol", symbol) != symbol:
        return []
    # A snapshot carries a list under "data"; an update is one sample.
    rows = payload.get("data") or ([payload] if "value" in payload else [])
    samples = []
    for row in rows:
        try:
            samples.append((int(row["timestamp"]), float(row["value"])))
        except (KeyError, TypeError, ValueError):
            continue
    return samples


class ChainlinkFeed:
    def __init__(self, tape: PriceTape, symbol: str) -> None:
        self._tape = tape
        self._symbol = symbol
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="chainlink-feed", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self, timeout_secs: float = 5.0) -> None:
        self._stop.set()
        self._thread.join(timeout_secs)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self._stream()
            except (OSError, TimeoutError, WebSocketException) as error:
                log.warning("chainlink feed reconnecting: %r", error)
            except Exception:
                # The thread must outlive anything: without it the strategy goes blind.
                log.exception("chainlink feed failed unexpectedly, reconnecting")
            self._stop.wait(RECONNECT_SECS)

    def _stream(self) -> None:
        with connect(URL, ping_interval=PING_INTERVAL_SECS, open_timeout=15) as socket:
            socket.send(subscription(self._symbol))
            while not self._stop.is_set():
                for ts_ms, price in parse(socket.recv(timeout=SILENCE_SECS), self._symbol):
                    self._tape.add(ts_ms, price)
