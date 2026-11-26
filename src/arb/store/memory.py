from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal

from arb.core.ports import DecisionRecord, EquitySnapshot, FillRecord, TradingState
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

    def count_orders(self, day: date) -> int:
        return sum(1 for d, _, _ in self.orders if d == day)

    def open_cycles(self, day: date) -> set[str]:
        return {c for d, c, i in self.orders if d == day and i is Intent.SELL_OPEN}

    def get_trading_state(self) -> tuple[TradingState, str]:
        return self._state

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        self._state = (state, reason)
