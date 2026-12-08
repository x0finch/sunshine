from __future__ import annotations

from datetime import date, timedelta

import pytest

from arb.core.decision import Action, decide
from arb.core.expiry import select_expiry
from arb.core.selection import select_contract
from arb.core.signal import IncompleteHistory, compute_signal
from arb.core.sizing import contracts_for_equity
from arb.core.types import DailyPrice, OptionKind, OptionQuote, Position
from tests.fakes import STRATEGY, D, contract, flat_history, quote, utc

TODAY = date(2026, 11, 2)
LISTED = [
    utc(2026, 11, 3),
    utc(2026, 11, 4),
    utc(2026, 11, 6),
    utc(2026, 11, 13),
    utc(2026, 11, 27),
]
EXPIRY = utc(2026, 11, 6)


@pytest.mark.parametrize(
    ("today", "expected"),
    [
        (date(2026, 11, 2), date(2026, 11, 6)),  # 4 days beats 11
        (date(2026, 11, 3), date(2026, 11, 13)),  # the 6th is only 3 days out: below the minimum
        (date(2026, 11, 5), date(2026, 11, 13)),  # 8 days
        (date(2026, 11, 6), date(2026, 11, 13)),  # 7 days, never the contract expiring today
        (date(2026, 11, 8), date(2026, 11, 13)),  # 5 days
    ],
)
def test_expiry_closest_to_target_within_range(today: date, expected: date) -> None:
    chosen = select_expiry(today, LISTED, 4, 14, 7)
    assert chosen is not None and chosen.date() == expected


def test_expiry_none_when_nothing_in_range() -> None:
    assert select_expiry(TODAY, [utc(2026, 11, 3), utc(2026, 11, 27)], 4, 14, 7) is None


def test_expiry_tie_prefers_the_nearer_one() -> None:
    chosen = select_expiry(TODAY, [utc(2026, 11, 7), utc(2026, 11, 11)], 4, 14, 7)
    assert chosen is not None and chosen.date() == date(2026, 11, 7)


@pytest.mark.parametrize(
    ("last", "target"),
    [("130000", OptionKind.PUT), ("100000", OptionKind.CALL), ("70000", OptionKind.CALL)],
)
def test_direction_above_equal_below(last: str, target: OptionKind) -> None:
    assert compute_signal(flat_history(TODAY, "100000", last), TODAY, 30).target is target


def test_moving_average_uses_exactly_the_window() -> None:
    rows = flat_history(TODAY, "100")
    rows.append(DailyPrice(TODAY - timedelta(days=30), D("999999")))
    assert compute_signal(rows, TODAY, 30).moving_average == D("100")


def test_short_history_raises() -> None:
    with pytest.raises(IncompleteHistory):
        compute_signal(flat_history(TODAY)[:29], TODAY, 30)


def test_gap_in_history_raises() -> None:
    rows = flat_history(TODAY)
    del rows[10]
    rows.append(DailyPrice(TODAY - timedelta(days=30), D("100000")))
    with pytest.raises(IncompleteHistory):
        compute_signal(rows, TODAY, 30)


def chain(kind: OptionKind, *strikes: int) -> list[OptionQuote]:
    return [quote(contract(EXPIRY, strike, kind), "-0.3") for strike in strikes]


def pick(quotes: list[OptionQuote], kind: OptionKind, target: str, spot: str) -> int | None:
    chosen = select_contract(quotes, EXPIRY, kind, D(target), D(spot), D("0.25"))
    return int(chosen.contract.strike) if chosen else None


def test_selection_takes_the_strike_nearest_the_average() -> None:
    puts = chain(OptionKind.PUT, 98000, 100000, 101000, 102000, 104000)
    assert pick(puts, OptionKind.PUT, "101300", "110000") == 101000
    assert pick(puts, OptionKind.PUT, "101600", "110000") == 102000


def test_selection_never_picks_an_in_the_money_strike() -> None:
    # Spot sits just above the average: the nearest strike is above spot, so skip it.
    puts = chain(OptionKind.PUT, 100000, 101000, 102000)
    assert pick(puts, OptionKind.PUT, "101900", "101950") == 101000
    calls = chain(OptionKind.CALL, 100000, 101000, 102000)
    assert pick(calls, OptionKind.CALL, "100100", "100050") == 101000
    assert pick(calls, OptionKind.CALL, "100100", "103000") is None


