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

A request ties to its item by the item's id, the hash of the signed body: the journal gets
that id after the item is signed and before it is written. A request interrupted between
being taken up and its outcome is therefore settled from the item store alone: no id on
record, nothing was written; an id the store holds, the order exists and its receipts are
followed; an id it does not hold, nothing was written. While the store cannot be read the
request stays `placing`, which is what the agent is told, and nothing final is recorded.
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
from arb.hosted.journal import Event, Journal, Recorded
from arb.items.client import ItemState
from arb.items.contracts import order_request_problems, trade_slots
from arb.risk.gate import Rejection
from arb.risk.router import DRY_RUN_ORDER_ID, Routed

log = logging.getLogger(__name__)


# Not an outcome: the desk took the request up and cannot yet say what became of it.
PLACING = "placing"


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def reprice(self, order_id: str, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def cancel(self, order_id: str) -> None: ...


class Items(Protocol):
    """What the desk needs of the strategy's item store, through the broker that signs."""

    def before_write(self, hook: Callable[[str], None]) -> None:
        """`hook` gets each item's id after it is signed and before it is written."""

    def written(self, item_id: str) -> Mapping[str, Any] | None:
        """The action of an item this strategy wrote; None when the store holds no such
        item. Raises when that cannot be told."""


@dataclass(frozen=True)
class Outcome:
    request_id: str
    # "submitted", "refused" or "canceled"; "placing" while it is not yet known which.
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
        journal: Journal,
        source: str,
        items: Items,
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
        self._items = items
        # The request being placed right now; an item signed meanwhile is its item.
        self._taken: str | None = None
        # Requests come from the socket's threads, recovery from the receipt loop.
        self._lock = threading.RLock()
        items.before_write(self._signed)

    def handle(self, request: Any) -> Outcome:
        rid = request.get("request_id") if isinstance(request, dict) else None
        rid = rid if isinstance(rid, str) else ""
        problems = order_request_problems(request)
        if problems:
            return Outcome(rid, "refused", f"not an order request: {problems[0]}")
        assert isinstance(request, dict)
        if request["strategy"] != self._strategy:
            return Outcome(rid, "refused", f"this desk is {self._strategy}'s")
        with self._lock:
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
            return self._settle(recorded)
        self.journal.append(self._strategy, rid, Event(PLACING))
        self._taken = rid
        try:
            outcome = self._decide(request)
            self.journal.append(
                self._strategy, rid, Event(outcome.status, outcome.detail, outcome.order_id)
            )
        except Exception as e:
            # The item may or may not have been written and the journal says only
            # "placing": the item store settles it on the next look, never a guess here.
            log.exception(f"{self._strategy}: request {rid} interrupted while being placed")
            return Outcome(rid, PLACING, f"{_UNKNOWN} ({type(e).__name__})")
        finally:
            self._taken = None
        return outcome

    def _signed(self, item_id: str) -> None:
        # Kept before the item is written, so a restart can ask the item store for it.
        if self._taken is not None:
            self.journal.append(self._strategy, self._taken, Event(PLACING, "item signed", item_id))

    def _settle(self, recorded: Recorded) -> Outcome:
        """What became of a request taken up earlier and left without an outcome.

        It is never placed again; the item store says whether it was placed.
        """
        rid = recorded.request_id
        item = recorded.item()
        action: Mapping[str, Any] | None = None
        if item is not None:
            try:
                action = self._items.written(item)
            except Exception as e:
                log.warning(f"{self._strategy}: request {rid}: item store: {e!r}")
                return Outcome(rid, PLACING, f"{_UNKNOWN} (item store: {type(e).__name__})")
        if item is None or action is None:
            outcome = Outcome(rid, "refused", "interrupted before it was placed; not placed again")
        elif action.get("kind") == "cancel":
            outcome = Outcome(rid, "canceled", _RECOVERED, action.get("parent"))
        else:
            outcome = Outcome(rid, "submitted", _RECOVERED, item)
        self.journal.append(
            self._strategy, rid, Event(outcome.status, outcome.detail, outcome.order_id)
        )
        return outcome

    def recover(self) -> None:
        """Settle every interrupted request the item store can settle now.

        A remote strategy's agent cannot hand an interrupted request to the desk again (the
        queue holds only requests not taken up), and hosted code may never retry.
        """
        with self._lock:
            for recorded in self.journal.interrupted(self._strategy):
                outcome = self._settle(recorded)
                log.info(f"interrupted request {outcome.request_id}: {outcome.status}")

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

    def status(self, request_id: object) -> dict[str, Any]:
        """A request's events so far, receipts included; none for one never received."""
        rid = request_id if isinstance(request_id, str) else ""
        recorded = self.journal.get(self._strategy, rid) if rid else None
        events = [] if recorded is None else [e.to_json() for e in recorded.events]
        return {"request_id": rid, "events": events}

    def opens(self, limit: int = 100) -> list[dict[str, str]]:
        """The open requests that became an order, newest first: what a close can name."""
        found = []
        for recorded in self.journal.recent(self._strategy, limit):
            action = recorded.body["action"]
            decided = recorded.decision()
            if action["kind"] != "open" or decided is None or decided.status != "submitted":
                continue
            if decided.order_id in (None, DRY_RUN_ORDER_ID):
                continue
            order = action["order"]
            found.append(
                {
                    "request_id": recorded.request_id,
                    "instrument": order["instrument"],
                    "size": order["size"],
                }
            )
        return found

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


_UNKNOWN = "interrupted while being placed; whether it became an order is not yet known"
_RECOVERED = "interrupted while being placed; found in the item store"


def _outcome(rid: str, routed: Routed | Rejection) -> Outcome:
    if isinstance(routed, Rejection):
        return Outcome(rid, "refused", f"risk gate: {routed.rule}: {routed.detail}")
    return Outcome(rid, "submitted", "dry run" if routed.dry_run else "", routed.order_id)
