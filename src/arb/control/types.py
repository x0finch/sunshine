from __future__ import annotations

from collections.abc import Mapping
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
    """What goes back to the operator.

    `text` is a message; `notice` is the short pop-up a button press gets. `edit` asks
    the transport to rewrite the message the button sits on instead of sending a new
    one, which keeps a chat from filling up with pages. `alert` makes the pop-up modal.
    """

    text: str = ""
    buttons: Keyboard = ()
    notice: str = ""
    edit: bool = False
    alert: bool = False


@dataclass(frozen=True, slots=True)
class Status:
    """A snapshot the trading thread publishes for the control thread to read."""

    ts: datetime
    equity: Decimal | None
    margin_ratio: Decimal | None
    # Open position per strategy name, already formatted; absent means flat.
    positions: Mapping[str, str]
    # Extra lines for the strategy page: what the position bets on, its real size.
    notes: Mapping[str, tuple[str, ...]]
    trading_state: str
    dry_run: bool


@dataclass(frozen=True, slots=True)
class Action:
    """A request the control thread hands to the trading thread to carry out."""

    kind: Literal["close", "halt"]
    strategy: str = ""
