from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum


def new_request_id() -> str:
    """A request id nothing else will choose: 32 of the characters the contracts allow."""
    return uuid.uuid4().hex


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
    # The request this order answers. An item carries it and the item store takes one item
    # per strategy and request id, so the same intent sent again cannot become a second
    # order. An agent strategy's request names its own; a built-in strategy's is made here.
    request_id: str = field(default_factory=new_request_id)
    # The order a close buys back. None: the broker names the open it has for the instrument.
    parent: str | None = None
    # A human's close request, signed once with the passkey, that this close or its reprice
    # names (#72): the signer lets it through without an approval of its own while the request
    # is in effect there. None: it waits for an approval as before.
    close_request: str | None = None

    @property
    def side(self) -> Side:
        return Side.SELL if self.intent is Intent.SELL_OPEN else Side.BUY
