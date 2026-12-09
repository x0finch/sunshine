from __future__ import annotations

from datetime import timedelta

from arb.core.chaser import Alert, Cancel, Chaser, Finished, Submit
from arb.core.types import Intent, OptionKind
from tests.fakes import CHASER, D, contract, utc

T0 = utc(2026, 11, 2)
C = contract(utc(2026, 11, 6), 92000, OptionKind.PUT)
BID, ASK, MARK = D("0.0100"), D("0.0120"), D("0.0110")


def at(seconds: int):
    return T0 + timedelta(seconds=seconds)


def make(intent: Intent, contracts: str = "10") -> Chaser:
    return Chaser("c1", intent, C, D(contracts), CHASER, T0)


def only(actions: list, kind: type):
    hits = [a for a in actions if isinstance(a, kind)]
    assert len(hits) == 1, actions
    return hits[0]


def walk(chaser: Chaser, seconds: int, n: int) -> Submit:
    """Tick at `seconds`, confirm the cancel of order n-1 and return the resubmit."""
    cancel = only(chaser.on_tick(at(seconds), BID, ASK, MARK), Cancel)
    assert cancel.order_id == f"o{n - 1}"
    assert chaser.on_tick(at(seconds), BID, ASK, MARK) == []
    assert chaser.on_canceled(cancel.order_id) == []
    submit = only(chaser.on_tick(at(seconds), BID, ASK, MARK), Submit)
    chaser.on_submitted(f"o{n}")
    return submit


def test_open_starts_at_mid_and_steps_to_bid() -> None:
    chaser = make(Intent.SELL_OPEN)
    first = only(chaser.on_tick(at(0), BID, ASK, MARK), Submit)
    assert first.intent.limit_price == D("0.0110") and first.intent.contracts == D(10)
    chaser.on_submitted("o1")
    assert chaser.on_tick(at(19), BID, ASK, MARK) == []
    prices = [walk(chaser, 20 * k, k + 1).intent.limit_price for k in range(1, 3)]
    assert prices == [D("0.0105"), D("0.0100")]


def test_open_stays_at_bid_and_never_goes_below() -> None:
    chaser = make(Intent.SELL_OPEN)
    chaser.on_tick(at(0), BID, ASK, MARK)
    chaser.on_submitted("o1")
    for k in range(1, 3):
        walk(chaser, 20 * k, k + 1)
    assert chaser.on_tick(at(100), BID, ASK, MARK) == []
    moved = only(chaser.on_tick(at(120), D("0.0090"), ASK, MARK), Cancel)
    chaser.on_canceled(moved.order_id)
    resubmit = only(chaser.on_tick(at(120), D("0.0090"), ASK, MARK), Submit)
    assert resubmit.intent.limit_price == D("0.0090")


def test_no_second_order_while_one_is_unresolved() -> None:
    chaser = make(Intent.SELL_OPEN)
    only(chaser.on_tick(at(0), BID, ASK, MARK), Submit)
    assert chaser.on_tick(at(40), BID, ASK, MARK) == []  # submit not acknowledged yet
    chaser.on_submitted("o1")
    only(chaser.on_tick(at(40), BID, ASK, MARK), Cancel)
    assert chaser.on_tick(at(60), BID, ASK, MARK) == []  # cancel not confirmed yet


def test_open_timeout_cancels_keeps_partial_and_alerts() -> None:
    chaser = make(Intent.SELL_OPEN)
    chaser.on_tick(at(0), BID, ASK, MARK)
    chaser.on_submitted("o1")
    assert chaser.on_fill("o1", D(4)) == []
    actions = chaser.on_tick(at(300), BID, ASK, MARK)
    only(actions, Alert)
    assert only(actions, Cancel).order_id == "o1"
    finished = only(chaser.on_canceled("o1"), Finished)
    assert finished == Finished(filled=D(4), completed=False, reason="open timed out")
    assert chaser.on_tick(at(320), BID, ASK, MARK) == []


def test_partial_fill_resubmits_only_the_remainder() -> None:
    chaser = make(Intent.SELL_OPEN)
    chaser.on_tick(at(0), BID, ASK, MARK)
    chaser.on_submitted("o1")
    chaser.on_fill("o1", D(3))
    assert walk(chaser, 20, 2).intent.contracts == D(7)
    finished = only(chaser.on_fill("o2", D(7)), Finished)
    assert finished.completed and finished.filled == D(10)


