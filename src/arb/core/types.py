from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum


class OptionKind(StrEnum):
    PUT = "P"
    CALL = "C"


class Side(StrEnum):
    BUY = "BUY"
    SELL = "SELL"


class Intent(StrEnum):
    SELL_OPEN = "SELL_OPEN"
    BUY_CLOSE = "BUY_CLOSE"


@dataclass(frozen=True, slots=True)
class OptionContract:
    """Static contract terms, always read from the venue's instrument definition."""

    instrument_id: str
    family: str
    kind: OptionKind
    strike: Decimal
    expiry: datetime
    multiplier: Decimal
    lot_size: Decimal
    min_quantity: Decimal
    price_tick: Decimal


@dataclass(frozen=True, slots=True)
class OptionQuote:
    contract: OptionContract
    bid: Decimal | None
    ask: Decimal | None
    delta: Decimal | None
    mark: Decimal | None
    ts: datetime
    greeks_ts: datetime | None = None

    @property
    def mid(self) -> Decimal | None:
        if self.bid is None or self.ask is None:
            return None
        return (self.bid + self.ask) / 2


@dataclass(frozen=True, slots=True)
class Position:
    """Net position in one contract; `contracts` is negative when short."""

    contract: OptionContract
    contracts: Decimal


@dataclass(frozen=True, slots=True)
class DailyPrice:
    day: date
    price: Decimal


@dataclass(frozen=True, slots=True)
class OrderIntent:
    """What a strategy wants to send. Only the risk gate may turn it into an order."""

    cycle_id: str
    intent: Intent
    contract: OptionContract
    contracts: Decimal
    limit_price: Decimal
    # A risk-triggered buy-back. It may pass even when trading is halted, because the
    # gate still verifies that it can only shrink an existing short.
    emergency: bool = False

    @property
    def side(self) -> Side:
        return Side.SELL if self.intent is Intent.SELL_OPEN else Side.BUY
