"""A Broker that hands orders to the signing machine instead of the venue.

The engine then holds only a read-only key: an order exists only once the signer, after its
own checks and the human's approval, places it.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal

from arb.core.ports import TradingState
from arb.core.types import Intent, OrderIntent, new_request_id
from arb.items.client import FINAL, ItemClient, ItemState, Written, decimal_text


@dataclass(frozen=True)
class SentOrder:
    instrument: str
    side: str
    size: Decimal


class SignerBroker:
    def __init__(self, client: ItemClient) -> None:
        self._client = client
        # The open item that built each instrument's position; a close must name it.
        self._opened: dict[str, str] = {}
        self._live: set[str] = set()
        self._orders: dict[str, SentOrder] = {}
        self._states: dict[str, ItemState] = {}
        self.state = TradingState.ACTIVE

    def submit_limit(self, intent: OrderIntent) -> str:
        order = {
            "instrument": intent.contract.instrument_id,
            "side": intent.side.value.lower(),
            "size": decimal_text(intent.contracts),
            "price": decimal_text(intent.limit_price),
        }
        instrument = intent.contract.instrument_id
        if intent.intent is Intent.SELL_OPEN:
            item = self._client.submit({"kind": "open", "order": order}, intent.request_id)
            self._opened[instrument] = item
        else:
            parent = intent.parent or self._opened.get(instrument)
            if parent is None:
                raise RuntimeError(f"no open item on record for {instrument}; cannot close it")
            action: dict[str, object] = {"kind": "close", "parent": parent, "order": order}
            if intent.close_request is not None:
                action["close_request"] = intent.close_request
            item = self._client.submit(action, intent.request_id)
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
        if intent.close_request is not None:
            action["close_request"] = intent.close_request
        item = self._client.submit(action, intent.request_id)
        self._replaced(order_id, item, intent.contract.instrument_id)
        return item

    def _replaced(self, order_id: str, item: str, instrument: str) -> None:
        sent = self._orders.get(order_id)
        # A close names the latest item of the open's chain.
        if self._opened.get(instrument) == order_id:
            self._opened[instrument] = item
        self._live.add(item)
        if sent is not None:
            self._orders[item] = SentOrder(sent.instrument, sent.side, sent.size)

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        # A cancel is a request of its own: it never reuses the id of what it cancels.
        self._client.submit({"kind": "cancel", "parent": order_id}, request_id or new_request_id())

    def cancel_all(self) -> None:
        self.refresh()
        for item in sorted(self._live):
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
        return self._states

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
            if action["kind"] == "open":
                self._opened[order["instrument"]] = written.id
        elif action["kind"] == "reprice":
            sent = self._orders.get(action["parent"])
            if sent is not None:
                self._replaced(action["parent"], written.id, sent.instrument)

    def set_trading_state(self, state: TradingState) -> None:
        # The signer enforces its own tighten-only mode; this records the engine's view.
        self.state = state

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
            state = self._states.get(item)
            total += sent.size - (Decimal(state.filled) if state else Decimal(0))
        return total

    def remember_open(self, instrument: str, item: str) -> None:
        """After a restart: the open item behind a position, recovered from receipts."""
        self._opened[instrument] = item
