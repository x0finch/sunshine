"""What the warden reads, straight from the venue with the strategy's read-only key.

The warden trusts nothing the strategy computed for what it reports and closes: it reads
positions, equity, quotes and instrument terms itself. Reads are kept for a few seconds so one
round does not ask the venue the same thing twice.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Sequence
from dataclasses import replace
from decimal import Decimal
from typing import Any, Protocol

from arb.okx_rest import AccountSnapshot
from arb.orders import Instrument, Position, Quote

FRESH_SECS = 3.0


class Venue(Protocol):
    def instrument(self, symbol: str) -> Instrument | None: ...
    def quote(self, instrument: Instrument) -> Quote: ...
    def account(self, currency: str) -> AccountSnapshot: ...


class VenueView:
    def __init__(
        self,
        venue: Venue,
        suffix: str,
        currency: str,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._venue = venue
        # The engine's instrument ids carry the venue, e.g. "BTC-USD-SWAP.OKX".
        self._suffix = f".{suffix}"
        # The currency equity is read in when the asker names none.
        self._currency = currency
        self._clock = clock
        self._kept: dict[tuple[str, str], tuple[float, Any]] = {}
        self._instruments: dict[str, Instrument | None] = {}

    def _fresh(self, key: tuple[str, str], read: Callable[[], Any]) -> Any:
        hit = self._kept.get(key)
        if hit is not None and self._clock() - hit[0] < FRESH_SECS:
            return hit[1]
        value = read()
        self._kept[key] = (self._clock(), value)
        return value

    def _symbol(self, instrument_id: str) -> str:
        return instrument_id.removesuffix(self._suffix)

    def venue_instrument(self, symbol: str) -> Instrument | None:
        # An instrument's terms do not change for its life.
        if symbol not in self._instruments:
            self._instruments[symbol] = self._venue.instrument(symbol)
        return self._instruments[symbol]

    def _with_suffix(self, instrument: Instrument) -> Instrument:
        return replace(instrument, instrument_id=instrument.instrument_id + self._suffix)

    def quote(self, instrument_id: str) -> Quote | None:
        instrument = self.venue_instrument(self._symbol(instrument_id))
        if instrument is None:
            return None
        quote: Quote = self._fresh(
            ("quote", instrument.instrument_id), lambda: self._venue.quote(instrument)
        )
        return replace(quote, instrument=self._with_suffix(instrument))

    def _account(self, currency: str | None = None) -> AccountSnapshot:
        currency = currency or self._currency
        snapshot: AccountSnapshot = self._fresh(
            ("account", currency), lambda: self._venue.account(currency)
        )
        return snapshot

    def positions(self) -> Sequence[Position]:
        """Every position the subaccount holds, of any instrument type."""
        out = []
        for symbol, size in self._account().positions.items():
            instrument = self.venue_instrument(symbol)
            if instrument is not None:
                out.append(Position(self._with_suffix(instrument), size))
        return out

    def avg_open_price(self, instrument_id: str) -> Decimal | None:
        """The venue's average open price of a position; None where it reports none."""
        return self._account().avg_prices.get(self._symbol(instrument_id))

    def equity(self, currency: str | None = None) -> Decimal | None:
        return self._account(currency).equity
