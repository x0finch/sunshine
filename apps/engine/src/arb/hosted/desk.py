"""Order requests in, `OrderIntent`s out: the trusted side of a strategy that is not ours.

A hosted strategy's code, or a remote strategy's agent, sends order requests
(contracts/schemas/order_request.schema.json). The desk runs in the strategy's trusted
process (the warden of a hosted strategy, the host of a remote one), the process that holds
its item key; it turns each request into an `OrderIntent` for that strategy's
`OrderRouter`, so the order passes the same gate as any other and is signed there. What sent
the request never holds the gate, the router or the key.

The risk layer takes sell-to-open and buy-to-close only: an agent strategy can sell options,
reprice what it sold, buy them back and cancel, and nothing else.

Every request and what became of it is kept in the journal before and after the desk acts,
so after a restart the same request_id is answered with its first outcome and never placed
twice, and a close, reprice or cancel still finds the open it names.
"""

from __future__ import annotations

import dataclasses
import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Protocol

from arb.core.types import Intent, OptionContract, OrderIntent
from arb.hosted.journal import Event, Journal, Recorded
from arb.items.client import ItemState
from arb.items.contracts import order_request_problems, trade_slots
from arb.risk.gate import Rejection
from arb.risk.router import DRY_RUN_ORDER_ID, Routed

log = logging.getLogger(__name__)


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def cancel(self, order_id: str) -> None: ...


@dataclass(frozen=True)
class Outcome:
    request_id: str
    status: str  # "submitted", "refused" or "canceled"
    detail: str = ""
    order_id: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"request_id": self.request_id, "status": self.status}
        if self.detail:
            out["detail"] = self.detail
        if self.order_id is not None:
            out["order_id"] = self.order_id
        return out


@dataclass(frozen=True)
class _Open:
    """An open request that became an order: what a close, reprice or cancel acts on."""

    request_id: str
    contract: OptionContract
    size: Decimal
    live_order: str


