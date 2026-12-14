from __future__ import annotations

import logging
import queue
import threading
from collections.abc import Callable
from datetime import date, datetime

from arb.orders import Intent
from arb.store.records import EquitySnapshot, FillRecord, Store

log = logging.getLogger(__name__)


class MirroredStore:
    """Writes through to a durable store off-thread.

    The order path must not wait on, or fail with, the database: a failed write is reported
    and dropped rather than retried into the order path.
    """

    def __init__(self, durable: Store, on_error: Callable[[str], None]) -> None:
        self._durable = durable
        self._on_error = on_error
        self._queue: queue.Queue[Callable[[], None] | None] = queue.Queue()
        self._worker = threading.Thread(target=self._drain, name="store-writer", daemon=True)

    def start(self) -> None:
        self._worker.start()

    def close(self, timeout_secs: float = 10.0) -> None:
        self._queue.put(None)
        self._worker.join(timeout_secs)

    def _drain(self) -> None:
        while True:
            job = self._queue.get()
            if job is None:
                return
            try:
                job()
            except Exception as exc:
                log.exception("durable store write failed")
                self._on_error(f"database write failed: {type(exc).__name__}")

    def record_fill(self, fill: FillRecord) -> None:
        self._queue.put(lambda: self._durable.record_fill(fill))

    def record_equity(self, snapshot: EquitySnapshot) -> None:
        self._queue.put(lambda: self._durable.record_equity(snapshot))

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self._queue.put(lambda: self._durable.record_risk_event(ts, rule, detail, outcome))

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self._queue.put(lambda: self._durable.record_order(day, cycle_id, intent))
