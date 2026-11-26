from __future__ import annotations

from datetime import date, timedelta
from decimal import Decimal

import pytest

from arb.core.bs import bs_delta
from arb.core.decision import Action, decide
from arb.core.expiry import select_expiry
from arb.core.selection import select_contract
from arb.core.signal import IncompleteHistory, compute_signal
from arb.core.sizing import contracts_for_equity
from arb.core.types import DailyPrice, OptionKind, Position
from tests.fakes import STRATEGY, D, contract, flat_history, quote, utc

FRIDAYS = [utc(2026, 11, 6), utc(2026, 11, 13), utc(2026, 11, 20), utc(2026, 11, 27)]


@pytest.mark.parametrize(
    ("today", "expected"),
    [
        (date(2026, 11, 2), date(2026, 11, 6)),  # Mon -> this Friday, 4 days
        (date(2026, 11, 3), date(2026, 11, 13)),  # Tue -> next Friday, 10 days, not 3
        (date(2026, 11, 4), date(2026, 11, 13)),  # Wed -> 9 days
        (date(2026, 11, 5), date(2026, 11, 13)),  # Thu -> 8 days
        (date(2026, 11, 6), date(2026, 11, 13)),  # Fri -> next Friday, 7 days
        (date(2026, 11, 7), date(2026, 11, 13)),  # Sat -> 6 days
        (date(2026, 11, 8), date(2026, 11, 13)),  # Sun -> 5 days
    ],
)
def test_expiry_for_each_weekday(today: date, expected: date) -> None:
    chosen = select_expiry(today, FRIDAYS, 3, 14, 7)
    assert chosen is not None and chosen.date() == expected


def test_expiry_ignores_non_weekly_and_out_of_range() -> None:
    daily = utc(2026, 11, 9)  # a Monday expiry exactly 7 days out
    assert select_expiry(date(2026, 11, 2), [daily], 3, 14, 7) is None
    assert select_expiry(date(2026, 11, 2), [utc(2026, 11, 27)], 3, 14, 7) is None


@pytest.mark.parametrize(
    ("last", "target"),
    [("130000", OptionKind.PUT), ("100000", OptionKind.CALL), ("70000", OptionKind.CALL)],
)
def test_direction_above_equal_below(last: str, target: OptionKind) -> None:
    today = date(2026, 11, 2)
    signal = compute_signal(flat_history(today, "100000", last), today, 30)
    assert signal.target is target


def test_equal_to_average_sells_calls() -> None:
    today = date(2026, 11, 2)
    signal = compute_signal(flat_history(today), today, 30)
    assert signal.price == signal.moving_average
    assert signal.target is OptionKind.CALL


def test_moving_average_uses_exactly_the_window() -> None:
    today = date(2026, 11, 2)
    rows = flat_history(today, "100")
    rows.append(DailyPrice(today - timedelta(days=30), D("999999")))
    assert compute_signal(rows, today, 30).moving_average == D("100")


def test_short_history_raises() -> None:
    today = date(2026, 11, 2)
    with pytest.raises(IncompleteHistory):
        compute_signal(flat_history(today)[:29], today, 30)


def test_gap_in_history_raises() -> None:
    today = date(2026, 11, 2)
    rows = flat_history(today)
    del rows[10]
    rows.append(DailyPrice(today - timedelta(days=30), D("100000")))
    with pytest.raises(IncompleteHistory):
        compute_signal(rows, today, 30)


def _chain(deltas: dict[int, str], kind: OptionKind = OptionKind.PUT) -> list:
    return [quote(contract(FRIDAYS[0], strike, kind), delta) for strike, delta in deltas.items()]


def test_selection_hits_closest_delta_in_band() -> None:
    quotes = _chain({90000: "-0.19", 92000: "-0.24", 94000: "-0.31", 96000: "-0.45"})
    chosen = select_contract(quotes, FRIDAYS[0], OptionKind.PUT, STRATEGY.selection)
    assert chosen is not None and not chosen.widened
    assert chosen.quote.contract.strike == D(92000)


def test_selection_falls_back_to_wide_band() -> None:
    quotes = _chain({90000: "-0.12", 96000: "-0.40"})
    chosen = select_contract(quotes, FRIDAYS[0], OptionKind.PUT, STRATEGY.selection)
    assert chosen is not None and chosen.widened
    assert chosen.quote.contract.strike == D(90000)


