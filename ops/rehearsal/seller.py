"""The rehearsal's hosted strategy, as an agent submits it: an ordinary NautilusTrader strategy.

On its first quote it offers one contract at the bid, through the only execution client its
node has (the warden's), and prints every order event it is given.
"""

from decimal import Decimal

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
