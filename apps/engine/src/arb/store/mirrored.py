from __future__ import annotations

import logging
import queue
import threading
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

from arb.core.ports import (
    DecisionRecord,
    EquitySnapshot,
    FillRecord,
    Store,
    TradingState,
    is_tighter,
)
from arb.core.types import Intent
from arb.store.memory import MemoryStore

log = logging.getLogger(__name__)


class MirroredStore:
    """Serves reads from memory and writes through to a durable store off-thread.

    The order path reads risk state on every check, so it must not wait on, or fail
    with, the database. The mirror is loaded once at startup; a failed write is
    reported and dropped rather than retried into the trading loop.
    """

    def __init__(self, durable: Store, on_error: Callable[[str], None]) -> None:
        self._durable = durable
        self._memory = MemoryStore()
        self._on_error = on_error
        self._queue: queue.Queue[Callable[[], None] | None] = queue.Queue()
        self._worker = threading.Thread(target=self._drain, name="store-writer", daemon=True)

    def start(self, today: date) -> None:
        """Load the state the risk layer depends on. Raises if the database is unreachable."""
        for day in (today - timedelta(days=1), today):
            record = self._durable.get_decision(day)
            if record is not None:
                self._memory.save_decision(record)
        cycles = sorted(self._durable.open_cycles(today))
        for cycle_id in cycles:
            self._memory.record_order(today, cycle_id, Intent.SELL_OPEN)
        # Reprices of an open count as opens too; they belong to a cycle already known.
        extra = self._durable.count_opens(today) - self._memory.count_opens(today)
        for _ in range(max(extra, 0) if cycles else 0):
            self._memory.record_order(today, cycles[0], Intent.SELL_OPEN)
        self._memory.set_trading_state(*self._durable.get_trading_state())
        for strategy, values in self._durable.param_overrides().items():
            for key, value in values.items():
                self._memory.set_param_override(strategy, key, value)
        for strategy, values in self._durable.open_params().items():
            self._memory.set_open_params(strategy, values)
        for strategy in self._durable.paused():
            self._memory.set_paused(strategy, True)
        opening = self._durable.day_open_equity(today)
        if opening is not None:
            midnight = datetime.combine(today, datetime.min.time(), tzinfo=UTC)
            self._memory.record_equity(EquitySnapshot(midnight, opening, None, None))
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

    def get_decision(self, day: date) -> DecisionRecord | None:
        return self._memory.get_decision(day)

    def save_decision(self, record: DecisionRecord) -> None:
        self._memory.save_decision(record)
        self._queue.put(lambda: self._durable.save_decision(record))

    def record_fill(self, fill: FillRecord) -> None:
        self._queue.put(lambda: self._durable.record_fill(fill))

    def record_equity(self, snapshot: EquitySnapshot) -> None:
        # The mirror only needs the first snapshot of each day.
        if self._memory.day_open_equity(snapshot.ts.astimezone(UTC).date()) is None:
            self._memory.equity = [snapshot]
        self._queue.put(lambda: self._durable.record_equity(snapshot))

    def day_open_equity(self, day: date) -> Decimal | None:
        return self._memory.day_open_equity(day)

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self._queue.put(lambda: self._durable.record_risk_event(ts, rule, detail, outcome))

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self._memory.record_order(day, cycle_id, intent)
        self._queue.put(lambda: self._durable.record_order(day, cycle_id, intent))

    def count_opens(self, day: date) -> int:
        return self._memory.count_opens(day)

    def open_cycles(self, day: date) -> set[str]:
        return self._memory.open_cycles(day)

    def get_trading_state(self) -> tuple[TradingState, str]:
        return self._memory.get_trading_state()

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        self._memory.set_trading_state(state, reason)
        self._queue.put(lambda: self._durable.set_trading_state(state, reason))

    def pull_trading_state(self) -> None:
        """Take over a tighter state that something else wrote to the database.

        For a process that has no monitor of its own: a halt by the supervisor or a human
        reaches it without a restart. Called beside the order path, never on it; raises when
        the database does not answer. A looser state is not taken: only a restart after a
        human's resume moves it back.
        """
        state, reason = self._durable.get_trading_state()
        if is_tighter(state, self._memory.get_trading_state()[0]):
            self._memory.set_trading_state(state, reason)

    def param_overrides(self) -> dict[str, dict[str, str]]:
        return self._memory.param_overrides()

    def set_param_override(self, strategy: str, key: str, value: str | None) -> None:
        self._memory.set_param_override(strategy, key, value)
        self._queue.put(lambda: self._durable.set_param_override(strategy, key, value))

    def open_params(self) -> dict[str, dict[str, str]]:
        return self._memory.open_params()

    def set_open_params(self, strategy: str, values: dict[str, str]) -> None:
        self._memory.set_open_params(strategy, values)
        self._queue.put(lambda: self._durable.set_open_params(strategy, values))

    def paused(self) -> set[str]:
        return self._memory.paused()

    def set_paused(self, strategy: str, paused: bool) -> None:
        self._memory.set_paused(strategy, paused)
        self._queue.put(lambda: self._durable.set_paused(strategy, paused))

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self._queue.put(lambda: self._durable.record_control(ts, user, command, outcome))
