from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal
from enum import StrEnum
from typing import Protocol

from arb.core.types import DailyPrice, Intent, OptionContract, OptionQuote, OrderIntent, Position


class TradingState(StrEnum):
    ACTIVE = "ACTIVE"
    REDUCING = "REDUCING"
    HALTED = "HALTED"


# The trading-state row that holds every strategy at once.
ALL_STRATEGIES = "*"

_TIGHTNESS = {TradingState.ACTIVE: 0, TradingState.REDUCING: 1, TradingState.HALTED: 2}


def is_tighter(state: TradingState, than: TradingState) -> bool:
    return _TIGHTNESS[state] > _TIGHTNESS[than]


def tighter(
    own: tuple[TradingState, str], every: tuple[TradingState, str]
) -> tuple[TradingState, str]:
    """The state a strategy obeys: its own, unless the state for every strategy is tighter."""
    if _TIGHTNESS[every[0]] > _TIGHTNESS[own[0]]:
        return every[0], f"all strategies: {every[1]}"
    return own


@dataclass(frozen=True, slots=True)
class DecisionRecord:
    day: date
    done: bool
    action: str
    reason: str
    index_price: Decimal | None = None
    moving_average: Decimal | None = None
    target: str | None = None
    instrument_id: str | None = None
    delta: Decimal | None = None
    contracts: Decimal = Decimal(0)
    filled: Decimal = Decimal(0)


@dataclass(frozen=True, slots=True)
class FillRecord:
    order_id: str
    instrument_id: str
    side: str
    contracts: Decimal
    price: Decimal
    # None when the source does not say: a signer's receipts carry no fee.
    fee: Decimal | None
    ts: datetime


@dataclass(frozen=True, slots=True)
class EquitySnapshot:
    ts: datetime
    equity: Decimal
    position_value: Decimal | None
    margin_ratio: Decimal | None


class Store(Protocol):
    """One strategy's records. A store is opened for one strategy and sees only its rows."""

    def get_decision(self, day: date) -> DecisionRecord | None: ...
    def save_decision(self, record: DecisionRecord) -> None: ...
    def record_fill(self, fill: FillRecord) -> None: ...
    def record_equity(self, snapshot: EquitySnapshot) -> None: ...
    def day_open_equity(self, day: date) -> Decimal | None: ...
    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None: ...
    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None: ...
    def count_opens(self, day: date) -> int:
        """Opening orders sent on `day`; a close never counts against the daily cap."""
        ...

    def open_cycles(self, day: date) -> set[str]: ...
    def get_trading_state(self) -> tuple[TradingState, str]:
        """The tighter of this strategy's state and the state for every strategy."""
        ...

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        """Sets this strategy's own state only."""
        ...

    def param_overrides(self) -> dict[str, dict[str, str]]: ...
    def set_param_override(self, strategy: str, key: str, value: str | None) -> None: ...
    def open_params(self) -> dict[str, dict[str, str]]: ...
    def set_open_params(self, strategy: str, values: dict[str, str]) -> None: ...
    def paused(self) -> set[str]: ...
    def set_paused(self, strategy: str, paused: bool) -> None: ...
    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None: ...


class MarketView(Protocol):
    """What the strategy reads. Every method returns None/empty while data is not ready."""

    def history(self) -> Sequence[DailyPrice]: ...
    def position(self) -> Position | None: ...
    def quotes(self) -> Sequence[OptionQuote]: ...
    def quote(self, instrument_id: str) -> OptionQuote | None: ...
    def equity(self) -> Decimal | None: ...


class RiskView(Protocol):
    """What the risk layer reads on its own, never through the strategy."""

    def contract(self, instrument_id: str) -> OptionContract | None: ...
    def positions(self) -> Sequence[Position]: ...
    def working_sell_contracts(self) -> Decimal: ...
    def quote(self, instrument_id: str) -> OptionQuote | None: ...
    def index_ts(self) -> datetime | None: ...
    def equity(self) -> Decimal | None: ...
    def margin_ratio(self) -> Decimal | None: ...
    def unrealized_pnl(self) -> Decimal | None: ...


class Broker(Protocol):
    """The only path to the venue. Held by the order router alone."""

    def submit_limit(self, intent: OrderIntent) -> str: ...
    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        """`request_id` is the cancel's own, when what asked for it chose one."""
        ...

    def cancel_all(self) -> None: ...
    def set_trading_state(self, state: TradingState) -> None: ...


class Events(Protocol):
    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None: ...
    def fill(self, fill: FillRecord) -> None: ...
    def alert(self, message: str) -> None: ...
    def risk_reject(self, rule: str, intent: OrderIntent, detail: str) -> None: ...
    def state_change(self, old: TradingState, new: TradingState, reason: str) -> None: ...
    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None: ...
