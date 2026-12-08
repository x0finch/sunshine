from __future__ import annotations

from datetime import UTC, datetime, timedelta
from decimal import Decimal

from arb.core.quote_board import QuoteBoard, Snapshot
from arb.core.types import OptionContract, OptionKind

NOW = datetime(2026, 11, 28, 9, 0, tzinfo=UTC)
D = Decimal
PUT = OptionContract(
    "BTC-USD-261211-60000-P.OKX",
    "BTC-USD",
    OptionKind.PUT,
    D(60000),
    NOW + timedelta(days=13),
    D("0.01"),
    D(1),
    D(1),
    D("0.0001"),
)
ID = PUT.instrument_id


def board() -> QuoteBoard:
    return QuoteBoard(snapshot_max_age=timedelta(seconds=15))


def ago(seconds: float) -> datetime:
    return NOW - timedelta(seconds=seconds)


def test_nothing_known_gives_no_quote() -> None:
    assert board().quote(PUT, NOW) is None


def test_streams_merge_into_one_quote() -> None:
    b = board()
    b.on_book(ID, D("0.0100"), D("0.0110"), ago(40))
    b.on_mark(ID, D("0.0105"), ago(1))
    b.on_delta(ID, D("-0.30"), ago(2))
    quote = b.quote(PUT, NOW)
    assert quote is not None
    assert (quote.bid, quote.ask, quote.mark, quote.delta) == (
        D("0.0100"),
        D("0.0110"),
        D("0.0105"),
        D("-0.30"),
    )
    assert quote.ts == ago(1), "a quiet book is as fresh as its mark"
    assert quote.greeks_ts == ago(2)


def test_a_mark_alone_is_a_quote_without_a_book() -> None:
    b = board()
    b.on_mark(ID, D("0.0105"), ago(1))
    quote = b.quote(PUT, NOW)
    assert quote is not None and quote.bid is None and quote.ask is None
    assert quote.greeks_ts is None


def test_an_empty_side_is_no_price() -> None:
    b = board()
    b.on_book(ID, D(0), D("0.0110"), ago(1))
    quote = b.quote(PUT, NOW)
    assert quote is not None and quote.bid is None and quote.ask == D("0.0110")


def test_a_fresh_snapshot_wins_over_the_streams() -> None:
    b = board()
    b.on_book(ID, D("0.0100"), D("0.0110"), ago(1))
    b.on_mark(ID, D("0.0105"), ago(1))
    b.on_delta(ID, D("-0.30"), ago(2))
    b.set_snapshots({ID: Snapshot(None, D("0.0150"), D("0.0140"), ago(5))})
    quote = b.quote(PUT, NOW)
    assert quote is not None
    assert quote.bid is None, "the stream still shows a bid that the venue no longer has"
    assert (quote.ask, quote.mark, quote.ts) == (D("0.0150"), D("0.0140"), ago(5))
    assert quote.delta == D("-0.30")


def test_an_old_snapshot_falls_back_to_the_streams() -> None:
    b = board()
    b.on_book(ID, D("0.0100"), D("0.0110"), ago(1))
    b.set_snapshots({ID: Snapshot(None, D("0.0150"), D("0.0140"), ago(16))})
    quote = b.quote(PUT, NOW)
    assert quote is not None and quote.bid == D("0.0100")


def test_snapshots_are_replaced_as_a_set() -> None:
    b = board()
    b.set_snapshots({ID: Snapshot(D("0.01"), D("0.02"), D("0.015"), ago(1))})
    b.set_snapshots({})
    assert b.quote(PUT, NOW) is None


def test_drop_forgets_stream_data() -> None:
    b = board()
    b.on_book(ID, D("0.0100"), D("0.0110"), ago(1))
    b.on_mark(ID, D("0.0105"), ago(1))
    b.on_delta(ID, D("-0.30"), ago(1))
    assert b.has_marks([ID]) and b.newest_mark_ts() == ago(1) and b.mark_ts(ID) == ago(1)
    b.drop([ID])
    assert b.quote(PUT, NOW) is None
    assert not b.has_marks([ID]) and b.newest_mark_ts() is None and b.mark_ts(ID) is None
    assert b.has_marks([]), "nothing to wait for"
