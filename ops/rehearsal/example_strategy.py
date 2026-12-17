# The hosted strategy the rehearsal's outside agent submits, as an agent would write one:
# all of a bundle, in one file, with code.entry `strategy:Seller`.
from decimal import Decimal

from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import InstrumentId, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy


class SellerConfig(StrategyConfig):
    # Claims the orders on its instrument that the node finds after a restart.
    def __new__(cls, *, instrument, **_other):
        ids = [InstrumentId.from_str(instrument)]
        return super().__new__(cls, external_order_instrument_ids=ids)

    def __init__(self, *, instrument, contracts, **_other):
        super().__init__()
        self.instrument = instrument
        self.contracts = contracts


class Seller(Strategy):
    """Sells the configured contracts once, at the first ask it sees."""

    def __init__(self, config):
        super().__init__(config)
        self._instrument_id = InstrumentId.from_str(config.instrument)
        self._contracts = Decimal(config.contracts)
        self._sent = False

    def on_start(self):
        self.subscribe_quotes(self._instrument_id)

    def on_quote(self, quote):
        if self._sent:
            return
        self._sent = True
        instrument = self.cache.instrument(self._instrument_id)
        order = self.order_factory.limit(
            self._instrument_id,
            OrderSide.SELL,
            instrument.make_qty(self._contracts),
            quote.ask_price,
            time_in_force=TimeInForce.GTC,
        )
        self.submit_order(order)

    def on_order_rejected(self, event):
        self.log.warning(f"not placed: {event.reason}")

    def on_order_filled(self, event):
        self.log.info(f"sold {event.last_qty} at {event.last_px}")
