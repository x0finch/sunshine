from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from typing import Literal, Protocol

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
class Tool:
    """A read-only question a button asks: it changes nothing and answers with text."""

    key: str
    label: str
    answer: Callable[[], str]


@dataclass(frozen=True, slots=True)
class Section:
    """Something beside the strategies that reports its own state, such as an advisor.

    The overview shows `summary` as one line; its own page shows `lines` and a button
    for each tool.
    """

    key: str
    title: str
    summary: Callable[[], str]
    lines: Callable[[], list[str]]
    tools: tuple[Tool, ...] = ()


class Responder(Protocol):
    """What a chat transport needs from whatever answers commands and buttons."""

    def handle_command(
        self, user_id: int, user: str, text: str, chat_id: int | None = None
    ) -> Reply | None: ...

    def handle_button(
        self, user_id: int, user: str, data: str, chat_id: int | None = None
    ) -> Reply: ...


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
    # When each strategy has an account of its own: one formatted line per strategy, shown
    # under its name instead of a shared equity and margin.
    accounts: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class Action:
    """A request the control thread hands to the trading thread to carry out."""

    kind: Literal["close", "halt"]
    strategy: str = ""


class ControlStore(Protocol):
    """What the operator's commands read and write; the main `Store` is one."""

    def param_overrides(self) -> dict[str, dict[str, str]]: ...
    def set_param_override(self, strategy: str, key: str, value: str | None) -> None: ...
    def open_params(self) -> dict[str, dict[str, str]]: ...
    def set_open_params(self, strategy: str, values: dict[str, str]) -> None: ...
    def paused(self) -> set[str]: ...
    def set_paused(self, strategy: str, paused: bool) -> None: ...
    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None: ...
