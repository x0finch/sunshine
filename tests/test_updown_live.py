from __future__ import annotations

import json
from pathlib import Path

import pytest

from arb.core.tape import PriceTape
from arb.core.updown import ReferenceParams, UpDownParams, probability_from, strike_from
from arb.obs import zh
from arb.runtime.chainlink_feed import parse, subscription

PARAMS = UpDownParams(300, 60, 0.08, 0.05, 0.15, 0.85, 5, 235, 120)
REF = ReferenceParams(lag_secs=3, min_coverage=0.8, max_age_secs=4)
START = 3000


def tape(prices: dict[int, float]) -> PriceTape:
    result = PriceTape()
    for second, price in prices.items():
        result.add(second * 1000, price)
    return result


def flat(first: int, last: int, price: float = 100.0) -> dict[int, float]:
    # A small zig-zag keeps the volatility above zero.
    return {t: price + (0.5 if t % 2 else -0.5) for t in range(first, last + 1)}


def test_strike_is_the_average_ending_at_the_lag() -> None:
    prices = {t: float(t) for t in range(START - 100, START + 1)}
    # Samples START-62 .. START-3.
    assert strike_from(tape(prices), START, PARAMS, REF) == pytest.approx(START - 32.5)


def test_strike_needs_enough_samples() -> None:
    prices = {t: 100.0 for t in range(START - 62, START - 2) if t % 3 == 0}
    assert strike_from(tape(prices), START, PARAMS, REF) is None


def test_probability_follows_the_distance_to_the_strike() -> None:
    now = START + 100
    above = probability_from(tape(flat(START - 200, now, 150.0)), 100.0, START, now, PARAMS, REF)
    below = probability_from(tape(flat(START - 200, now, 50.0)), 100.0, START, now, PARAMS, REF)
    at = probability_from(tape(flat(START - 200, now, 100.0)), 100.0, START, now, PARAMS, REF)
    assert above is not None and below is not None and at is not None
    assert above > 0.9 and below < 0.1
    assert at == pytest.approx(0.5, abs=0.2)


def test_stale_or_thin_reference_gives_no_probability() -> None:
    now = START + 100
    assert probability_from(PriceTape(), 100.0, START, now, PARAMS, REF) is None
    stale = tape(flat(START - 200, now - 10))
    assert probability_from(stale, 100.0, START, now, PARAMS, REF) is None
    thin = tape({t: p for t, p in flat(START - 200, now).items() if t % 4 == 0 or t == now})
    assert probability_from(thin, 100.0, START, now, PARAMS, REF) is None


def test_the_closing_average_locks_the_result_in() -> None:
    # Ten seconds before the shifted end, fifty seconds of the average are known and high.
    last = START - 3 + 290
    prices = flat(START - 200, last, 110.0)
    # A late drop to the strike cannot pull the average down.
    prices[last] = 100.0
    probability = probability_from(tape(prices), 105.0, START, last + 1, PARAMS, REF)
    assert probability is not None and probability > 0.99


def test_missing_seconds_inside_the_average_are_filled() -> None:
    last = START - 3 + 290
    full = flat(START - 200, last, 110.0)
    holed = {t: p for t, p in full.items() if t not in (last - 7, last - 20)}
    a = probability_from(tape(full), 109.9, START, last + 1, PARAMS, REF)
    b = probability_from(tape(holed), 109.9, START, last + 1, PARAMS, REF)
    assert a is not None and b is not None and a == pytest.approx(b, abs=0.05)


def test_after_the_shifted_end_there_is_nothing_to_say() -> None:
    last = START + 299
    assert probability_from(tape(flat(START - 200, last)), 100.0, START, last, PARAMS, REF) is None


def test_subscription_filter_is_compact_json() -> None:
    sub = json.loads(subscription("btc/usd"))["subscriptions"][0]
    assert sub["topic"] == "crypto_prices_chainlink"
    assert sub["filters"] == '{"symbol":"btc/usd"}'


def test_parse_reads_updates_and_snapshots() -> None:
    update = json.dumps(
        {"payload": {"symbol": "btc/usd", "timestamp": 1795851908000, "value": 59708.45}}
    )
    assert parse(update, "btc/usd") == [(1795851908000, 59708.45)]
    snapshot = json.dumps(
        {
            "payload": {
                "symbol": "btc/usd",
                "data": [{"timestamp": 1000, "value": 1.5}, {"timestamp": 2000, "value": 2.5}],
            }
        }
    )
    assert parse(snapshot, "btc/usd") == [(1000, 1.5), (2000, 2.5)]


def test_parse_ignores_everything_else() -> None:
    assert parse("", "btc/usd") == []
    assert parse("not json", "btc/usd") == []
    assert parse("[1, 2]", "btc/usd") == []
    assert (
        parse(json.dumps({"payload": {"symbol": "eth/usd", "value": 1, "timestamp": 1}}), "btc/usd")
        == []
    )
    assert (
        parse(json.dumps({"payload": {"symbol": "btc/usd", "data": [{"value": "x"}]}}), "btc/usd")
        == []
    )


def test_paper_summary_wording() -> None:
    assert "没有成交" in zh.paper_summary("X", 1, 0, 0, 0.0, 0.0, 1000.0)
    text = zh.paper_summary("X", 2, 10, 6, 4.5, 50.0, 1004.5)
    assert "10 笔" in text and "60%" in text and "+9.0%" in text and "1,004.50" in text


def test_shipped_configs_load() -> None:
    # Importing the strategy pulls in the framework; the loaders themselves are plain.
    from arb.strategies.pm_updown import load_limits, load_settings, taker_fee_rate, window_slug

    settings = load_settings(Path("config/strategy.pm_updown.yaml"))
    limits = load_limits(Path("config/risk.pm_updown.yaml"))
    assert settings.params.window_secs == 300 and settings.params.average_secs == 60
    assert settings.stake <= limits.max_stake
    assert window_slug("btc", 300, 1795853400) == "btc-updown-5m-1795853400"
    assert taker_fee_rate({"fee_schedule": {"exponent": "1", "rate": "0.05"}}) == 0.05
    assert taker_fee_rate({}) == 0.0
    assert taker_fee_rate({"fee_schedule": {"exponent": "2", "rate": "0.05"}}) is None
