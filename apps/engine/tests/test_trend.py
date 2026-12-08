from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest

from arb.core.signal import IncompleteHistory
from arb.core.trend import (
    TrendParams,
    Verdict,
    choose,
    contracts_for_budget,
    ema,
    evaluate,
    volatility_rank,
)
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote

D = Decimal
TODAY = date(2026, 12, 3)
PARAMS = TrendParams(
    fast_days=6, slow_days=60, history_days=250, rank_window_days=365, max_rank=0.38,
    min_days=8, max_days=21, target_days=14, target_delta=D("0.40"), budget=D("0.05"),
)  # fmt: skip


def prices(path: list[float]) -> list[DailyPrice]:
    first = TODAY - timedelta(days=len(path) - 1)
    return [DailyPrice(first + timedelta(days=i), D(str(p))) for i, p in enumerate(path)]


def vols(today: float, past: float = 0.6, days: int = 365) -> dict[date, float]:
    out = {TODAY - timedelta(days=i): past + i * 1e-6 for i in range(1, days + 1)}
    out[TODAY] = today
    return out


def test_ema_weights_recent_values_more() -> None:
    assert ema([1.0, 1.0, 1.0], 6) == [1.0, 1.0, 1.0]
    rising = ema([float(i) for i in range(100)], 6)
    assert 99 - rising[-1] == pytest.approx(2.5, abs=0.01)
    assert ema([float(i) for i in range(100)], 60)[-1] < rising[-1]


def test_volatility_rank_is_the_share_of_cheaper_days() -> None:
    assert volatility_rank([0.4, 0.5, 0.6, 0.7], 0.55) == 0.5
    assert volatility_rank([0.4, 0.5], 0.3) == 0.0


def test_a_steady_trend_is_quiet() -> None:
    signal = evaluate(prices([100 + i for i in range(250)]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is Verdict.QUIET and signal.kind is None
    assert signal.fast > signal.slow and signal.rank == 0.0


def cross_up() -> list[float]:
    # A long decline, then a jump on the last day large enough to lift the fast average.
    path = [400 - i for i in range(249)]
    return [*path, path[-1] * 2.0]


def test_a_cross_up_with_cheap_options_says_buy_a_call() -> None:
    signal = evaluate(prices(cross_up()), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is Verdict.BUY and signal.kind is OptionKind.CALL
    assert signal.day == TODAY and signal.volatility == 0.3


def test_a_cross_with_dear_options_is_reported_but_not_bought() -> None:
    signal = evaluate(prices(cross_up()), vols(0.9), TODAY, PARAMS)
    assert signal.verdict is Verdict.TOO_DEAR and signal.kind is OptionKind.CALL
    assert signal.rank == 1.0


def test_a_cross_down_says_buy_a_put() -> None:
    path = [100 + i for i in range(249)]
    signal = evaluate(prices([*path, path[-1] * 0.5]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is Verdict.BUY and signal.kind is OptionKind.PUT


def test_yesterdays_cross_is_not_todays() -> None:
    path = cross_up()
    signal = evaluate(prices([*path[1:], path[-1]]), vols(0.3), TODAY, PARAMS)
    assert signal.verdict is Verdict.QUIET


def test_gaps_in_either_history_give_no_verdict() -> None:
    history = prices(cross_up())
    with pytest.raises(IncompleteHistory, match="daily prices"):
        evaluate(history[:100] + history[101:], vols(0.3), TODAY, PARAMS)
    with pytest.raises(IncompleteHistory, match="volatility"):
        evaluate(history, vols(0.3, days=200), TODAY, PARAMS)
    no_today = {d: v for d, v in vols(0.3).items() if d != TODAY}
    with pytest.raises(IncompleteHistory, match="none for today"):
        evaluate(history, no_today, TODAY, PARAMS)


def contract(days: int, strike: int, kind: OptionKind) -> OptionContract:
    expiry = datetime.combine(TODAY + timedelta(days=days), datetime.min.time(), UTC).replace(
        hour=8
    )
    return OptionContract(
        f"BTC-USD-{expiry:%y%m%d}-{strike}-{kind.value}", "BTC-USD", kind, D(strike), expiry,
        D("0.01"), D(1), D(1), D("0.0001"),
    )  # fmt: skip


def quote(days: int, strike: int, kind: OptionKind, delta: str | None, ask: str | None = "0.02"):
    now = datetime(2026, 12, 3, 9, 5, tzinfo=UTC)
    return OptionQuote(
        contract(days, strike, kind), D("0.019"), D(ask) if ask else None,
        D(delta) if delta else None, D("0.0195"), now,
    )  # fmt: skip


def test_choose_takes_the_nearest_expiry_then_the_nearest_delta() -> None:
    quotes = [
        quote(7, 60000, OptionKind.CALL, "0.40"),  # too soon
        quote(15, 58000, OptionKind.CALL, "0.55"),
        quote(15, 60000, OptionKind.CALL, "0.42"),
        quote(15, 62000, OptionKind.CALL, "0.30"),
        quote(22, 60000, OptionKind.CALL, "0.40"),  # too far
        quote(15, 60000, OptionKind.PUT, "-0.40"),
        quote(15, 61000, OptionKind.CALL, "0.39", ask=None),  # nothing offered
        quote(15, 61500, OptionKind.CALL, None),  # no delta yet
    ]
    picked = choose(quotes, TODAY, OptionKind.CALL, PARAMS)
    assert picked is not None and picked.contract.strike == 60000 and picked.delta == D("0.42")
    put = choose(quotes, TODAY, OptionKind.PUT, PARAMS)
    assert put is not None and put.contract.kind is OptionKind.PUT
    assert choose(quotes[:1], TODAY, OptionKind.CALL, PARAMS) is None


def test_choose_prefers_the_expiry_nearest_fourteen_days() -> None:
    quotes = [quote(9, 60000, OptionKind.CALL, "0.40"), quote(16, 60000, OptionKind.CALL, "0.45")]
    picked = choose(quotes, TODAY, OptionKind.CALL, PARAMS)
    assert picked is not None and (picked.contract.expiry.date() - TODAY).days == 16


def test_contracts_fit_the_budget_in_whole_lots() -> None:
    held = contract(14, 60000, OptionKind.CALL)
    # 0.02 a coin on a 0.01-coin contract is 0.0002 a contract.
    assert contracts_for_budget(D("0.25"), D("0.02"), held) == 1250
    assert contracts_for_budget(D("0.00039"), D("0.02"), held) == 1
    assert contracts_for_budget(D("0.0001"), D("0.02"), held) == 0
    assert contracts_for_budget(D(0), D("0.02"), held) == 0
