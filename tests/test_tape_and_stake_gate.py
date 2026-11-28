from __future__ import annotations

import pytest

from arb.core.tape import PriceTape
from arb.risk.stake_gate import StakeGate, StakeLimits

LIMITS = StakeLimits(
    max_stake=5.0,
    max_orders_per_window=2,
    max_trades_per_window=1,
    max_trades_per_day=3,
    max_daily_loss=10.0,
    min_balance=50.0,
)


def tape_with(prices: dict[int, float]) -> PriceTape:
    tape = PriceTape()
    for second, price in prices.items():
        tape.add(second * 1000 + 250, price)
    return tape


def test_mean_over_the_stamped_seconds() -> None:
    tape = tape_with({t: 100.0 + t for t in range(1, 61)})
    assert tape.mean(60, 60, 50) == pytest.approx(130.5)
    assert tape.mean(60, 10, 10) == pytest.approx(155.5)
    assert tape.latest() == (60, 160.0)


def test_a_thin_average_is_refused() -> None:
    tape = tape_with({t: 100.0 for t in range(1, 61) if t % 2})
    assert tape.mean(60, 60, 50) is None
    assert tape.mean(60, 60, 30) == pytest.approx(100.0)
    assert PriceTape().mean(60, 60, 1) is None and PriceTape().latest() is None


def test_known_and_recent_skip_missing_seconds() -> None:
    tape = tape_with({1: 10.0, 2: 11.0, 4: 13.0})
    assert tape.known(1, 4) == (34.0, 3)
    assert tape.known(5, 9) == (0.0, 0)
    assert tape.recent(3, 4) == [11.0, 13.0]


def test_old_seconds_are_dropped() -> None:
    tape = PriceTape(keep_secs=100)
    for second in range(1, 400):
        tape.add(second * 1000, float(second))
    assert tape.known(1, 150) == (0.0, 0)
    assert tape.known(399, 399) == (399.0, 1)


def gate(enabled: bool = True) -> StakeGate:
    return StakeGate(LIMITS, lambda: enabled)


def test_a_normal_order_passes() -> None:
    assert gate().check(5.0, 300, "d1", 1000.0) is None


def test_each_limit_refuses_with_a_reason() -> None:
    assert "switched off" in (gate(False).check(5.0, 300, "d1", 1000.0) or "")
    assert "stake" in (gate().check(5.01, 300, "d1", 1000.0) or "")
    assert "stake" in (gate().check(0.0, 300, "d1", 1000.0) or "")
    assert "balance" in (gate().check(5.0, 300, "d1", 54.0) or "")


def test_one_trade_per_window_and_a_daily_cap() -> None:
    g = gate()
    g.record_trade(300, "d1")
    assert "window" in (g.check(5.0, 300, "d1", 1000.0) or "")
    assert g.check(5.0, 600, "d1", 1000.0) is None
    g.record_trade(600, "d1")
    g.record_trade(900, "d1")
    assert "daily trade limit" in (g.check(5.0, 1200, "d1", 1000.0) or "")
    assert g.check(5.0, 1200, "d2", 1000.0) is None, "a new day starts fresh"


def test_daily_loss_stops_trading_until_the_next_day() -> None:
    g = gate()
    g.record_result("d1", -6.0)
    assert g.check(5.0, 300, "d1", 1000.0) is None
    g.record_result("d1", -4.0)
    assert "daily loss" in (g.check(5.0, 300, "d1", 1000.0) or "")
    g.record_result("d1", 3.0)
    assert g.check(5.0, 300, "d1", 1000.0) is None, "winnings count against the loss"
    assert g.daily_pnl("d1") == pytest.approx(-7.0)


def test_unfilled_orders_are_capped_per_window() -> None:
    g = gate()
    g.record_order(300)
    assert g.check(5.0, 300, "d1", 1000.0) is None
    g.record_order(300)
    assert "order limit" in (g.check(5.0, 300, "d1", 1000.0) or "")
    assert g.check(5.0, 600, "d1", 1000.0) is None
