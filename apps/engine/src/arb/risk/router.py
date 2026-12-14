from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from arb.core.ports import Events, Store
from arb.core.types import OrderIntent
from arb.risk.gate import Rejection, RiskGate

DRY_RUN_ORDER_ID = "DRY-RUN"


class Way(Protocol):
    """What the router sends through: the signer's broker, or a v1 node's venue client."""

    def submit_limit(self, intent: OrderIntent) -> str: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None: ...
    def cancel_all(self) -> None: ...


@dataclass(frozen=True, slots=True)
class Routed:
    order_id: str
    dry_run: bool


class OrderRouter:
    """The single way an order leaves the process: to the broker, which signs it for the
    signing machine, where a human approves every order with a passkey.

    The v1 apps (`arb.main`) put their risk gate first. A hosted or remote strategy has none
    (#86): the engine judges no limit of its own, and only the kill switch is checked here.
    """

    def __init__(
        self,
        gate: RiskGate | None,
        broker: Way,
        store: Store,
        events: Events,
        dry_run: bool,
        enabled: Callable[[], bool] = lambda: True,
    ) -> None:
        self._gate = gate
        self._enabled = enabled
        self._broker = broker
        self._store = store
        self._events = events
        self._dry_run = dry_run

    @property
    def dry_run(self) -> bool:
        return self._dry_run

    def _check(self, intent: OrderIntent, now: datetime) -> Rejection | None:
        if self._gate is not None:
            return self._gate.check(intent, now)
        if not self._enabled():
            return Rejection("kill_switch", "TRADING_ENABLED is not true")
        return None

    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection:
        rejection = self._check(intent, now)
        if rejection is not None:
            self._store.record_risk_event(now, rejection.rule, rejection.detail, "rejected")
            self._events.risk_reject(rejection.rule, intent, rejection.detail)
            return rejection
        if self._dry_run:
            self._events.order_submitted(intent, DRY_RUN_ORDER_ID, True)
            return Routed(DRY_RUN_ORDER_ID, True)
        # Counted before sending so a crash mid-submit can only under-trade.
        self._store.record_order(now.astimezone(UTC).date(), intent.cycle_id, intent.intent)
        order_id = self._broker.submit_limit(intent)
        self._events.order_submitted(intent, order_id, False)
        return Routed(order_id, False)

    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection:
        """A new price for a working order: the gate checks it as the order it replaces."""
        reprice = getattr(self._broker, "reprice", None)
        if reprice is None:
            return Rejection("action", "this broker cannot reprice; cancel and open again")
        rejection = self._check(intent, now)
        if rejection is not None:
            self._store.record_risk_event(now, rejection.rule, rejection.detail, "rejected")
            self._events.risk_reject(rejection.rule, intent, rejection.detail)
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
