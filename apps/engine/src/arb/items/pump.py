"""Turns the signing machine's receipts into the order events the daily cycle expects.

With orders placed by the signer, the engine's own execution client never sees them as its
orders, so the receipts are the only source of fills, cancels and rejections. Receipts carry
the cumulative fill; each poll reports what is new since the last one.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal
from typing import Protocol

from arb.items.client import ItemState

# The item never reached the venue, or the venue refused it.
_REFUSED = frozenset({"rejected", "expired", "voided"})


@dataclass(frozen=True)
class Fill:
    order_id: str
    contracts: Decimal
    price: Decimal


class OrderEvents(Protocol):
    def filled(self, fill: Fill) -> None: ...
    def canceled(self, order_id: str) -> None: ...
    def rejected(self, order_id: str, reason: str) -> None: ...


@dataclass(slots=True)
class _Seen:
    filled: Decimal = Decimal(0)
    notional: Decimal = Decimal(0)
    done: bool = False


class ReceiptPump:
    def __init__(self) -> None:
        self._seen: dict[str, _Seen] = {}

    def watch(self, order_id: str) -> None:
        self._seen.setdefault(order_id, _Seen())

    def poll(self, states: Mapping[str, ItemState], events: OrderEvents) -> None:
        for order_id, seen in list(self._seen.items()):
            state = states.get(order_id)
            if state is None or seen.done:
                continue
            filled = Decimal(state.filled)
            if filled > seen.filled and state.avg_price is not None:
                notional = filled * Decimal(state.avg_price)
                delta = filled - seen.filled
                # The receipt holds the average over every fill; this fill's own price
                # is what its contracts added to the total.
                price = (notional - seen.notional) / delta
                seen.filled, seen.notional = filled, notional
                events.filled(Fill(order_id, delta, price))
            if state.status == "canceled":
                seen.done = True
                events.canceled(order_id)
            elif state.status in _REFUSED:
                seen.done = True
                events.rejected(order_id, state.detail or state.status or "")
            elif state.status == "filled":
                seen.done = True
        for order_id in [o for o, s in self._seen.items() if s.done]:
            del self._seen[order_id]
