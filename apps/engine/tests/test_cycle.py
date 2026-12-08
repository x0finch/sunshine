from __future__ import annotations

from datetime import time, timedelta

import pytest

from arb.core.cycle import DailyCycle, Phase
from arb.core.types import OptionKind
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from tests.fakes import (
    CHASER,
    LIMITS,
    STRATEGY,
    D,
    FakeWorld,
    RecordingEvents,
    contract,
    flat_history,
    quote,
    utc,
)

DAY = utc(2026, 11, 2)  # a Monday, so the target expiry is Friday the 6th
EXPIRY = utc(2026, 11, 6)
PUT = contract(EXPIRY, 92000, OptionKind.PUT)
CALL = contract(EXPIRY, 110000, OptionKind.CALL)


class Rig:
    def __init__(
        self, last: str = "130000", dry_run: bool = False, store: MemoryStore | None = None
    ) -> None:
        self.world = FakeWorld(now=DAY)
        self.world.history_rows = flat_history(DAY.date(), last=last)
        self.world.add(quote(PUT, "-0.25"), quote(CALL, "0.25"))
        self.store = store or MemoryStore()
        self.events = RecordingEvents()
        gate = RiskGate(LIMITS, self.world, self.store, lambda: True)
        router = OrderRouter(gate, self.world, self.store, self.events, dry_run)
        self.cycle = DailyCycle(
            STRATEGY, CHASER, self.world, router, self.store, self.events,
            check_time=time(8, 0), catchup=timedelta(hours=6),
        )  # fmt: skip

    def clock(self, when) -> None:
        self.world.touch(when)
        self.cycle.on_clock(when)

    def fill_last(self, when, contracts: str | None = None) -> None:
        order_id, intent = self.world.submitted[-1]
        qty = D(contracts) if contracts else intent.contracts
        signed = -qty if intent.side.value == "SELL" else qty
        self.world.fill(intent.contract, signed)
        self.cycle.on_order_filled(order_id, qty, when)


def test_nothing_happens_before_the_check_time() -> None:
    rig = Rig()
    rig.clock(utc(2026, 11, 2, 7, 59, 59))
    assert rig.cycle.phase is Phase.IDLE and rig.store.decisions == {}


def test_open_fills_and_the_day_is_recorded_once() -> None:
    rig = Rig()
    rig.clock(DAY)
    assert rig.cycle.phase is Phase.OPENING
    _, intent = rig.world.submitted[0]
    assert intent.contract == PUT and intent.contracts == D(100)
    rig.fill_last(DAY)
    record = rig.store.decisions[DAY.date()]
    assert record.done and record.action == "OPEN" and record.filled == D(100)
    assert record.index_price == D("130000") and record.target == "PUT"
    assert len(rig.events.decisions) == 1

    rig.clock(DAY + timedelta(minutes=1))
    rig.clock(DAY + timedelta(hours=3))
    assert len(rig.world.submitted) == 1 and len(rig.events.decisions) == 1


def test_hold_when_position_matches() -> None:
    rig = Rig()
    rig.world.fill(PUT, D(-100))
    rig.clock(DAY)
    assert rig.world.submitted == []
    assert rig.store.decisions[DAY.date()].action == "HOLD"


def test_breach_closes_first_and_reopens_only_once_flat() -> None:
    rig = Rig(last="70000")  # spot is under the held put strike of 92000
    rig.world.fill(PUT, D(-100))
    rig.clock(DAY)
    assert rig.cycle.phase is Phase.CLOSING
    _, close = rig.world.submitted[0]
    assert close.intent.value == "BUY_CLOSE" and close.contract == PUT

    rig.fill_last(DAY, "60")
    rig.clock(DAY + timedelta(seconds=5))
    assert len(rig.world.submitted) == 1, "no new side while the close is partial"

    order_id, _ = rig.world.submitted[0]
    rig.clock(DAY + timedelta(seconds=20))
    assert rig.world.canceled == [order_id]
    rig.cycle.on_order_canceled(order_id, rig.world.now)
    _, rest = rig.world.submitted[1]
    assert rest.intent.value == "BUY_CLOSE" and rest.contracts == D(40)

    # The chaser reports done, but the venue still shows the position for a moment.
    rig.cycle.on_order_filled(rig.world.submitted[1][0], D(40), rig.world.now)
    assert rig.cycle.phase is Phase.AWAIT_FLAT
    rig.clock(DAY + timedelta(seconds=25))
    assert len(rig.world.submitted) == 2

    rig.world.fill(PUT, D(40))
    rig.clock(DAY + timedelta(seconds=30))
    _, opened = rig.world.submitted[2]
    assert opened.intent.value == "SELL_OPEN" and opened.contract == CALL
    rig.fill_last(rig.world.now)
    assert rig.store.decisions[DAY.date()].action == "OPEN"


def test_expiry_day_waits_for_settlement() -> None:
    rig = Rig()
    expiring = contract(DAY, 92000, OptionKind.PUT)
    rig.world.fill(expiring, D(-100))
    rig.clock(DAY)
    assert rig.cycle.phase is Phase.AWAIT_SETTLEMENT
    rig.clock(DAY + timedelta(minutes=2))
    assert rig.world.submitted == [] and not rig.store.decisions[DAY.date()].done

    rig.world.held = []
    rig.clock(DAY + timedelta(minutes=3))
    assert rig.cycle.phase is Phase.OPENING
    assert rig.world.submitted[0][1].contract == PUT


