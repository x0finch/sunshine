from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date
from decimal import Decimal
from enum import StrEnum

from arb.core.expiry import select_expiry
from arb.core.selection import is_out_of_the_money, select_contract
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
    max_spread_ratio: Decimal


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
    """One pass of the daily rule. Called again after a close or settlement confirms flat.

    Sell the option struck at the moving average, on the side spot is not on: a put
    when spot is above it, a call when below. Hold to expiry unless spot crosses the
    strike of the held contract, in which case buy it back.
    """
    try:
        signal = compute_signal(history, today, params.ma_window)
    except IncompleteHistory as exc:
        return Decision(today, Action.SKIP, f"index history incomplete: {exc}", alert=True)

    if position is not None and position.contracts != 0:
        held = position.contract
        if held.expiry.astimezone(UTC).date() <= today:
            return Decision(today, Action.AWAIT_SETTLEMENT, "position settles today", signal, held)
        # The held strike is the average as it stood at entry, so the test is against
        # that strike and not against today's average.
        if not is_out_of_the_money(held.kind, held.strike, signal.price):
            return Decision(
                today,
                Action.CLOSE,
                f"spot {signal.price} crossed strike {held.strike}",
                signal,
                held,
                abs(position.contracts),
            )
        return Decision(today, Action.HOLD, "strike not breached", signal, held)

    expiry = select_expiry(
        today,
        (q.contract.expiry for q in quotes),
        params.min_days,
        params.max_days,
        params.target_days,
    )
    if expiry is None:
        return Decision(today, Action.SKIP, "no listed expiry in range", signal, alert=True)

    quote = select_contract(
        quotes,
        expiry,
        signal.target,
        signal.moving_average,
        signal.price,
        params.max_spread_ratio,
    )
    if quote is None:
        return Decision(today, Action.SKIP, "no quoted out-of-the-money strike", signal, alert=True)

    contracts = contracts_for_equity(equity, params.leverage, quote.contract)
    if contracts == 0:
        return Decision(
            today,
            Action.SKIP,
            "equity below one minimum order",
            signal,
            quote.contract,
            alert=True,
        )

    return Decision(
        today,
        Action.OPEN,
        f"strike {quote.contract.strike} nearest to average",
        signal,
        quote.contract,
        contracts,
        quote.delta,
    )
