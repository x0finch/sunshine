"""Fair value and entry rule for short "Up or Down" binary markets.

A market pays 1 on "Up" when the reference price averaged over the last seconds of the
window is at or above the same average taken just before the window opened. The model is
a driftless random walk: early on, the outcome depends on where spot is against the
strike and how much time is left; inside the final averaging stretch the result locks in
second by second, because part of the average is already known.

Pure functions on floats, shared by the live strategy and the backtest.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Protocol


class Outcome(StrEnum):
    UP = "UP"
    DOWN = "DOWN"


@dataclass(frozen=True, slots=True)
class UpDownParams:
    window_secs: int
    average_secs: int
    # Minimum expected profit per share, after the fee, to take a trade.
    min_edge: float
    fee_rate: float
    min_price: float
    max_price: float
    earliest_sec: int
    latest_sec: int
    vol_window_secs: int
    # Horizon of the price changes the volatility is measured on; see `volatility`.
    vol_step_secs: int = 1


@dataclass(frozen=True, slots=True)
class Pick:
    outcome: Outcome
    price: float
    probability: float
    edge: float


def _normal_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def volatility(prices: Sequence[float], step: int = 1) -> float:
    """Per-sample standard deviation of price changes, measured over `step` samples.

    A smoothed stream moves less from one sample to the next than a random walk of the
    same reach would, so its one-step changes understate how far it travels in a minute.
    Measuring over a longer step and scaling back by its square root gives the figure
    that holds at that horizon. Zero when there is too little data.
    """
    if len(prices) < step + 2:
        return 0.0
    steps = [b - a for a, b in zip(prices, prices[step:], strict=False)]
    mean = sum(steps) / len(steps)
    return math.sqrt(sum((s - mean) ** 2 for s in steps) / len(steps) / step)


def fair_up_probability(
    strike: float,
    price: float,
    sigma: float,
    elapsed: float,
    window_secs: int,
    average_secs: int,
    known_sum: float = 0.0,
    known_count: int = 0,
) -> float:
    """Probability that the closing average ends at or above the strike.

    `sigma` is the per-second standard deviation of price changes. `known_sum` and
    `known_count` are the per-second prices already observed inside the closing average.
    """
    remaining = max(window_secs - elapsed, 0.0)
    average_starts_in = window_secs - average_secs - elapsed
    if average_starts_in > 0:
        mean = price
        # Variance of the time-average of a random walk over [start, start + n]:
        # the wait until it starts, plus a third of its own length.
        variance = sigma * sigma * (average_starts_in + average_secs / 3.0)
    else:
        total = known_count + remaining
        if total <= 0:
            return 1.0 if price >= strike else 0.0
        mean = (known_sum + remaining * price) / total
        variance = sigma * sigma * (remaining**3) / 3.0 / (total * total)
    if variance <= 0:
        return 1.0 if mean >= strike else 0.0
    return _normal_cdf((mean - strike) / math.sqrt(variance))


def taker_fee(price: float, rate: float) -> float:
    """Fee per share for taking liquidity: largest at even odds, vanishing at the extremes."""
    return rate * price * (1.0 - price)


def choose(
    probability_up: float,
    ask_up: float | None,
    ask_down: float | None,
    elapsed: float,
    params: UpDownParams,
) -> Pick | None:
    """The side worth buying at its ask, if either clears the minimum edge after fees."""
    if not params.earliest_sec <= elapsed <= params.latest_sec:
        return None
    best: Pick | None = None
    for outcome, ask, probability in (
        (Outcome.UP, ask_up, probability_up),
        (Outcome.DOWN, ask_down, 1.0 - probability_up),
    ):
        if ask is None or not params.min_price <= ask <= params.max_price:
            continue
        edge = probability - ask - taker_fee(ask, params.fee_rate)
        if edge >= params.min_edge and (best is None or edge > best.edge):
            best = Pick(outcome, ask, probability, edge)
    return best


def settle(outcome: Outcome, up_won: bool, shares: float, price: float, fee_rate: float) -> float:
    """Profit of a filled buy held to resolution, net of the taker fee."""
    won = (outcome is Outcome.UP) == up_won
    return shares * ((1.0 if won else 0.0) - price - taker_fee(price, fee_rate))


class Reference(Protocol):
    """Per-second reference prices, as `arb.core.tape.PriceTape` keeps them."""

    def latest(self) -> tuple[int, float] | None: ...
    def mean(self, last_sec: int, count: int, min_samples: int) -> float | None: ...
    def known(self, first_sec: int, last_sec: int) -> tuple[float, int]: ...
    def recent(self, count: int, upto_sec: int) -> list[float]: ...


@dataclass(frozen=True, slots=True)
class ReferenceParams:
    # The resolution average ends this many seconds before each window boundary.
    lag_secs: int
    # An average or a volatility built from fewer samples than this share is not trusted.
    min_coverage: float
    max_age_secs: int


def strike_from(
    reference: Reference, window_start: int, params: UpDownParams, ref: ReferenceParams
) -> float | None:
    """The price to beat: the closing average of the previous window."""
    needed = math.ceil(params.average_secs * ref.min_coverage)
    return reference.mean(window_start - ref.lag_secs, params.average_secs, needed)


def probability_from(
    reference: Reference,
    strike: float,
    window_start: int,
    now_sec: int,
    params: UpDownParams,
    ref: ReferenceParams,
) -> float | None:
    """Fair probability of "Up" from the samples seen so far, or None when they are stale."""
    latest = reference.latest()
    if latest is None or now_sec - latest[0] > ref.max_age_secs:
        return None
    last_sec, price = latest
    history = reference.recent(params.vol_window_secs, last_sec)
    if len(history) < params.vol_window_secs * ref.min_coverage:
        return None
    # Everything the venue averages is shifted back by the lag, so the model runs on a
    # window that starts and ends that much earlier than the market's own clock.
    start = window_start - ref.lag_secs
    elapsed = last_sec - start
    if elapsed < 0 or elapsed > params.window_secs:
        return None
    average_from = start + params.window_secs - params.average_secs + 1
    expected = max(last_sec - average_from + 1, 0)
    known_sum, known_count = reference.known(average_from, last_sec)
    if expected and known_count < expected * ref.min_coverage:
        return None
    if known_count:
        # Missing seconds are filled with the mean of the seconds that did arrive.
        known_sum, known_count = known_sum / known_count * expected, expected
    return fair_up_probability(
        strike,
        price,
        volatility(history, params.vol_step_secs),
        elapsed,
        params.window_secs,
        params.average_secs,
        known_sum,
        known_count,
    )
