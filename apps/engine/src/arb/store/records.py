"""What a warden records of its strategy in the main database, beside the order path."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from typing import Protocol

from arb.orders import Intent


@dataclass(frozen=True, slots=True)
class FillRecord:
    order_id: str
    instrument_id: str
    side: str
    contracts: Decimal
    price: Decimal
    # None when the source does not say: a signer's receipts carry no fee.
    fee: Decimal | None
    ts: datetime


@dataclass(frozen=True, slots=True)
class EquitySnapshot:
    ts: datetime
    equity: Decimal
    position_value: Decimal | None
    margin_ratio: Decimal | None


class Store(Protocol):
    """One strategy's records. A store is opened for one strategy and sees only its rows."""

    def record_fill(self, fill: FillRecord) -> None: ...
    def record_equity(self, snapshot: EquitySnapshot) -> None: ...
    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        """An order the warden refused before signing, and why."""
        ...

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        """An order handed to the signing machine."""
        ...
