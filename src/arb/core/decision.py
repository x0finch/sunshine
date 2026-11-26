from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date
from decimal import Decimal
from enum import StrEnum

from arb.core.expiry import select_expiry
from arb.core.selection import SelectionParams, select_contract
from arb.core.signal import IncompleteHistory, Signal, compute_signal
from arb.core.sizing import contracts_for_equity
from arb.core.types import DailyPrice, OptionContract, OptionQuote, Position


class Action(StrEnum):
    HOLD = "HOLD"
    AWAIT_SETTLEMENT = "AWAIT_SETTLEMENT"
    CLOSE = "CLOSE"
    OPEN = "OPEN"
    SKIP = "SKIP"


@dataclass(frozen=True, slots=True)
class StrategyParams:
    ma_window: int
    min_days: int
    max_days: int
    target_days: int
    leverage: Decimal
    selection: SelectionParams


@dataclass(frozen=True, slots=True)
class Decision:
    day: date
    action: Action
    reason: str
    signal: Signal | None = None
    contract: OptionContract | None = None
    contracts: Decimal = Decimal(0)
    delta: Decimal | None = None
    alert: bool = False


def decide(
    today: date,
    history: Sequence[DailyPrice],
    position: Position | None,
    quotes: Sequence[OptionQuote],
    equity: Decimal,
    params: StrategyParams,
) -> Decision:
    """One pass of the daily rule. Called again after a close or settlement confirms flat."""
    try:
        signal = compute_signal(history, today, params.ma_window)
    except IncompleteHistory as exc:
        return Decision(today, Action.SKIP, f"index history incomplete: {exc}", alert=True)

    if position is not None and position.contracts != 0:
        held = position.contract
        if held.expiry.astimezone(UTC).date() <= today:
            return Decision(today, Action.AWAIT_SETTLEMENT, "position settles today", signal, held)
        if held.kind is not signal.target:
            return Decision(
                today,
                Action.CLOSE,
                f"signal flipped to {signal.target.name}",
                signal,
                held,
                abs(position.contracts),
            )
        return Decision(today, Action.HOLD, "position matches signal", signal, held)

    expiry = select_expiry(
        today,
        (q.contract.expiry for q in quotes),
        params.min_days,
        params.max_days,
        params.target_days,
    )
    if expiry is None:
        return Decision(today, Action.SKIP, "no weekly expiry in range", signal, alert=True)

    selection = select_contract(quotes, expiry, signal.target, params.selection)
    if selection is None:
        return Decision(today, Action.SKIP, "no contract inside delta bands", signal, alert=True)

    contract = selection.quote.contract
    contracts = contracts_for_equity(equity, params.leverage, contract)
    if contracts == 0:
        return Decision(
            today, Action.SKIP, "equity below one minimum order", signal, contract, alert=True
        )

    reason = "delta band widened" if selection.widened else "delta in band"
    return Decision(today, Action.OPEN, reason, signal, contract, contracts, selection.quote.delta)
