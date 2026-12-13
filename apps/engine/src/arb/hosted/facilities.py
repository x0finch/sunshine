"""The two things a warden offers every strategy's code beside its orders.

- `state`: a small memory across restarts, this strategy's rows only, in the main database.
  It is off the order path: when the database does not answer, the code is told so and
  cannot read its memory; a strategy that relies on it must then not open.
- `notify`: a short text for the human, rate-limited and length-capped, shown as coming
  from the strategy's code, never as one of the platform's own alerts.

On the code's side, `recall`, `remember` and `notify` ask the warden over the code's own
socket; the warden answers each after its own checks. `account` reads what the warden's own
read of the venue says of the subaccount (the code holds the same read-only key).
"""

from __future__ import annotations

import os
import re
import threading
import time
from collections import deque
from collections.abc import Callable
from html import escape
from pathlib import Path
from typing import Any

from arb.hosted.wire import ask
from arb.store.warden_tables import WardenTables

MAX_KEYS = 64
MAX_KEY = 64
MAX_VALUE = 4096
KEY = re.compile(r"^[A-Za-z0-9._-]+$")
MAX_TEXT = 1000
NOTICES_PER_HOUR = 20
UNAVAILABLE = "the strategy's memory cannot be read now; do not act on what it would say"


class Facilities:
    """The warden's side: answers `state` and `notify` for one strategy."""

    def __init__(
        self,
        strategy: str,
        tables: WardenTables,
        send: Callable[[str], None],
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._strategy = strategy
        self._tables = tables
        self._send = send
        self._clock = clock
        self._sent: deque[float] = deque()
        self._lock = threading.Lock()

    def state(self, message: dict[str, Any]) -> dict[str, Any]:
        key = message.get("key")
        if not isinstance(key, str) or len(key) > MAX_KEY or not KEY.match(key):
            return _refused(f"a key is 1 to {MAX_KEY} of A-Z a-z 0-9 . _ -")
        writing = "value" in message
        value = message.get("value")
        if writing and value is not None and (not isinstance(value, str) or len(value) > MAX_VALUE):
            return _refused(f"a value is text of at most {MAX_VALUE} characters, or null")
        try:
            if not writing:
                return {"key": key, "value": self._tables.recall(key)}
            adding = value is not None and self._tables.recall(key) is None
            if adding and self._tables.keys() >= MAX_KEYS:
                return _refused(f"at most {MAX_KEYS} keys per strategy")
            self._tables.remember(key, value)
            return {"key": key, "stored": True}
        except Exception as e:
            return {
                "key": key,
                "error": "unavailable",
                "detail": f"{UNAVAILABLE} ({type(e).__name__})",
            }

    def notify(self, message: dict[str, Any]) -> dict[str, Any]:
        text = message.get("text")
        if not isinstance(text, str) or not text.strip():
            return _refused("a notice is non-empty text")
        if len(text) > MAX_TEXT:
            return _refused(f"a notice is at most {MAX_TEXT} characters")
        with self._lock:
            now = self._clock()
            while self._sent and now - self._sent[0] >= 3600:
                self._sent.popleft()
            if len(self._sent) >= NOTICES_PER_HOUR:
                return _refused(f"at most {NOTICES_PER_HOUR} notices an hour")
            self._sent.append(now)
        # Marked as the code's own words; the platform's alerts never look like this.
        self._send(f"<b>📝 策略代码的消息 · {escape(self._strategy)}</b>\n{escape(text)}")
        return {"sent": True}


def _refused(detail: str) -> dict[str, Any]:
    return {"status": "refused", "detail": detail}


# The code's side -----------------------------------------------------------------------------

ANSWER_SECS = 5.0


def _socket() -> str:
    return str(Path(os.environ.get("HOSTED_SANDBOX", "/sandbox")) / "sock" / "orders.sock")


def _ask(message: dict[str, Any]) -> dict[str, Any]:
    answer = ask(_socket(), message, ANSWER_SECS)
    if not isinstance(answer, dict):
        raise RuntimeError("the warden's answer is not an object")
    return answer


class MemoryUnavailable(Exception):
    """The strategy's memory cannot be read now: do not act as if it said nothing."""


def recall(key: str) -> str | None:
    """What this strategy remembered under `key`, or None; raises when it cannot be told."""
    answer = _ask({"op": "state", "key": key})
    if "error" in answer or answer.get("status") == "refused":
        raise MemoryUnavailable(str(answer.get("detail") or answer.get("error")))
    value = answer.get("value")
    return value if isinstance(value, str) else None


def remember(key: str, value: str | None) -> None:
    """Keep `value` under `key` across restarts (None forgets it); raises when not kept."""
    answer = _ask({"op": "state", "key": key, "value": value})
    if not answer.get("stored"):
        raise MemoryUnavailable(str(answer.get("detail") or answer.get("error")))


def notify(text: str) -> bool:
    """Send the human a short text, marked as this strategy's; False when refused."""
    return bool(_ask({"op": "notify", "text": text}).get("sent"))


class VenueUnread(Exception):
    """The warden could not read the venue's account just now: nothing is known of it."""


def account() -> dict[str, Any]:
    """The subaccount's equity and positions as the warden read them from the venue just now;
    raises VenueUnread when that read failed, so an empty list always means flat."""
    answer = _ask({"op": "account"})
    if "error" in answer or answer.get("detail") or not isinstance(answer.get("positions"), list):
        raise VenueUnread(str(answer.get("detail") or answer.get("error") or "no positions"))
    return answer


def items() -> dict[str, dict[str, Any]]:
    """This strategy's latest items by id, each with its receipts as its warden reads them
    (the `recent` call); raises when the warden does not answer."""
    orders = _ask({"op": "recent"}).get("orders")
    if not isinstance(orders, list):
        raise RuntimeError("the warden's recent orders are not a list")
    return {str(o["order_id"]): o for o in orders if isinstance(o, dict) and "order_id" in o}