def test_selection_filters_unquoted_wide_and_other_kind() -> None:
    no_bid = quote(contract(EXPIRY, 101000, OptionKind.PUT), "-0.3", bid="0", ask="0.001")
    wide = quote(contract(EXPIRY, 100000, OptionKind.PUT), "-0.3", bid="0.005", ask="0.010")
    call = quote(contract(EXPIRY, 101000, OptionKind.CALL), "0.3")
    other_expiry = quote(contract(utc(2026, 11, 13), 101000, OptionKind.PUT), "-0.3")
    quotes = [no_bid, wide, call, other_expiry]
    assert pick(quotes, OptionKind.PUT, "101000", "110000") is None


def test_sizing_reads_multiplier_and_rounds_down() -> None:
    c = contract(EXPIRY, 92000, OptionKind.PUT, multiplier="0.01")
    assert contracts_for_equity(D("1.2399"), D("1.0"), c) == D(123)
    big = contract(EXPIRY, 92000, OptionKind.PUT, multiplier="0.1")
    assert contracts_for_equity(D("1.2399"), D("1.0"), big) == D(12)
    assert contracts_for_equity(D("1.2399"), D("2.0"), c) == D(247)


def test_sizing_respects_lot_size_and_minimum() -> None:
    c = contract(EXPIRY, 92000, OptionKind.PUT, lot="5", min_qty="5")
    assert contracts_for_equity(D("1.2399"), D("1.0"), c) == D(120)
    assert contracts_for_equity(D("0.0099"), D("1.0"), contract(EXPIRY, 1, OptionKind.PUT)) == 0
    assert contracts_for_equity(D("0"), D("1.0"), c) == D(0)


def test_decide_sells_the_put_at_the_average_when_above() -> None:
    # 29 days at 100000 and today at 130000: the average is 101000.
    quotes = chain(OptionKind.PUT, 99000, 101000, 103000) + chain(OptionKind.CALL, 101000)
    decision = decide(TODAY, flat_history(TODAY, last="130000"), None, quotes, D("1"), STRATEGY)
    assert decision.action is Action.OPEN and decision.contracts == D(100)
    assert decision.contract is not None
    assert decision.contract.kind is OptionKind.PUT and decision.contract.strike == D(101000)


def test_decide_sells_the_call_at_the_average_when_below() -> None:
    quotes = chain(OptionKind.CALL, 97000, 99000, 101000) + chain(OptionKind.PUT, 99000)
    decision = decide(TODAY, flat_history(TODAY, last="70000"), None, quotes, D("1"), STRATEGY)
    assert decision.contract is not None
    assert decision.contract.kind is OptionKind.CALL and decision.contract.strike == D(99000)


def test_decide_holds_until_the_held_strike_is_crossed() -> None:
    put = Position(contract(EXPIRY, 95000, OptionKind.PUT), D(-100))
    # Spot fell under the average (signal now says calls) but not under the strike.
    below_average = flat_history(TODAY, last="96000")
    assert decide(TODAY, below_average, put, [], D("1"), STRATEGY).action is Action.HOLD
    crossed = decide(TODAY, flat_history(TODAY, last="94999"), put, [], D("1"), STRATEGY)
    assert crossed.action is Action.CLOSE and crossed.contracts == D(100)
    at_strike = decide(TODAY, flat_history(TODAY, last="95000"), put, [], D("1"), STRATEGY)
    assert at_strike.action is Action.CLOSE

    call = Position(contract(EXPIRY, 105000, OptionKind.CALL), D(-100))
    assert (
        decide(TODAY, flat_history(TODAY, last="104000"), call, [], D("1"), STRATEGY).action
        is Action.HOLD
    )
    assert (
        decide(TODAY, flat_history(TODAY, last="105001"), call, [], D("1"), STRATEGY).action
        is Action.CLOSE
    )


def test_decide_waits_for_settlement_on_expiry_day() -> None:
    expiring = Position(contract(utc(2026, 11, 2), 95000, OptionKind.PUT), D(-100))
    history = flat_history(TODAY, last="70000")
    assert decide(TODAY, history, expiring, [], D("1"), STRATEGY).action is Action.AWAIT_SETTLEMENT


def test_decide_skips_with_alert() -> None:
    history = flat_history(TODAY, last="130000")
    assert decide(TODAY, history[:10], None, [], D("1"), STRATEGY).alert
    no_expiry = decide(TODAY, history, None, [], D("1"), STRATEGY)
    assert no_expiry.action is Action.SKIP and "expiry" in no_expiry.reason
    no_strike = decide(TODAY, history, None, chain(OptionKind.CALL, 101000), D("1"), STRATEGY)
    assert no_strike.action is Action.SKIP and "strike" in no_strike.reason and no_strike.alert
    poor = decide(TODAY, history, None, chain(OptionKind.PUT, 101000), D("0.001"), STRATEGY)
    assert poor.action is Action.SKIP and "equity" in poor.reason