def test_restart_within_window_catches_up() -> None:
    rig = Rig()
    rig.world.touch(utc(2026, 11, 2, 13, 59))
    rig.cycle.on_start(rig.world.now)
    assert rig.cycle.phase is Phase.OPENING


def test_restart_after_window_skips_and_alerts() -> None:
    rig = Rig()
    rig.world.touch(utc(2026, 11, 2, 14, 0, 1))
    rig.cycle.on_start(rig.world.now)
    record = rig.store.decisions[DAY.date()]
    assert record.done and record.action == "SKIP" and rig.world.submitted == []
    assert any("catch-up" in a for a in rig.events.alerts)


def test_restart_after_a_finished_day_does_not_trade_again() -> None:
    first = Rig()
    first.clock(DAY)
    first.fill_last(DAY)

    second = Rig()
    second.store.decisions = dict(first.store.decisions)
    second.world.held = list(first.world.held)
    second.world.touch(DAY + timedelta(hours=1))
    second.cycle.on_start(second.world.now)
    assert second.world.submitted == [] and second.cycle.phase is Phase.IDLE


def test_restart_mid_open_cannot_open_a_second_time() -> None:
    first = Rig()
    first.clock(DAY)
    first.fill_last(DAY, "30")

    second = Rig(store=first.store)
    second.world.held = list(first.world.held)
    second.world.touch(DAY + timedelta(minutes=10))
    second.cycle.on_start(second.world.now)
    assert second.world.submitted == []
    assert first.store.decisions[DAY.date()].action == "HOLD"


def test_open_timeout_keeps_partial_and_stops_for_the_day() -> None:
    rig = Rig()
    rig.clock(DAY)
    rig.fill_last(DAY, "30")
    order_id = rig.world.submitted[-1][0]
    rig.clock(DAY + timedelta(seconds=300))
    assert order_id in rig.world.canceled
    rig.cycle.on_order_canceled(order_id, rig.world.now)
    record = rig.store.decisions[DAY.date()]
    assert record.done and record.filled == D(30) and "timed out" in record.reason
    rig.clock(DAY + timedelta(seconds=400))
    assert rig.cycle.phase is Phase.IDLE


def test_incomplete_history_skips_with_alert() -> None:
    rig = Rig()
    del rig.world.history_rows[5]
    rig.clock(DAY)
    assert rig.store.decisions[DAY.date()].action == "SKIP"
    assert rig.events.alerts and rig.world.submitted == []


def test_waits_for_market_data_then_alerts_then_gives_up() -> None:
    rig = Rig()
    rig.world.equity_value = None
    rig.clock(DAY)
    assert rig.cycle.phase is Phase.PENDING and rig.events.alerts == []
    rig.clock(DAY + timedelta(minutes=6))
    assert len(rig.events.alerts) == 1
    rig.clock(DAY + timedelta(hours=6, seconds=1))
    assert rig.store.decisions[DAY.date()].action == "SKIP"


def test_risk_rejection_ends_the_open_without_sending() -> None:
    rig = Rig()
    rig.world.touch(DAY)
    rig.world.index_time = DAY - timedelta(minutes=5)
    rig.cycle.on_clock(DAY)
    assert rig.world.submitted == []
    assert rig.events.rejects[0][0] == "freshness"
    assert rig.store.decisions[DAY.date()].done


@pytest.mark.parametrize("last", ["130000", "70000"])
def test_dry_run_decides_but_sends_nothing(last: str) -> None:
    rig = Rig(last=last, dry_run=True)
    if last == "70000":
        rig.world.fill(PUT, D(-100))
    rig.clock(DAY)
    record = rig.store.decisions[DAY.date()]
    assert record.done and record.reason.startswith("dry run")
    assert rig.world.submitted == [] and rig.events.orders == [("DRY-RUN", True)]


def test_emergency_close_buys_back_and_does_not_reopen() -> None:
    rig = Rig()
    rig.world.fill(PUT, D(-100))
    rig.clock(DAY)  # the day is decided: hold
    assert rig.world.submitted == []

    later = DAY + timedelta(hours=5)
    rig.world.touch(later)
    rig.cycle.emergency_close(later, "position loss")
    assert rig.cycle.phase is Phase.CLOSING
    _, intent = rig.world.submitted[0]
    assert intent.intent.value == "BUY_CLOSE" and intent.contracts == D(100)
    assert intent.emergency
    rig.cycle.emergency_close(later, "position loss")
    assert len(rig.world.submitted) == 1, "a second trigger does not stack orders"

    rig.fill_last(later)
    assert rig.cycle.phase is Phase.IDLE
    rig.clock(later + timedelta(minutes=1))
    assert len(rig.world.submitted) == 1, "no new position the same day"
    assert any("emergency close done" in a for a in rig.events.alerts)


def test_emergency_close_without_a_position_does_nothing() -> None:
    rig = Rig()
    rig.cycle.emergency_close(DAY, "margin")
    assert rig.cycle.phase is Phase.IDLE and rig.world.submitted == []


def test_emergency_close_cancels_a_working_open_first() -> None:
    rig = Rig()
    rig.clock(DAY)
    rig.fill_last(DAY, "30")
    rig.cycle.emergency_close(DAY + timedelta(seconds=5), "margin")
    assert rig.world.cancel_all_calls == 1
    _, intent = rig.world.submitted[-1]
    assert intent.intent.value == "BUY_CLOSE" and intent.contracts == D(30)