class OrderDesk:
    def __init__(
        self,
        manifest: Mapping[str, Any],
        router: Router,
        contract: Callable[[str], OptionContract | None],
        venue: str,
        now: Callable[[], datetime],
        journal: Journal,
        source: str,
    ) -> None:
        self._manifest = manifest
        self._strategy: str = manifest["id"]
        self._router = router
        # Contract terms from the venue's instrument definition, keyed by the venue's id.
        self._contract = contract
        self._venue = venue
        self._now = now
        self.journal = journal
        # "hosted": the desk records each request itself; "remote": the control API did.
        self._source = source
        # One trade slot per desk: its items name it, and the signer holds its key.
        self.slot = trade_slots(manifest)[0]

    def handle(self, request: Any) -> Outcome:
        rid = request.get("request_id") if isinstance(request, dict) else None
        rid = rid if isinstance(rid, str) else ""
        problems = order_request_problems(request)
        if problems:
            return Outcome(rid, "refused", f"not an order request: {problems[0]}")
        assert isinstance(request, dict)
        if request["strategy"] != self._strategy:
            return Outcome(rid, "refused", f"this desk is {self._strategy}'s")
        try:
            return self._handle(request)
        except Exception as e:
            # Without the journal a retry could be placed twice: nothing is placed.
            log.exception(f"{self._strategy}: order journal")
            return Outcome(rid, "refused", f"order journal unavailable ({type(e).__name__})")

    def _handle(self, request: dict[str, Any]) -> Outcome:
        rid = request["request_id"]
        recorded = self.journal.get(self._strategy, rid)
        if recorded is None:
            self.journal.add(self._strategy, request, self._source)
            recorded = Recorded(rid, request, self._source)
        elif recorded.body != request:
            return Outcome(rid, "refused", f"request_id {rid} was used for another request")
        decided = recorded.decision()
        if decided is not None:
            # The same request again is answered with its first outcome, never placed twice.
            return Outcome(rid, decided.status, decided.detail, decided.order_id)
        if recorded.placing():
            # Interrupted between taking it up and recording the outcome: it may have been
            # placed, so it is not placed again.
            outcome = Outcome(rid, "refused", "interrupted while being placed; not placed again")
        else:
            self.journal.append(self._strategy, rid, Event("placing"))
            outcome = self._decide(request)
        self.journal.append(
            self._strategy, rid, Event(outcome.status, outcome.detail, outcome.order_id)
        )
        return outcome

    def _decide(self, request: dict[str, Any]) -> Outcome:
        rid = request["request_id"]
        slot = request.get("slot")
        if slot is not None and slot != self.slot:
            return Outcome(rid, "refused", f"this strategy trades through slot {self.slot} only")
        action = request["action"]
        kind = action["kind"]
        if kind == "open":
            return self._order(rid, action["order"], None)
        parent = self._open(action["parent"])
        if isinstance(parent, str):
            return Outcome(rid, "refused", parent)
        if kind == "close":
            return self._order(rid, action["order"], parent)
        if kind == "cancel":
            self._router.cancel(parent.live_order)
            return Outcome(rid, "canceled", order_id=parent.live_order)
        return self._reprice(rid, parent, Decimal(action["price"]))

    def _open(self, parent: str) -> _Open | str:
        recorded = self.journal.get(self._strategy, parent)
        if recorded is None or recorded.body["action"]["kind"] != "open":
            return f"no open request {parent} on record"
        decided = recorded.decision()
        if decided is None or decided.status != "submitted" or decided.order_id is None:
            return f"open request {parent} was not placed"
        order = recorded.body["action"]["order"]
        contract = self._contract(order["instrument"])
        if contract is None:
            return f"{order['instrument']} is no longer a listed option"
        live = decided.order_id
        # A reprice replaces the order at the venue: the latest one placed is the live one.
        for reprice in self.journal.reprices(self._strategy, parent):
            placed = reprice.decision()
            if placed is not None and placed.status == "submitted" and placed.order_id:
                live = placed.order_id
        return _Open(parent, contract, Decimal(order["size"]), live)

    def _intent(
        self, rid: str, intent: Intent, contract: OptionContract, size: Decimal, price: Decimal
    ) -> OrderIntent:
        venue_contract = dataclasses.replace(
            contract, instrument_id=f"{contract.instrument_id}.{self._venue}"
        )
        return OrderIntent(rid, intent, venue_contract, size, price)

    def _order(self, rid: str, order: Mapping[str, str], opened: _Open | None) -> Outcome:
        contract = self._contract(order["instrument"])
        if contract is None:
            return Outcome(rid, "refused", f"{order['instrument']} is not a listed option")
        if opened is not None and opened.contract.instrument_id != contract.instrument_id:
            return Outcome(rid, "refused", "a close must be on the instrument its parent opened")
        # The risk layer takes sell opens and buy closes only; anything else it refuses.
        intent = Intent.SELL_OPEN if opened is None else Intent.BUY_CLOSE
        side = "sell" if opened is None else "buy"
        if order["side"] != side:
            return Outcome(rid, "refused", f"the risk layer allows only {side} here")
        routed = self._router.submit(
            self._intent(rid, intent, contract, Decimal(order["size"]), Decimal(order["price"])),
            self._now(),
        )
        return _outcome(rid, routed)

    def _reprice(self, rid: str, parent: _Open, price: Decimal) -> Outcome:
        # Checked by the gate as the open it replaces, at the new price, in the same cycle.
        intent = self._intent(
            parent.request_id, Intent.SELL_OPEN, parent.contract, parent.size, price
        )
        return _outcome(rid, self._router.reprice(parent.live_order, intent, self._now()))

    def follow(self, states: Mapping[str, ItemState]) -> None:
        """Record what the signer's receipts say of each order not yet finished."""
        for recorded in self.journal.unsettled(self._strategy):
            decided = recorded.decision()
            if decided is None or decided.order_id in (None, DRY_RUN_ORDER_ID):
                continue
            state = states.get(decided.order_id)
            if state is None:
                continue
            # Every event after the decision came from a receipt.
            seen = len(recorded.events) - recorded.events.index(decided) - 1
            for status in state.statuses[seen:]:
                detail = state.detail or ""
                if status == "filled":
                    detail = f"{state.filled} at {state.avg_price}"
                self.journal.append(
                    self._strategy, recorded.request_id, Event(status, detail, decided.order_id)
                )


def _outcome(rid: str, routed: Routed | Rejection) -> Outcome:
    if isinstance(routed, Rejection):
        return Outcome(rid, "refused", f"risk gate: {routed.rule}: {routed.detail}")
    return Outcome(rid, "submitted", "dry run" if routed.dry_run else "", routed.order_id)
