from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Literal

Keyboard = tuple[tuple["Button", ...], ...]


@dataclass(frozen=True, slots=True)
class Button:
    text: str
    data: str


@dataclass(frozen=True, slots=True)
class Reply:
    """What goes back to the operator: a message, and/or a short pop-up for a button press."""

    text: str = ""
    buttons: Keyboard = ()
    notice: str = ""


@dataclass(frozen=True, slots=True)
class Status:
    """A snapshot the trading thread publishes for the control thread to read."""

    ts: datetime
    equity: Decimal | None
    margin_ratio: Decimal | None
    position: str | None
    trading_state: str
    dry_run: bool


@dataclass(frozen=True, slots=True)
class Action:
    """A request the control thread hands to the trading thread to carry out."""

    kind: Literal["close", "halt"]
    strategy: str = ""
