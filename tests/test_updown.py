from __future__ import annotations

import random

import pytest

from arb.core.updown import (
    Outcome,
    UpDownParams,
    choose,
    fair_up_probability,
    settle,
    taker_fee,
    volatility,
)

PARAMS = UpDownParams(
    window_secs=300, average_secs=60, min_edge=0.05, fee_rate=0.05,
    min_price=0.05, max_price=0.95, earliest_sec=30, latest_sec=295, vol_window_secs=300,
)  # fmt: skip


def prob(strike=100.0, price=100.0, sigma=1.0, elapsed=0.0, known_sum=0.0, known_count=0):
    return fair_up_probability(strike, price, sigma, elapsed, 300, 60, known_sum, known_count)


def test_at_the_strike_it_is_even_odds() -> None:
    assert prob() == pytest.approx(0.5)
    assert prob(elapsed=200) == pytest.approx(0.5)


def test_further_above_the_strike_and_later_in_the_window_is_more_likely_up() -> None:
    assert prob(price=105) > prob(price=101) > 0.5 > prob(price=99)
    assert prob(price=103, elapsed=230) > prob(price=103, elapsed=10)
    assert prob(price=103, sigma=0.5) > prob(price=103, sigma=2.0)


def test_before_the_average_the_variance_is_wait_plus_a_third_of_the_average() -> None:
    # 140s until the average starts, plus 60/3: variance 160, sd 12.649; z = 10/12.649
    assert prob(price=110, sigma=1.0, elapsed=100) == pytest.approx(0.7854, abs=1e-3)


def test_inside_the_average_known_seconds_lock_the_result_in() -> None:
    # 50 of 60 seconds known at 103 each; spot has fallen back to the strike.
    locked = prob(price=100, sigma=1.0, elapsed=290, known_sum=103 * 50, known_count=50)
    assert locked > 0.95
    # The same spot with nothing known yet is a coin flip.
    assert prob(price=100, sigma=1.0, elapsed=240) == pytest.approx(0.5)


def test_at_the_end_the_result_is_decided_and_a_tie_is_up() -> None:
    assert prob(price=1, elapsed=300, known_sum=60 * 100.0, known_count=60) == 1.0
    assert prob(price=1, elapsed=300, known_sum=60 * 99.99, known_count=60) == 0.0
    assert prob(price=100, sigma=0.0, elapsed=100) == 1.0
    assert prob(price=99.9, sigma=0.0, elapsed=100) == 0.0


def test_volatility_is_the_spread_of_one_step_changes() -> None:
    assert volatility([100, 101, 100, 101, 100]) == pytest.approx(1.0)
    assert volatility([100, 100, 100]) == 0.0
    assert volatility([100]) == 0.0


def test_volatility_over_a_longer_step_sees_what_smoothing_hides() -> None:
    # A random walk scales with the square root of the step, so every step agrees.
    rng = random.Random(7)
    walk = [0.0]
    for _ in range(4000):
        walk.append(walk[-1] + rng.choice((1.0, -1.0)))
    assert volatility(walk, 30) == pytest.approx(volatility(walk), rel=0.35)
    # Smoothing it hides most of the one-step movement but not the distance travelled.
    smooth = [sum(walk[i - 9 : i + 1]) / 10 for i in range(9, len(walk))]
    assert volatility(smooth) < 0.5 * volatility(walk)
    assert volatility(smooth, 30) > 2 * volatility(smooth)
    assert volatility([1.0, 2.0, 3.0], 30) == 0.0


def test_fee_peaks_at_even_odds() -> None:
    assert taker_fee(0.5, 0.05) == pytest.approx(0.0125)
    assert taker_fee(0.9, 0.05) == pytest.approx(0.0045)
    assert taker_fee(0.5, 0.05) > taker_fee(0.3, 0.05) > taker_fee(0.05, 0.05)


def test_choose_takes_the_side_with_enough_edge_after_fees() -> None:
    pick = choose(0.70, 0.60, 0.42, 120, PARAMS)
    assert pick is not None and pick.outcome is Outcome.UP
    assert pick.edge == pytest.approx(0.70 - 0.60 - 0.05 * 0.6 * 0.4)
    down = choose(0.30, 0.75, 0.55, 120, PARAMS)
    assert (
        down is not None and down.outcome is Outcome.DOWN and down.probability == pytest.approx(0.7)
    )


def test_choose_refuses_thin_edges_bad_prices_and_bad_timing() -> None:
    assert choose(0.64, 0.60, 0.42, 120, PARAMS) is None, "0.04 before fees is not enough"
    assert choose(0.70, None, None, 120, PARAMS) is None
    assert choose(0.999, 0.96, 0.05, 120, PARAMS) is None, "above the price ceiling"
    assert choose(0.70, 0.60, 0.42, 10, PARAMS) is None, "too early"
    assert choose(0.70, 0.60, 0.42, 299, PARAMS) is None, "too late"


def test_settle_pays_one_per_share_on_a_win_minus_price_and_fee() -> None:
    fee = taker_fee(0.6, 0.05)
    assert settle(Outcome.UP, True, 10, 0.6, 0.05) == pytest.approx(10 * (0.4 - fee))
    assert settle(Outcome.UP, False, 10, 0.6, 0.05) == pytest.approx(10 * (-0.6 - fee))
    assert settle(Outcome.DOWN, False, 10, 0.4, 0.05) > 0
