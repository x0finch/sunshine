"""The rehearsal's hosted strategy, as an agent submits it: an ordinary NautilusTrader strategy.

On its first quote it offers one contract at the bid, through the only execution client its
node has (the warden's), and prints every order event it is given. It counts its starts in
the memory its warden keeps for it, and tells the human through its warden once.
"""

from decimal import Decimal

from arb.hosted.facilities import MemoryUnavailable, notify, recall, remember
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import InstrumentId, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy


class SellerConfig(StrategyConfig):
    def __init__(self, *, instrument: str, **_kwargs: object) -> None:
        super().__init__()
        self.instrument = instrument


class Seller(Strategy):
    def __init__(self, config: SellerConfig) -> None:
        super().__init__(config)
        self._instrument_id = InstrumentId.from_str(config.instrument)
        self._sent = False

    def on_start(self) -> None:
        print(f"rehearsal seller started on {self._instrument_id}", flush=True)
        try:
            starts = int(recall("starts") or "0") + 1
            remember("starts", str(starts))
            print(f"rehearsal seller remembers start {starts}", flush=True)
        except MemoryUnavailable as e:
            print(f"rehearsal seller memory unavailable: {e}", flush=True)
        if notify("rehearsal seller started"):
            print("rehearsal seller notified", flush=True)
        self.subscribe_quotes(self._instrument_id)

    def on_quote(self, quote: object) -> None:
        if self._sent:
            return
        self._sent = True
        instrument = self.cache.instrument(self._instrument_id)
        order = self.order_factory.limit(
            self._instrument_id,
            OrderSide.SELL,
            instrument.make_qty(Decimal(1)),
            quote.bid_price,  # type: ignore[attr-defined]
            time_in_force=TimeInForce.GTC,
        )
        print(f"rehearsal seller offers 1 at {quote.bid_price}", flush=True)  # type: ignore[attr-defined]
        self.submit_order(order)

    def on_order_event(self, event: object) -> None:
        print(f"rehearsal seller order event {type(event).__name__}", flush=True)
