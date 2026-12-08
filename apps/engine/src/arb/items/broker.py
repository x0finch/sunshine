"""A Broker that hands orders to the signing machine instead of the venue.

The engine then holds only a read-only key: an order exists only once the signer, after its
own checks and the human's approval, places it.
"""

from __future__ import annotations

from arb.core.ports import TradingState
from arb.core.types import Intent, OrderIntent
from arb.items.client import FINAL, ItemClient, decimal_text


class SignerBroker:
    def __init__(self, client: ItemClient) -> None:
        self._client = client
        # The open item that built each instrument's position; a close must name it.
        self._opened: dict[str, str] = {}
        self._live: set[str] = set()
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
            item = self._client.submit({"kind": "open", "order": order})
            self._opened[instrument] = item
        else:
            parent = self._opened.get(instrument)
            if parent is None:
                raise RuntimeError(f"no open item on record for {instrument}; cannot close it")
            item = self._client.submit({"kind": "close", "parent": parent, "order": order})
        self._live.add(item)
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

    def refresh(self) -> None:
        """Forget items the signer has finished with."""
        states = self._client.states()
        self._live = {
            i for i in self._live if states.get(i) is None or states[i].status not in FINAL
        }

    def remember_open(self, instrument: str, item: str) -> None:
        """After a restart: the open item behind a position, recovered from receipts."""
        self._opened[instrument] = item
