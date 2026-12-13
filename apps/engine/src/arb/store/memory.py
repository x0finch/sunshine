from __future__ import annotations

import threading
from datetime import UTC, date, datetime
from decimal import Decimal

from arb.core.ports import DecisionRecord, EquitySnapshot, FillRecord, TradingState, tighter
from arb.core.types import Intent


class MemoryStore:
    """Process-local store for tests and for local runs before a database is attached."""

    def __init__(self) -> None:
        self.decisions: dict[date, DecisionRecord] = {}
        self.fills: list[FillRecord] = []
        self.equity: list[EquitySnapshot] = []
        self.risk_events: list[tuple[datetime, str, str, str]] = []
        self.orders: list[tuple[date, str, Intent]] = []
        self._state: tuple[TradingState, str] = (TradingState.ACTIVE, "")
        self.every_state: tuple[TradingState, str] = (TradingState.ACTIVE, "")
        self.overrides: dict[str, dict[str, str]] = {}
        self.paused_strategies: set[str] = set()
        self.opened_with: dict[str, dict[str, str]] = {}
        self.control_log: list[tuple[datetime, str, str, str]] = []
        # The control thread writes these while the trading thread reads them.
        self._control_lock = threading.Lock()

    def get_decision(self, day: date) -> DecisionRecord | None:
        return self.decisions.get(day)

    def save_decision(self, record: DecisionRecord) -> None:
        self.decisions[record.day] = record

    def record_fill(self, fill: FillRecord) -> None:
        self.fills.append(fill)

    def record_equity(self, snapshot: EquitySnapshot) -> None:
        self.equity.append(snapshot)

    def day_open_equity(self, day: date) -> Decimal | None:
        for snapshot in self.equity:
            if snapshot.ts.astimezone(UTC).date() == day:
                return snapshot.equity
        return None

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self.risk_events.append((ts, rule, detail, outcome))

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self.orders.append((day, cycle_id, intent))

    def count_opens(self, day: date) -> int:
        return sum(1 for d, _, i in self.orders if d == day and i is Intent.SELL_OPEN)

    def open_cycles(self, day: date) -> set[str]:
        return {c for d, c, i in self.orders if d == day and i is Intent.SELL_OPEN}

    def get_trading_state(self) -> tuple[TradingState, str]:
        return tighter(self._state, self.every_state)

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        self._state = (state, reason)

    def param_overrides(self) -> dict[str, dict[str, str]]:
        with self._control_lock:
            return {name: dict(values) for name, values in self.overrides.items()}

    def set_param_override(self, strategy: str, key: str, value: str | None) -> None:
        with self._control_lock:
            values = self.overrides.setdefault(strategy, {})
            if value is None:
                values.pop(key, None)
            else:
                values[key] = value

    def open_params(self) -> dict[str, dict[str, str]]:
        with self._control_lock:
            return {name: dict(values) for name, values in self.opened_with.items()}

    def set_open_params(self, strategy: str, values: dict[str, str]) -> None:
        with self._control_lock:
            self.opened_with[strategy] = dict(values)

    def paused(self) -> set[str]:
        with self._control_lock:
            return set(self.paused_strategies)

    def set_paused(self, strategy: str, paused: bool) -> None:
        with self._control_lock:
            if paused:
                self.paused_strategies.add(strategy)
            else:
                self.paused_strategies.discard(strategy)

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self.control_log.append((ts, user, command, outcome))
