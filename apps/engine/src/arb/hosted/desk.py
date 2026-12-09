"""Order requests in, `OrderIntent`s out: the trusted side of a strategy that is not ours.

A hosted strategy's code, or a remote strategy's agent, sends order requests
(contracts/schemas/order_request.schema.json). The desk runs in the strategy's trusted
process (the warden of a hosted strategy, the host of a remote one), the process that holds
its item key; it turns each request into an `OrderIntent` for that strategy's
`OrderRouter`, so the order passes the same gate as any other and is signed there. What sent
the request never holds the gate, the router or the key.

The risk layer takes sell-to-open and buy-to-close only: an agent strategy can sell options,
reprice what it sold, buy them back and cancel, and nothing else.

A request is not stored anywhere: it is the order's first state. The item written for it
carries its request id, and the item store takes one item per strategy and request id. So
the desk looks the item up before it acts. An item found is the answer, whatever restarted
in between, and nothing is placed twice. None found, the gate judges the request now and
the item is written. While the item store does not answer, nothing is placed and the caller
is told to send the same request again. What the gate refuses leaves nothing behind but a
risk event, and the same request id sent again is judged again.

What became of an order is read the same way: the item by its request id, and the signing
machine's receipts for it.
"""

from __future__ import annotations

import dataclasses
import logging
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Protocol

from arb.core.types import Intent, OptionContract, OrderIntent
from arb.hosted.wire import RETRY
from arb.items.client import FINAL, DuplicateRequest, ItemNotVerified, ItemState, Written
from arb.items.contracts import order_request_problems, trade_slots
from arb.risk.gate import Rejection
from arb.risk.router import Routed

log = logging.getLogger(__name__)

RECENT = 100
# Request ids of the warden's own orders (a forced close); never the strategy's.
OWN_PREFIX = "warden-"


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None: ...


class Orders(Protocol):
    """The strategy's orders as the item store holds them, through the broker that signs."""

    def find(self, request_id: str) -> Written | None:
        """The item written for a request id, verified against the strategy's own key; None
        when there is none. Raises when that cannot be told."""

    def recent(self, limit: int, kind: str | None = None) -> list[Written]: ...
    def replacing(self, parent: str) -> list[Written]: ...
    def states(self) -> Mapping[str, ItemState]: ...
    def adopt(self, written: Written) -> None: ...


