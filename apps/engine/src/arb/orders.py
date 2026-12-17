"""An order a strategy hands to the signing machine, and the instrument and position it names.

The warden turns each order request into an `OrderIntent`; the broker signs it as an item.
What the warden knows of an instrument always comes from the venue's own definition.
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


class Side(StrEnum):
    BUY = "BUY"
    SELL = "SELL"


class Intent(StrEnum):
    """What an order does to a position and on which side. The strategy says which: the
    platform allows every pairing, and the signer holds a close to the position at the venue."""

    BUY_OPEN = "BUY_OPEN"
    SELL_OPEN = "SELL_OPEN"
    BUY_CLOSE = "BUY_CLOSE"
    SELL_CLOSE = "SELL_CLOSE"

    @classmethod
    def of(cls, kind: str, side: str) -> Intent:
        """From an order request's `kind` (open or close) and `side` (buy or sell)."""
        return cls(f"{side.upper()}_{kind.upper()}")

    @property
    def kind(self) -> str:
        return "close" if self.value.endswith("_CLOSE") else "open"

    @property
    def side(self) -> Side:
        return Side.BUY if self.value.startswith("BUY_") else Side.SELL


@dataclass(frozen=True, slots=True)
class Instrument:
    """One instrument the venue lists, of any type, with what the warden needs of its terms."""

    instrument_id: str
    price_tick: Decimal


@dataclass(frozen=True, slots=True)
class Quote:
    instrument: Instrument
    bid: Decimal | None
    ask: Decimal | None
    mark: Decimal | None
    ts: datetime


@dataclass(frozen=True, slots=True)
class Position:
    """Net position in one instrument; `size` is negative when short."""

    instrument: Instrument
    size: Decimal


@dataclass(frozen=True, slots=True)
class OrderIntent:
    """What a strategy wants to send. Only its `OrderRouter` hands it to the signer."""

    # What the order belongs to: the strategy's open, its close, or the warden's own close.
    cycle_id: str
    intent: Intent
    instrument: Instrument
    size: Decimal
    limit_price: Decimal
    # The request this order answers. An item carries it and the item store takes one item
    # per strategy and request id, so the same intent sent again cannot become a second
    # order.
    request_id: str = field(default_factory=new_request_id)

    @property
    def side(self) -> Side:
        return self.intent.side
