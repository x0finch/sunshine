"""What the warden's gate reads, straight from the venue with the strategy's read-only key.

The gate trusts nothing the strategy computed, and a hosted strategy's own process is not
trusted at all: the warden reads positions, equity, quotes and contract terms itself. Reads
are kept for a few seconds so one gate check does not ask the venue the same thing twice.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import datetime
from decimal import Decimal
from typing import Any, Protocol

from arb.core.types import OptionContract, OptionQuote, Position
from arb.runtime.okx_rest import AccountSnapshot

FRESH_SECS = 3.0


class Venue(Protocol):
    def instrument(self, symbol: str, family: str) -> OptionContract | None: ...
    def option_quote(self, contract: OptionContract) -> OptionQuote: ...
    def index_price(self, index_symbol: str) -> Decimal: ...
    def account(self, currency: str, family: str) -> AccountSnapshot: ...


class RestRiskView:
    def __init__(
        self,
        venue: Venue,
        family: str,
        suffix: str,
        working_sells: Callable[[], Decimal],
        now: Callable[[], datetime],
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._venue = venue
        self._family = family
        # The engine's instrument ids carry the venue, e.g. "BTC-USD-261218-92000-P.OKX".
        self._suffix = f".{suffix}"
        self._working_sells = working_sells
        self._now = now
        self._clock = clock
        self._kept: dict[tuple[str, str], tuple[float, Any]] = {}
        self._contracts: dict[str, OptionContract | None] = {}

    def _fresh(self, key: tuple[str, str], read: Callable[[], Any]) -> Any:
        hit = self._kept.get(key)
        if hit is not None and self._clock() - hit[0] < FRESH_SECS:
            return hit[1]
        value = read()
        self._kept[key] = (self._clock(), value)
        return value

    def _symbol(self, instrument_id: str) -> str:
        return instrument_id.removesuffix(self._suffix)

    def venue_contract(self, symbol: str) -> OptionContract | None:
        # Contract terms do not change for an instrument's life.
        if symbol not in self._contracts:
            self._contracts[symbol] = self._venue.instrument(symbol, self._family)
        return self._contracts[symbol]

    def _with_suffix(self, contract: OptionContract) -> OptionContract:
        return replace(contract, instrument_id=contract.instrument_id + self._suffix)

    def contract(self, instrument_id: str) -> OptionContract | None:
        found = self.venue_contract(self._symbol(instrument_id))
        return None if found is None else self._with_suffix(found)

    def quote(self, instrument_id: str) -> OptionQuote | None:
        contract = self.venue_contract(self._symbol(instrument_id))
        if contract is None:
            return None
        quote: OptionQuote = self._fresh(
            ("quote", contract.instrument_id), lambda: self._venue.option_quote(contract)
        )
        return replace(quote, contract=self._with_suffix(contract))

    def index_ts(self) -> datetime | None:
        # The venue answered for the index just now; a failure raises and the gate refuses.
        self._fresh(("index", self._family), lambda: self._venue.index_price(self._family))
        return self._now()

    def _account(self) -> AccountSnapshot:
        currency = self._family.split("-")[0]
        snapshot: AccountSnapshot = self._fresh(
            ("account", self._family), lambda: self._venue.account(currency, self._family)
        )
        return snapshot

    def positions(self) -> Sequence[Position]:
        out = []
        for symbol, contracts in self._account().positions.items():
            contract = self.venue_contract(symbol)
            if contract is not None:
                out.append(Position(self._with_suffix(contract), contracts))
        return out

    def avg_open_price(self, instrument_id: str) -> Decimal | None:
        """The venue's average open price of a position; None where it reports none."""
        return self._account().avg_prices.get(self._symbol(instrument_id))

    def working_sell_contracts(self) -> Decimal:
        return self._working_sells()

    def equity(self) -> Decimal | None:
        return self._account().equity

    def margin_ratio(self) -> Decimal | None:
        return self._account().margin_ratio

    def unrealized_pnl(self) -> Decimal | None:
        return self._account().unrealized