@dataclass(frozen=True)
class Outcome:
    request_id: str
    # "submitted", "refused" or "canceled"; "retry" when the item store did not answer.
    status: str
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
        orders: Orders,
        blocked: Callable[[str], str | None] = lambda kind: None,
    ) -> None:
        self._manifest = manifest
        self._strategy: str = manifest["id"]
        self._router = router
        # Contract terms from the venue's instrument definition, keyed by the venue's id.
        self._contract = contract
        self._venue = venue
        self._now = now
        # One trade slot per desk: its items name it, and the signer holds its key.
        self.slot = trade_slots(manifest)[0]
        self._orders = orders
        # Why the strategy's own order of a kind is refused for now (a forced close, a pause).
        self._blocked = blocked
        # One request at a time: the look-up and the write that follows it belong together.
        self._lock = threading.RLock()

    def handle(self, request: Any) -> Outcome:
        rid = request.get("request_id") if isinstance(request, dict) else None
        rid = rid if isinstance(rid, str) else ""
        problems = order_request_problems(request)
        if problems:
            return Outcome(rid, "refused", f"not an order request: {problems[0]}")
        assert isinstance(request, dict)
        if request["strategy"] != self._strategy:
            return Outcome(rid, "refused", f"this desk is {self._strategy}'s")
        if rid.startswith(OWN_PREFIX):
            return Outcome(rid, "refused", f"request ids starting {OWN_PREFIX} are the warden's")
        with self._lock:
            try:
                found = self._orders.find(rid)
                if found is not None:
                    return self._placed(request, found)
                try:
                    return self._decide(request)
                except DuplicateRequest:
                    # Written by an attempt this process never heard the end of.
                    found = self._orders.find(rid)
                    if found is None:
                        raise
                    return self._placed(request, found)
            except ItemNotVerified as e:
                # The unique index would refuse our own item under this id: never an order.
                log.error(f"{self._strategy}: request {rid}: {e}")
                return Outcome(rid, "refused", f"{e}; nothing was placed under this request id")
            except Exception as e:
                # The item may or may not have been written; the same request sent again
                # finds it or places it, never both.
                log.exception(f"{self._strategy}: request {rid} could not be placed")
                return Outcome(rid, RETRY, f"{_AGAIN} ({type(e).__name__})")

    def _placed(self, request: dict[str, Any], found: Written) -> Outcome:
        """The answer to a request whose item is already in the item store."""
        rid = request["request_id"]
        if not _same(request["action"], found.action):
            return Outcome(rid, "refused", f"request_id {rid} was used for another request")
        self._orders.adopt(found)
        if found.action["kind"] == "cancel":
            return Outcome(rid, "canceled", order_id=found.action["parent"])
        return Outcome(rid, "submitted", order_id=found.id)

    def _decide(self, request: dict[str, Any]) -> Outcome:
        rid = request["request_id"]
        slot = request.get("slot")
        if slot is not None and slot != self.slot:
            return Outcome(rid, "refused", f"this strategy trades through slot {self.slot} only")
        action = request["action"]
        kind = action["kind"]
        blocked = self._blocked(kind)
        if blocked is not None:
            return Outcome(rid, "refused", blocked)
        if kind == "open":
            return self._order(rid, action["order"], None)
        parent = self._open(action["parent"])
        if isinstance(parent, str):
            return Outcome(rid, "refused", parent)
        if kind == "close":
            return self._order(rid, action["order"], parent)
        if kind == "cancel":
            self._router.cancel(parent.live_order, rid)
            return Outcome(rid, "canceled", order_id=parent.live_order)
        return self._reprice(rid, parent, Decimal(action["price"]))

    def _open(self, parent: str) -> _Open | str:
        found = self._orders.find(parent)
        if found is None or found.action["kind"] != "open":
            return f"no open request {parent} on record"
        order = found.action["order"]
        contract = self._contract(order["instrument"])
        if contract is None:
            return f"{order['instrument']} is no longer a listed option"
        return _Open(parent, contract, Decimal(order["size"]), self._live(found.id))

    def _live(self, order_id: str) -> str:
        """The order now standing for `order_id`: a reprice replaces it at the venue, unless
        the signing machine finished with that reprice without sending it."""
        return self._chain(order_id)[-1].id

    def _chain(self, order_id: str, first: Written | None = None) -> list[Written]:
        """`order_id` and the reprices placed in its place, oldest first."""
        states = self._orders.states()
        chain = [first or Written(order_id, None, {})]
        while True:
            placed = [
                r
                for r in self._orders.replacing(chain[-1].id)
                if r.id not in states or not states[r.id].never_placed()
            ]
            if not placed:
                return chain
            chain.append(placed[-1])

    def _intent(
        self,
        rid: str,
        cycle: str,
        intent: Intent,
        contract: OptionContract,
        size: Decimal,
        price: Decimal,
        parent: str | None = None,
    ) -> OrderIntent:
        venue_contract = dataclasses.replace(
            contract, instrument_id=f"{contract.instrument_id}.{self._venue}"
        )
        return OrderIntent(
            cycle, intent, venue_contract, size, price, request_id=rid, parent=parent
        )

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
            self._intent(
                rid,
                rid,
                intent,
                contract,
                Decimal(order["size"]),
                Decimal(order["price"]),
                None if opened is None else opened.live_order,
            ),
            self._now(),
        )
        return _outcome(rid, routed)

    def _reprice(self, rid: str, parent: _Open, price: Decimal) -> Outcome:
        # Checked by the gate as the open it replaces, at the new price, in the same cycle.
        intent = self._intent(
            rid, parent.request_id, Intent.SELL_OPEN, parent.contract, parent.size, price
        )
        return _outcome(rid, self._router.reprice(parent.live_order, intent, self._now()))

    def _view(self, written: Written) -> dict[str, Any]:
        """An order as its item and receipts tell it; the first event is the desk's answer."""
        cancel = written.action["kind"] == "cancel"
        state = self._orders.states().get(written.id)
        first = {"status": "canceled" if cancel else "submitted", "at": written.submitted_at}
        first["orderId"] = written.action["parent"] if cancel else written.id
        events: list[dict[str, Any]] = [first]
        for step in [] if state is None else state.steps:
            event: dict[str, Any] = {"status": step.status, "at": step.at, "orderId": written.id}
            if step.detail:
                event["detail"] = step.detail
            if step.fill is not None:
                event["fill"] = step.fill
            events.append(event)
        return {
            "request_id": written.request_id,
            "status": events[-1]["status"],
            "order_id": written.id,
            "action": written.action,
            "events": events,
        }

    def status(self, request_id: object) -> dict[str, Any]:
        """An order by its request id, with its events so far; no events when there is none."""
        rid = request_id if isinstance(request_id, str) else ""
        with self._lock:
            found = self._orders.find(rid) if rid else None
            if found is None:
                return {"request_id": rid, "events": []}
            return self._view(found)

    def recent(self, limit: int = RECENT) -> dict[str, Any]:
        """The strategy's latest orders, newest first."""
        with self._lock:
            return {"orders": [self._view(w) for w in self._orders.recent(limit)]}

    def opens(self, limit: int = RECENT) -> list[dict[str, str]]:
        """The open requests that became an order, newest first: what a close can name."""
        states = self._orders.states()
        found = []
        for written in self._orders.recent(limit, "open"):
            state = states.get(written.id)
            if written.request_id is None or (state is not None and state.never_placed()):
                continue
            order = written.action["order"]
            found.append(
                {
                    "request_id": written.request_id,
                    "instrument": order["instrument"],
                    "size": order["size"],
                }
            )
        return found

    def book(self, limit: int = RECENT) -> dict[str, Any]:
        """The strategy's orders still working, as the item store and the receipts tell them.

        What a node restarting needs to know its orders again: each under the request id it
        was sent with (its client order id), at the price and with the fill it has now, and
        where its next receipts will arrive (`follow`, the request of the item standing for
        it, and `seen`, how many of that item's receipts are already counted).
        """
        with self._lock:
            states = self._orders.states()
            out = []
            for kind in ("open", "close"):
                for written in self._orders.recent(limit, kind):
                    rid = written.request_id
                    if rid is None or rid.startswith(OWN_PREFIX):
                        continue
                    chain = self._chain(written.id, written)
                    live = chain[-1]
                    state = states.get(live.id)
                    if state is not None and state.status in FINAL:
                        continue
                    order = written.action["order"]
                    price = live.action.get("price") if live is not written else order["price"]
                    filled = sum(
                        (Decimal(states[w.id].filled) for w in chain if w.id in states),
                        Decimal(0),
                    )
                    out.append(
                        {
                            "request_id": rid,
                            "item": live.id,
                            "follow": live.request_id,
                            "seen": 0 if state is None else len(state.steps),
                            "instrument": order["instrument"],
                            "side": order["side"],
                            "size": order["size"],
                            "price": price,
                            "filled": format(filled.normalize(), "f"),
                            "own_filled": "0" if state is None else state.filled,
                        }
                    )
            return {"orders": out}


_AGAIN = (
    "interrupted before its outcome was known, so it may or may not be placed; send the "
    "same request again: it is never placed twice"
)


def _same(action: Mapping[str, Any], written: Mapping[str, Any]) -> bool:
    """Whether a request asks for what the item under its request id already is.

    A parent is not compared: the request names a request id and the item an order's id.
    """
    if action["kind"] != written["kind"]:
        return False
    if action["kind"] == "reprice":
        return Decimal(action["price"]) == Decimal(written["price"])
    if action["kind"] == "cancel":
        return True
    asked, placed = action["order"], written["order"]
    return (
        (asked["instrument"], asked["side"]) == (placed["instrument"], placed["side"])
        and Decimal(asked["size"]) == Decimal(placed["size"])
        and Decimal(asked["price"]) == Decimal(placed["price"])
    )


def _outcome(rid: str, routed: Routed | Rejection) -> Outcome:
    if isinstance(routed, Rejection):
        return Outcome(rid, "refused", f"risk gate: {routed.rule}: {routed.detail}")
    return Outcome(rid, "submitted", "dry run" if routed.dry_run else "", routed.order_id)
