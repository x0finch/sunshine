"""A Broker that hands orders to the signing machine instead of the venue.

The engine then holds only a read-only key: an order exists only once the signer, after its
own checks and the human's approval, places it.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal
from typing import Protocol

from arb.items.client import FINAL, ItemClient, ItemState, Written, decimal_text
from arb.orders import Intent, OrderIntent, new_request_id


class Chained(Protocol):
    def replacing(self, parent: str) -> list[Written]: ...
    def states(self) -> Mapping[str, ItemState]: ...


def chain(orders: Chained, first: Written) -> list[Written]:
    """An item and the reprices placed in its place, oldest first: the last one stands for the
    order at the venue. A reprice the signing machine finished with without sending it replaced
    nothing; its parent still stands. The desk, the guard and a cancel of everything all read
    an order's chain here, so they cannot disagree on which item is working."""
    states = orders.states()
    out = [first]
    while True:
        placed = [
            r
            for r in orders.replacing(out[-1].id)
            if r.id not in states or not states[r.id].never_placed()
        ]
        if not placed:
            return out
        out.append(placed[-1])


# How many of the strategy's latest orders a cancel of everything looks through.
CANCEL_ALL_ITEMS = 1000


@dataclass(frozen=True)
class SentOrder:
    instrument: str
    side: str
    size: Decimal


class SignerBroker:
    def __init__(self, client: ItemClient) -> None:
        self._client = client
        self._live: set[str] = set()
        self._orders: dict[str, SentOrder] = {}
        # None until the receipts were read once: an empty read and no read are not the same.
        self._states: dict[str, ItemState] | None = None

    def submit_limit(self, intent: OrderIntent) -> str:
        order = {
            "instrument": intent.contract.instrument_id,
            "side": intent.side.value.lower(),
            "size": decimal_text(intent.contracts),
            "price": decimal_text(intent.limit_price),
        }
        instrument = intent.contract.instrument_id
        # A close names no open: the signer checks it against the position the venue holds.
        kind = "open" if intent.intent is Intent.SELL_OPEN else "close"
        item = self._client.submit({"kind": kind, "order": order}, intent.request_id)
        self._live.add(item)
        self._orders[item] = SentOrder(instrument, order["side"], intent.contracts)
        return item

    def reprice(self, order_id: str, intent: OrderIntent) -> str:
        """A new price for a working order; the signer cancels and replaces it at the venue."""
        action: dict[str, object] = {
            "kind": "reprice",
            "parent": order_id,
            "price": decimal_text(intent.limit_price),
        }
        item = self._client.submit(action, intent.request_id)
        self._replaced(order_id, item)
        return item

    def _replaced(self, order_id: str, item: str) -> None:
        sent = self._orders.get(order_id)
        self._live.add(item)
        if sent is not None:
            self._orders[item] = SentOrder(sent.instrument, sent.side, sent.size)

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        # A cancel is a request of its own: it never reuses the id of what it cancels.
        self._client.submit({"kind": "cancel", "parent": order_id}, request_id or new_request_id())

    def cancel_all(self) -> None:
        """Cancels every order of the strategy still able to fill: those this process sent,
        and, after a restart, those the item store holds from before it."""
        states = self.refresh()
        standing = set(self._live)
        for written in self._client.history(CANCEL_ALL_ITEMS):
            if written.action["kind"] not in ("open", "close"):
                continue
            last = chain(self, written)[-1].id
            state = states.get(last)
            if state is None or state.status not in FINAL:
                standing.add(last)
        for item in sorted(standing):
            self.cancel(item)

    # -- orders already in the item store ---------------------------------------------------

    def find(self, request_id: str) -> Written | None:
        """The item written for `request_id`, verified; None when there is none."""
        return self._client.find(request_id)

    def recent(self, limit: int, kind: str | None = None) -> list[Written]:
        return self._client.recent(limit, kind)

    def history(self, limit: int, kind: str | None = None) -> list[Written]:
        return self._client.history(limit, kind)

    def replacing(self, parent: str) -> list[Written]:
        return self._client.replacing(parent)

    def states(self) -> Mapping[str, ItemState]:
        """What the receipts said of each item at the last refresh."""
        return self._states or {}

    def read(self) -> bool:
        """Whether the receipts have been read since this process started."""
        return self._states is not None

    def adopt(self, written: Written) -> None:
        """Count an order found in the item store that this process did not hear it wrote.

        A write whose reply was lost left the item there; the gate's working sells must
        include it once the retry finds it.
        """
        if written.id in self._orders:
            return
        action = written.action
        if action["kind"] in ("open", "close"):
            order = action["order"]
            self._live.add(written.id)
            self._orders[written.id] = SentOrder(
                order["instrument"], order["side"], Decimal(order["size"])
            )
        elif action["kind"] == "reprice" and action["parent"] in self._orders:
            self._replaced(action["parent"], written.id)

    def refresh(self) -> dict[str, ItemState]:
        """Read the receipts and forget items the signer has finished with."""
        states = self._client.states()
        self._states = states
        self._live = {
            i for i in self._live if states.get(i) is None or states[i].status not in FINAL
        }
        return states

    def order(self, item: str) -> SentOrder | None:
        return self._orders.get(item)

    def working_sell_contracts(self) -> Decimal:
        """Sell contracts still able to fill, as of the last refresh."""
        total = Decimal(0)
        for item in self._live:
            sent = self._orders.get(item)
            if sent is None or sent.side != "sell":
                continue
            state = self.states().get(item)
            total += sent.size - (Decimal(state.filled) if state else Decimal(0))
        return total
