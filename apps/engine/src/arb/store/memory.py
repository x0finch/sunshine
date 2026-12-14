from __future__ import annotations

from datetime import date, datetime

from arb.orders import Intent
from arb.store.records import FillRecord


class MemoryStore:
    """Process-local store for tests and for local runs before a database is attached."""

    def __init__(self) -> None:
        self.fills: list[FillRecord] = []
        self.risk_events: list[tuple[datetime, str, str, str]] = []
        self.orders: list[tuple[date, str, Intent]] = []

    def record_fill(self, fill: FillRecord) -> None:
        self.fills.append(fill)

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self.risk_events.append((ts, rule, detail, outcome))

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self.orders.append((day, cycle_id, intent))
