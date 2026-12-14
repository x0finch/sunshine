"""A strategy's `OrderRouter`: the single way its orders leave the warden.

Every order goes to the broker, which signs it as an item for the signing machine, where a
human approves it with a passkey. The engine judges no limit of its own (#86): only the kill
switch (`TRADING_ENABLED`) and the dry run are checked here.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from arb.orders import OrderIntent
from arb.store.records import Store

DRY_RUN_ORDER_ID = "DRY-RUN"


class Way(Protocol):
    """What the router sends through: the signer's broker."""

    def submit_limit(self, intent: OrderIntent) -> str: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None: ...
    def cancel_all(self) -> None: ...


class Events(Protocol):
    def refused(self, rule: str, intent: OrderIntent, detail: str) -> None: ...
    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None: ...


@dataclass(frozen=True, slots=True)
class Routed:
    order_id: str
    dry_run: bool


@dataclass(frozen=True, slots=True)
class Rejection:
    rule: str
    detail: str


class OrderRouter:
    def __init__(
        self,
        broker: Way,
        store: Store,
        events: Events,
        dry_run: bool,
        enabled: Callable[[], bool] = lambda: True,
    ) -> None:
        self._enabled = enabled
        self._broker = broker
        self._store = store
        self._events = events
        self._dry_run = dry_run

    @property
    def dry_run(self) -> bool:
        return self._dry_run

    def _refused(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if self._enabled():
            return None
        rejection = Rejection("kill_switch", "TRADING_ENABLED is not true")
        self._store.record_risk_event(now, rejection.rule, rejection.detail, "rejected")
        self._events.refused(rejection.rule, intent, rejection.detail)
        return rejection

    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection:
        rejection = self._refused(intent, now)
        if rejection is not None:
            return rejection
        if self._dry_run:
            self._events.order_submitted(intent, DRY_RUN_ORDER_ID, True)
            return Routed(DRY_RUN_ORDER_ID, True)
        self._store.record_order(now.astimezone(UTC).date(), intent.cycle_id, intent.intent)
        order_id = self._broker.submit_limit(intent)
        self._events.order_submitted(intent, order_id, False)
        return Routed(order_id, False)

    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection:
        """A new price for a working order."""
        reprice = getattr(self._broker, "reprice", None)
        if reprice is None:
            return Rejection("action", "this broker cannot reprice; cancel and open again")
        rejection = self._refused(intent, now)
        if rejection is not None:
            return rejection
        if self._dry_run:
            self._events.order_submitted(intent, DRY_RUN_ORDER_ID, True)
            return Routed(DRY_RUN_ORDER_ID, True)
        self._store.record_order(now.astimezone(UTC).date(), intent.cycle_id, intent.intent)
        new_id: str = reprice(order_id, intent)
        self._events.order_submitted(intent, new_id, False)
        return Routed(new_id, False)

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        self._broker.cancel(order_id, request_id)

    def cancel_all(self) -> None:
        self._broker.cancel_all()
