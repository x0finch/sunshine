"""An order a strategy hands to the signing machine, and the contract and position it names.

The warden turns each order request into an `OrderIntent`; the broker signs it as an item.
Contract terms always come from the venue's instrument definition.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime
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


@dataclass(frozen=True, slots=True)
class Position:
    """Net position in one contract; `contracts` is negative when short."""

    contract: OptionContract
    contracts: Decimal


@dataclass(frozen=True, slots=True)
class OrderIntent:
    """What a strategy wants to send. Only its `OrderRouter` hands it to the signer."""

    # What the order belongs to: the strategy's open, its close, or the warden's own close.
    cycle_id: str
    intent: Intent
    contract: OptionContract
    contracts: Decimal
    limit_price: Decimal
    # The request this order answers. An item carries it and the item store takes one item
    # per strategy and request id, so the same intent sent again cannot become a second
    # order.
    request_id: str = field(default_factory=new_request_id)

    @property
    def side(self) -> Side:
        return Side.SELL if self.intent is Intent.SELL_OPEN else Side.BUY