def test_selection_none_when_nothing_qualifies() -> None:
    quotes = _chain({90000: "-0.05", 96000: "-0.60"})
    assert select_contract(quotes, FRIDAYS[0], OptionKind.PUT, STRATEGY.selection) is None


def test_selection_filters_zero_bid_wide_spread_and_other_kind() -> None:
    c = contract(FRIDAYS[0], 92000, OptionKind.PUT)
    no_bid = quote(c, "-0.25", bid="0", ask="0.0010")
    wide = quote(contract(FRIDAYS[0], 93000, OptionKind.PUT), "-0.25", bid="0.0050", ask="0.0100")
    call = quote(contract(FRIDAYS[0], 110000, OptionKind.CALL), "0.25")
    assert (
        select_contract([no_bid, wide, call], FRIDAYS[0], OptionKind.PUT, STRATEGY.selection)
        is None
    )


def test_sizing_reads_multiplier_and_rounds_down() -> None:
    c = contract(FRIDAYS[0], 92000, OptionKind.PUT, multiplier="0.01")
    assert contracts_for_equity(D("1.2399"), D("1.0"), c) == D(123)
    big = contract(FRIDAYS[0], 92000, OptionKind.PUT, multiplier="0.1")
    assert contracts_for_equity(D("1.2399"), D("1.0"), big) == D(12)


def test_sizing_respects_lot_size() -> None:
    c = contract(FRIDAYS[0], 92000, OptionKind.PUT, lot="5", min_qty="5")
    assert contracts_for_equity(D("1.2399"), D("1.0"), c) == D(120)


def test_sizing_zero_when_equity_below_one_order() -> None:
    c = contract(FRIDAYS[0], 92000, OptionKind.PUT)
    assert contracts_for_equity(D("0.0099"), D("1.0"), c) == D(0)
    assert contracts_for_equity(D("0"), D("1.0"), c) == D(0)


def test_decide_opens_put_above_average() -> None:
    today = date(2026, 11, 2)
    quotes = _chain({92000: "-0.25"})
    decision = decide(today, flat_history(today, last="130000"), None, quotes, D("1"), STRATEGY)
    assert decision.action is Action.OPEN
    assert decision.contracts == D(100)
    assert decision.contract is not None and decision.contract.kind is OptionKind.PUT


def test_decide_holds_closes_and_waits() -> None:
    today = date(2026, 11, 2)
    put = contract(FRIDAYS[0], 92000, OptionKind.PUT)
    above = flat_history(today, last="130000")
    below = flat_history(today, last="70000")
    held = Position(put, D(-100))
    assert decide(today, above, held, [], D("1"), STRATEGY).action is Action.HOLD
    flip = decide(today, below, held, [], D("1"), STRATEGY)
    assert flip.action is Action.CLOSE and flip.contracts == D(100)
    expiring = Position(contract(utc(2026, 11, 2), 92000, OptionKind.PUT), D(-100))
    assert decide(today, below, expiring, [], D("1"), STRATEGY).action is Action.AWAIT_SETTLEMENT


def test_decide_skips_with_alert() -> None:
    today = date(2026, 11, 2)
    history = flat_history(today)
    assert decide(today, history[:10], None, [], D("1"), STRATEGY).alert
    no_expiry = decide(today, history, None, [], D("1"), STRATEGY)
    assert no_expiry.action is Action.SKIP and no_expiry.alert
    no_delta = decide(today, history, None, _chain({1: "0.9"}, OptionKind.CALL), D("1"), STRATEGY)
    assert no_delta.action is Action.SKIP and "delta" in no_delta.reason
    poor = decide(today, history, None, _chain({1: "0.25"}, OptionKind.CALL), D("0.001"), STRATEGY)
    assert poor.action is Action.SKIP and "equity" in poor.reason


def test_bs_delta_matches_known_values() -> None:
    assert bs_delta(100, 100, 1.0, 0.2, OptionKind.CALL) == pytest.approx(0.5398, abs=1e-4)
    assert bs_delta(100, 100, 1.0, 0.2, OptionKind.PUT) == pytest.approx(-0.4602, abs=1e-4)
    assert isinstance(Decimal(str(bs_delta(100, 90, 0.02, 0.5, OptionKind.PUT))), Decimal)
