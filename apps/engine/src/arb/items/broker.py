"""A Broker that hands orders to the signing machine instead of the venue.

The engine then holds only a read-only key: an order exists only once the signer, after its
own checks and the human's approval, places it.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from arb.core.ports import TradingState
from arb.core.types import Intent, OrderIntent
from arb.items.client import FINAL, ItemClient, ItemState, decimal_text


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

    def before_write(self, hook: Callable[[str], None]) -> None:
        """`hook` gets each item's id after it is signed and before it is written."""
        self._client.before_write(hook)

    def written(self, item_id: str) -> dict[str, Any] | None:
        """The action of an item this strategy wrote; None when the item store has none."""
        return self._client.written(item_id)

    def submit_limit(self, intent: OrderIntent) -> str:
        order = {
            "instrument": intent.contract.instrument_id,
            "side": intent.side.value.lower(),
            "size": decimal_text(intent.contracts),
            "price": decimal_text(intent.limit_price),
        }
        instrument = intent.contract.instrument_id
        if intent.intent is Intent.SELL_OPEN:
            item = self._client.submit({"kind": "open", "order": order})
            self._opened[instrument] = item
        else:
            parent = self._opened.get(instrument)
            if parent is None:
                raise RuntimeError(f"no open item on record for {instrument}; cannot close it")
            item = self._client.submit({"kind": "close", "parent": parent, "order": order})
        self._live.add(item)
        self._orders[item] = SentOrder(instrument, order["side"], intent.contracts)
        return item

    def reprice(self, order_id: str, intent: OrderIntent) -> str:
        """A new price for a working order; the signer cancels and replaces it at the venue."""
        sent = self._orders.get(order_id)
        item = self._client.submit(
            {"kind": "reprice", "parent": order_id, "price": decimal_text(intent.limit_price)}
        )
        instrument = intent.contract.instrument_id
        # A close names the latest item of the open's chain.
        if self._opened.get(instrument) == order_id:
            self._opened[instrument] = item
        self._live.add(item)
        if sent is not None:
            self._orders[item] = SentOrder(sent.instrument, sent.side, sent.size)
        return item

    def cancel(self, order_id: str) -> None:
        self._client.submit({"kind": "cancel", "parent": order_id})

    def cancel_all(self) -> None:
        self.refresh()
        for item in sorted(self._live):
            self.cancel(item)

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
