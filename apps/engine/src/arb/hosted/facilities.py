"""The warden's side of the two things it offers every strategy's code beside its orders.

- `state`: a small memory across restarts, this strategy's rows only, in the main database.
  It is off the order path: when the database does not answer, the code is told so and
  cannot read its memory; a strategy that relies on it must then not open.
- `notify`: a short text for the human, rate-limited and length-capped, shown as coming
  from the strategy's code, never as one of the platform's own alerts.

The code's side is the platform interface (`sunshine`): `recall`, `remember` and `notify`
ask the warden over the code's own socket; the warden answers each here after its own checks.
"""

from __future__ import annotations

import re
import threading
import time
from collections import deque
from collections.abc import Callable
from html import escape
from typing import Any

from arb.store.warden_tables import WardenTables
from sunshine import MAX_TEXT

MAX_KEYS = 64
MAX_KEY = 64
MAX_VALUE = 4096
KEY = re.compile(r"^[A-Za-z0-9._-]+$")
NOTICES_PER_HOUR = 20
UNAVAILABLE = "策略的记忆现在读不到；不要当作没有记录"
# How a notice names whose words it carries: a strategy's code, or a data source's.
CODE_NOTICE = "策略代码的消息"
SOURCE_NOTICE = "数据源的消息"


class Facilities:
    def __init__(
        self,
        strategy: str,
        tables: WardenTables,
        send: Callable[[str], None],
        clock: Callable[[], float] = time.monotonic,
        label: str = CODE_NOTICE,
    ) -> None:
        self._label = label
        self._strategy = strategy
        self._tables = tables
        self._send = send
        self._clock = clock
        self._sent: deque[float] = deque()
        self._lock = threading.Lock()

    def state(self, message: dict[str, Any]) -> dict[str, Any]:
        key = message.get("key")
        if not isinstance(key, str) or len(key) > MAX_KEY or not KEY.match(key):
            return _refused(f"键名须为 1 到 {MAX_KEY} 个字符，只用 A-Z a-z 0-9 . _ -")
        writing = "value" in message
        value = message.get("value")
        if writing and value is not None and (not isinstance(value, str) or len(value) > MAX_VALUE):
            return _refused(f"值须为不超过 {MAX_VALUE} 个字符的文本，或为空")
        try:
            if not writing:
                return {"key": key, "value": self._tables.recall(key)}
            adding = value is not None and self._tables.recall(key) is None
            if adding and self._tables.keys() >= MAX_KEYS:
                return _refused(f"每个策略最多存 {MAX_KEYS} 个键")
            self._tables.remember(key, value)
            return {"key": key, "stored": True}
        except Exception as e:
            return {
                "key": key,
                "error": "unavailable",
                "detail": f"{UNAVAILABLE}（{type(e).__name__}）",
            }

    def notify(self, message: dict[str, Any]) -> dict[str, Any]:
        text = message.get("text")
        if not isinstance(text, str) or not text.strip():
            return _refused("通知须为非空文本")
        if len(text) > MAX_TEXT:
            return _refused(f"通知最多 {MAX_TEXT} 个字符")
        with self._lock:
            now = self._clock()
            while self._sent and now - self._sent[0] >= 3600:
                self._sent.popleft()
            if len(self._sent) >= NOTICES_PER_HOUR:
                return _refused(f"每小时最多 {NOTICES_PER_HOUR} 条通知")
            self._sent.append(now)
        # Marked as the code's own words; the platform's alerts never look like this.
        self._send(f"<b>📝 {self._label} · {escape(self._strategy)}</b>\n{escape(text)}")
        return {"sent": True}


def _refused(detail: str) -> dict[str, Any]:
    return {"status": "refused", "detail": detail}
