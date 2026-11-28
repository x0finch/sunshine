"""Gives the simulated venue the index it needs to settle options at expiry.

The framework's simulated exchange settles an expired option against an index instrument
named after the underlying coin (`BTC.OKX`) and that instrument's last index price. The
OKX adapter loads no such instrument and publishes its index under the perpetual's id, so
without this bridge a simulated option position stays open for ever. A data client is the
framework's extension point for putting an instrument and prices into the cache.

The price used is the last index value when the venue's one-minute expiry sweep runs,
not OKX's own delivery price.
"""

from __future__ import annotations

from typing import Any

from nautilus_trader.adapters.okx import OKX_VENUE
from nautilus_trader.live.clients import DataClientFactory, MarketDataClient
from nautilus_trader.model import (
    Currency,
    IndexInstrument,
    IndexPriceUpdate,
    InstrumentId,
    Price,
    Quantity,
    Symbol,
)

CLIENT_NAME = "SETTLEMENT-INDEX"
INDEX_PRICE_PRECISION = 1

_clients: list[SettlementIndexClient] = []
_coin = ""


def index_id(coin: str) -> InstrumentId:
    return InstrumentId.from_str(f"{coin}.{OKX_VENUE}")


class SettlementIndexClient(MarketDataClient):
    async def _connect(self) -> None:
        now = self.clock.timestamp_ns()
        self._index_id = index_id(_coin)
        self._handle_instrument(
            IndexInstrument(
                instrument_id=self._index_id,
                raw_symbol=Symbol(_coin),
                currency=Currency.from_str("USD"),
                price_precision=INDEX_PRICE_PRECISION,
                size_precision=0,
                price_increment=Price(10**-INDEX_PRICE_PRECISION, INDEX_PRICE_PRECISION),
                size_increment=Quantity.from_str("1"),
                ts_event=now,
                ts_init=now,
            )
        )
        _clients.append(self)

    async def _disconnect(self) -> None:
        _clients.clear()

    def publish(self, value: float, ts_event: int, ts_init: int) -> None:
        price = Price(value, INDEX_PRICE_PRECISION)
        self._handle_data(IndexPriceUpdate(self._index_id, price, ts_event, ts_init))


class SettlementIndexFactory(DataClientFactory):
    @staticmethod
    def create(*, name: Any, config: Any, cache: Any, clock: Any) -> SettlementIndexClient:
        return SettlementIndexClient(name=name, config=config, cache=cache, clock=clock, venue=None)


def configure(coin: str) -> None:
    global _coin
    _coin = coin


def relay(update: Any) -> None:
    """Re-publish an index price from the venue's stream under the settlement index id."""
    for client in _clients:
        client.publish(float(update.value), update.ts_event, update.ts_init)