def test_open_rejection_ends_the_cycle() -> None:
    chaser = make(Intent.SELL_OPEN)
    chaser.on_tick(at(0), BID, ASK, MARK)
    finished = only(chaser.on_rejected(at(0), "price"), Finished)
    assert not finished.completed and chaser.finished


def test_close_steps_to_ask_follows_it_and_never_gives_up() -> None:
    chaser = make(Intent.BUY_CLOSE)
    first = only(chaser.on_tick(at(0), BID, ASK, MARK), Submit)
    assert first.intent.limit_price == D("0.0110")
    chaser.on_submitted("o1")
    prices = [walk(chaser, 20 * k, k + 1).intent.limit_price for k in range(1, 3)]
    assert prices == [D("0.0115"), D("0.0120")]

    late = chaser.on_tick(at(300), BID, D("0.0130"), MARK)
    only(late, Alert)
    cancel = only(late, Cancel)
    chaser.on_canceled(cancel.order_id)
    follow = only(chaser.on_tick(at(300), BID, D("0.0130"), MARK), Submit)
    assert follow.intent.limit_price == D("0.0130")
    assert not chaser.finished


def test_close_is_capped_relative_to_mark() -> None:
    chaser = make(Intent.BUY_CLOSE)
    chaser.on_tick(at(0), BID, ASK, MARK)
    chaser.on_submitted("o1")
    actions = chaser.on_tick(at(80), BID, D("0.0300"), MARK)
    only(actions, Alert)
    cancel = only(actions, Cancel)
    chaser.on_canceled(cancel.order_id)
    capped = only(chaser.on_tick(at(80), BID, D("0.0300"), MARK), Submit)
    assert capped.intent.limit_price == D("0.0165")


def test_close_rejection_retries_on_the_next_step() -> None:
    chaser = make(Intent.BUY_CLOSE)
    chaser.on_tick(at(0), BID, ASK, MARK)
    only(chaser.on_rejected(at(0), "freshness"), Alert)
    assert chaser.on_tick(at(10), BID, ASK, MARK) == []
    only(chaser.on_tick(at(20), BID, ASK, MARK), Submit)


def test_missing_quote_sends_nothing() -> None:
    chaser = make(Intent.SELL_OPEN)
    assert chaser.on_tick(at(0), None, ASK, MARK) == []
    assert chaser.on_tick(at(0), D(0), ASK, MARK) == []


def test_an_order_waiting_for_approval_neither_steps_nor_spends_the_opens_patience() -> None:
    # A host whose orders wait for a human says when each reaches the venue.
    chaser = Chaser("c1", Intent.SELL_OPEN, C, D(10), CHASER, T0, placement_reported=True)
    first = only(chaser.on_tick(at(0), BID, ASK, MARK), Submit)
    chaser.on_submitted("o1")
    # Approved after twenty minutes, longer than every step and the open's timeout.
    assert chaser.on_tick(at(1200), BID, ASK, MARK) == []
    chaser.on_placed("o1", at(1200))
    assert chaser.on_tick(at(1219), BID, ASK, MARK) == []
    # The first step comes twenty seconds after it reached the venue; the new price waits too.
    moved = only(chaser.on_tick(at(1220), BID, ASK, MARK), Cancel)
    chaser.on_canceled(moved.order_id, at(1220))
    second = only(chaser.on_tick(at(1220), BID, ASK, MARK), Submit)
    assert second.intent.limit_price < first.intent.limit_price
    chaser.on_submitted("o2")
    assert chaser.on_tick(at(1800), BID, ASK, MARK) == []
    chaser.on_placed("o2", at(1800))
    third = only(chaser.on_tick(at(1820), BID, ASK, MARK), Cancel)
    assert third.order_id == "o2"
    # Its patience counts venue time only: the timeout comes 300 s of it after the start.
    chaser.on_canceled("o2", at(1820))
    chaser.on_tick(at(1820), BID, ASK, MARK)
    chaser.on_submitted("o3")
    chaser.on_placed("o3", at(1820))
    assert not [a for a in chaser.on_tick(at(1980), BID, ASK, MARK) if isinstance(a, Alert)]
    assert [a for a in chaser.on_tick(at(2081), BID, ASK, MARK) if isinstance(a, Alert)]
