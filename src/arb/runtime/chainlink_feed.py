"""Reference prices from Polymarket's PolyBolt stream.

Every price subscription there needs the venue's API credentials. The docs say prices
served by Chainlink (the source the markets resolve on) need a Chainlink key as well; on
2026-12-01 the server served them without one. The feed therefore asks for Chainlink
first and, only when told the key is required, falls back to a provider that needs none,
which is close to the resolution price but not the same number. Samples can be dropped,
so consumers check coverage.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from websockets.exceptions import WebSocketException
from websockets.sync.client import connect

from arb.core.tape import PriceTape

log = logging.getLogger(__name__)

URL = "wss://ws-live-v2.polymarket.com/ws"
CHANNEL = "price.crypto"
RESOLUTION_PROVIDER = "chainlink"
FALLBACK_PROVIDER = "pyth"
SILENCE_SECS = 20.0
RECONNECT_SECS = 1.0
# A refusal will not change by asking again quickly.
REFUSED_RETRY_SECS = 60.0
REPORT_AFTER_SECS = 120.0
KEY_REQUIRED = "chainlink_key_required"


class Refused(Exception):
    """The server answered with an error frame."""


@dataclass(frozen=True, slots=True)
class Credentials:
    api_key: str
    secret: str
    passphrase: str
    chainlink_key: str | None

    @staticmethod
    def from_env() -> Credentials | None:
        values = [
            os.environ.get(f"POLYBOLT_API_{part}") for part in ("KEY", "SECRET", "PASSPHRASE")
        ]
        if not all(values):
            return None
        chainlink = os.environ.get("CHAINLINK_API_KEY") or None
        return Credentials(str(values[0]), str(values[1]), str(values[2]), chainlink)


def channel_symbol(symbol: str) -> str:
    """The stream names a pair without its separator: `btc/usd` is `btcusd`."""
    return symbol.replace("/", "").lower()


def auth(credentials: Credentials) -> str:
    fields: dict[str, Any] = {
        "apiKey": credentials.api_key,
        "secret": credentials.secret,
        "passphrase": credentials.passphrase,
    }
    frame: dict[str, Any] = {"op": "auth", "rid": "auth", "auth": fields}
    if credentials.chainlink_key:
        frame["chainlink_api_key"] = credentials.chainlink_key
    return json.dumps(frame)


def subscription(symbol: str, provider: str) -> str:
    filter_ = {"symbol": channel_symbol(symbol), "provider": provider}
    return json.dumps(
        {
            "op": "subscribe",
            "rid": "prices",
            "subscriptions": [{"channel": CHANNEL, "filter": filter_}],
        }
    )


def parse(raw: str | bytes, symbol: str) -> list[tuple[int, float]]:
    """(timestamp in ms, price) for every sample in a frame; empty for anything else.

    Raises `Refused` on an error frame, carrying the server's code.
    """
    if not raw:
        return []
    try:
        frame = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(frame, dict):
        return []
    if frame.get("op") == "error":
        raise Refused(str(frame.get("code") or "unknown"))
    payload: Any = frame.get("payload")
    wanted = channel_symbol(symbol)
    if frame.get("channel") != CHANNEL or not isinstance(payload, dict):
        return []
    if payload.get("symbol", wanted) != wanted:
        return []
    # A snapshot carries the last two minutes under "data"; an update is one sample.
    rows = payload["data"] if isinstance(payload.get("data"), list) else [payload]
    samples = []
    for row in rows:
        try:
            samples.append((int(row["timestamp"]), float(row["value"])))
        except (KeyError, TypeError, ValueError):
            continue
    return samples


def authed(raw: str | bytes) -> bool:
    """Whether a frame acknowledges the credentials. Raises `Refused` on an error frame."""
    parse(raw, "")
    try:
        frame = json.loads(raw)
    except ValueError:
        return False
    return isinstance(frame, dict) and frame.get("op") == "authed"


class ChainlinkFeed:
    def __init__(
        self,
        tape: PriceTape,
        symbol: str,
        on_problem: Callable[[str], None] = lambda _text: None,
        credentials: Credentials | None = None,
    ) -> None:
        self._tape = tape
        self._symbol = symbol
        self._on_problem = on_problem
        self._credentials = credentials or Credentials.from_env()
        self._provider = RESOLUTION_PROVIDER
        self._stop = threading.Event()
        self._failing_secs = 0.0
        self._reported = False
        self._thread = threading.Thread(target=self._run, name="chainlink-feed", daemon=True)

    @property
    def provider(self) -> str:
        return self._provider

    def start(self) -> None:
        if self._credentials is None:
            # Nothing to retry: the strategy stays blind until a human sets them.
            self._report("no POLYBOLT_API_KEY / _SECRET / _PASSPHRASE: the price feed is off")
            return
        self._thread.start()

    def close(self, timeout_secs: float = 5.0) -> None:
        self._stop.set()
        if self._thread.is_alive():
            self._thread.join(timeout_secs)

    def _report(self, text: str) -> None:
        log.warning("price feed: %s", text)
        if not self._reported:
            self._reported = True
            self._on_problem(f"price feed: {text}")

    def _run(self) -> None:
        while not self._stop.is_set():
            wait = RECONNECT_SECS
            reason = "no prices"
            try:
                self._stream()
            except Refused as refusal:
                if str(refusal) == KEY_REQUIRED and self._provider != FALLBACK_PROVIDER:
                    log.warning(
                        "the server wants a Chainlink key: prices now come from %s, "
                        "not the resolution source",
                        FALLBACK_PROVIDER,
                    )
                    self._provider = FALLBACK_PROVIDER
                    self._stop.wait(RECONNECT_SECS)
                    continue
                wait = REFUSED_RETRY_SECS
                reason = f"refused by the server ({refusal})"
                # A refusal needs a human, so it is reported at once.
                self._failing_secs = REPORT_AFTER_SECS
            except (OSError, TimeoutError, WebSocketException) as error:
                log.warning("price feed reconnecting: %r", error)
                self._failing_secs += SILENCE_SECS
            except Exception:
                # The thread must outlive anything: without it the strategy goes blind.
                log.exception("price feed failed unexpectedly, reconnecting")
                self._failing_secs += SILENCE_SECS
            if self._failing_secs >= REPORT_AFTER_SECS:
                self._report(reason)
            self._stop.wait(wait)

    def _stream(self) -> None:
        credentials = self._credentials
        assert credentials is not None
        # The server pings; the library answers on its own.
        with connect(URL, open_timeout=15) as socket:
            socket.send(auth(credentials))
            # A subscription sent before the acknowledgement is refused as unauthenticated.
            while not authed(socket.recv(timeout=SILENCE_SECS)):
                pass
            socket.send(subscription(self._symbol, self._provider))
            while not self._stop.is_set():
                for ts_ms, price in parse(socket.recv(timeout=SILENCE_SECS), self._symbol):
                    self._tape.add(ts_ms, price)
                    self._failing_secs = 0.0
                    self._reported = False
