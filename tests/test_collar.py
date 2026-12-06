from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest

from arb.config import load_collar
from arb.core.collar import offers, read
from arb.core.signal import IncompleteHistory
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote

D = Decimal
PARAMS = load_collar(Path("config/strategy.collar.yaml")).params
TODAY = date(2026, 12, 6)
NOW = datetime(2026, 12, 6, 9, tzinfo=UTC)


def history(days: int = 800, level: float = 100.0, peak: float = 100.0) -> list[DailyPrice]:
    """Flat at `level`, with one day at `peak` 100 days ago."""
    out = []
    for back in range(days, 0, -1):
        price = peak if back == 100 else level
        out.append(DailyPrice(TODAY - timedelta(days=back), D(str(price))))
    return out


def quote(kind: OptionKind, strike: int, bid: str | None, ask: str | None, days: int = 60):
    expiry = datetime.combine(TODAY + timedelta(days=days), datetime.min.time(), UTC).replace(
        hour=8
    )
    letter = "P" if kind is OptionKind.PUT else "C"
    contract = OptionContract(
        f"BTC-USD-{expiry:%y%m%d}-{strike}-{letter}", "BTC-USD", kind, D(strike), expiry,
        D("0.01"), D(1), D(1), D("0.0001"),
    )  # fmt: skip
    return OptionQuote(contract, D(bid) if bid else None, D(ask) if ask else None, None, None, NOW)


def test_near_the_high_with_a_slow_rise_fires() -> None:
    reading = read(history(peak=102), D(100), TODAY, PARAMS)
    assert reading.fired
    assert reading.high == D(102)
    assert reading.rise == 0


def test_a_fast_rise_to_the_high_does_not_fire() -> None:
    reading = read(history(level=80), D(100), TODAY, PARAMS)
    assert reading.from_high == 0
    assert reading.rise == D("0.25")
    assert not reading.fired


def test_far_below_the_high_does_not_fire() -> None:
    reading = read(history(peak=150), D(100), TODAY, PARAMS)
    assert not reading.fired
    assert round(reading.from_high, 3) == D("-0.333")


def test_a_high_older_than_the_window_is_forgotten() -> None:
    old = [DailyPrice(TODAY - timedelta(days=PARAMS.high_days + 50), D(500))]
    reading = read([*old, *history(days=PARAMS.high_days)], D(100), TODAY, PARAMS)
    assert reading.high == D(100)


def test_short_or_stale_history_gives_no_reading() -> None:
    with pytest.raises(IncompleteHistory):
        read(history(days=20), D(100), TODAY, PARAMS)
    stale = [p for p in history() if p.day < TODAY - timedelta(days=5)]
    with pytest.raises(IncompleteHistory):
        read(stale, D(100), TODAY, PARAMS)
    with pytest.raises(IncompleteHistory):
        read(history(days=300), D(100), TODAY, PARAMS)


def test_the_highest_call_that_pays_for_the_put_is_offered() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.CALL, 110, "0.030", "0.031"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
        quote(OptionKind.CALL, 120, "0.015", "0.016"),
    ]
    found = offers(chain, D(100), TODAY, PARAMS)
    assert len(found) == 1
    collar = found[0]
    assert collar.put.contract.strike == 90 and collar.call.contract.strike == 115
    assert collar.credit == D("0.001")
    assert collar.floor == D("-0.1") and collar.cap == D("0.15")
    assert collar.days == 60


def test_each_floor_and_expiry_gets_its_own_offer_nearest_first() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.PUT, 80, "0.009", "0.010"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
        quote(OptionKind.CALL, 130, "0.011", "0.012"),
        quote(OptionKind.PUT, 90, "0.029", "0.030", days=90),
        quote(OptionKind.CALL, 120, "0.031", "0.032", days=90),
    ]
    found = offers(chain, D(100), TODAY, PARAMS)
    assert [(c.days, int(c.put.contract.strike), int(c.call.contract.strike)) for c in found] == [
        (60, 90, 115),
        (60, 80, 130),
        (90, 90, 120),
    ]


def test_no_offer_when_no_call_pays_for_the_put() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.CALL, 115, "0.010", "0.011"),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []


def test_contracts_outside_the_tenor_or_without_a_price_are_ignored() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020", days=10),
        quote(OptionKind.CALL, 115, "0.021", "0.022", days=10),
        quote(OptionKind.PUT, 90, "0.019", None),
        quote(OptionKind.CALL, 115, None, "0.022"),
        quote(OptionKind.PUT, 90, "0.019", "0.020", days=300),
        quote(OptionKind.CALL, 115, "0.021", "0.022", days=300),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []


def test_a_strike_far_from_every_wanted_floor_is_not_used() -> None:
    chain = [
        quote(OptionKind.PUT, 60, "0.001", "0.002"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []
