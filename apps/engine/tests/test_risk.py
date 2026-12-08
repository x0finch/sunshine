from __future__ import annotations

from dataclasses import replace
from datetime import timedelta

import pytest

from arb.core.ports import TradingState, tighter
from arb.core.types import Intent, OptionKind, OrderIntent, Position
from arb.risk.gate import RiskGate
from arb.risk.monitor import RiskMonitor
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from tests.fakes import LIMITS, D, FakeWorld, RecordingEvents, contract, quote, utc

NOW = utc(2026, 11, 2)
PUT = contract(utc(2026, 11, 6), 92000, OptionKind.PUT)
OTHER = contract(utc(2026, 11, 6), 110000, OptionKind.CALL)


@pytest.fixture
def world() -> FakeWorld:
    w = FakeWorld(now=NOW)
    w.add(quote(PUT, "-0.25"), quote(OTHER, "0.25"))
    w.touch(NOW)
    return w


def gate(world: FakeWorld, store: MemoryStore | None = None, enabled: bool = True) -> RiskGate:
    return RiskGate(LIMITS, world, store or MemoryStore(), lambda: enabled)


def sell(contracts: str = "100", price: str = "0.0105", c=PUT, cycle: str = "c1") -> OrderIntent:
    return OrderIntent(cycle, Intent.SELL_OPEN, c, D(contracts), D(price))


def buy(contracts: str = "100", price: str = "0.0105") -> OrderIntent:
    return OrderIntent("c2", Intent.BUY_CLOSE, PUT, D(contracts), D(price))


def rule(result) -> str | None:
    return result.rule if result else None


def test_valid_open_and_close_pass(world: FakeWorld) -> None:
    assert gate(world).check(sell(), NOW) is None
    world.held = [Position(PUT, D(-100))]
    assert gate(world).check(buy(), NOW) is None


def test_kill_switch(world: FakeWorld) -> None:
    assert rule(gate(world, enabled=False).check(sell(), NOW)) == "kill_switch"


def test_instrument_whitelist(world: FakeWorld) -> None:
    eth = contract(utc(2026, 11, 6), 3000, OptionKind.PUT, family="ETH-USD")
    world.add(quote(eth, "-0.25", ts=NOW))
    assert rule(gate(world).check(sell(c=eth), NOW)) == "instrument"
    unknown = contract(utc(2026, 11, 6), 1, OptionKind.PUT)
    assert rule(gate(world).check(sell(c=unknown), NOW)) == "instrument"
    off_venue = replace(PUT, instrument_id="BTC-USD-261106-92000-P.DERIBIT")
    assert rule(gate(world).check(sell(c=off_venue), NOW)) == "instrument"


def test_action_whitelist_blocks_buy_to_open(world: FakeWorld) -> None:
    assert rule(gate(world).check(buy(), NOW)) == "action"
    world.held = [Position(PUT, D(-50))]
    assert rule(gate(world).check(buy("51"), NOW)) == "action"
    assert gate(world).check(buy("50"), NOW) is None
    assert rule(gate(world).check(sell("0"), NOW)) == "action"


def test_leverage_cap(world: FakeWorld) -> None:
    assert gate(world).check(sell("100"), NOW) is None
    assert rule(gate(world).check(sell("101"), NOW)) == "leverage"
    world.held = [Position(PUT, D(-60))]
    assert rule(gate(world).check(sell("41"), NOW)) == "leverage"
    assert gate(world).check(sell("40"), NOW) is None
    world.equity_value = None
    assert rule(gate(world).check(sell("1"), NOW)) == "leverage"


def test_single_position(world: FakeWorld) -> None:
    world.held = [Position(OTHER, D(-10))]
    assert rule(gate(world).check(sell("10"), NOW)) == "single_position"


def test_frequency_caps(world: FakeWorld) -> None:
    store = MemoryStore()
    store.record_order(NOW.date(), "c1", Intent.SELL_OPEN)
    g = gate(world, store)
    assert g.check(sell(cycle="c1"), NOW) is None  # a reprice within the same open
    assert rule(g.check(sell(cycle="c9"), NOW)) == "frequency"
    for _ in range(LIMITS.max_orders_per_day):
        store.record_order(NOW.date(), "c1", Intent.SELL_OPEN)
    assert rule(g.check(sell(cycle="c1"), NOW)) == "frequency"
    tomorrow = NOW + timedelta(days=1)
    world.touch(tomorrow)
    assert g.check(sell(cycle="c1"), tomorrow) is None


def test_stale_or_missing_data(world: FakeWorld) -> None:
    later = NOW + timedelta(seconds=61)
    assert rule(gate(world).check(sell(), later)) == "freshness"
    assert gate(world).check(sell(), NOW + timedelta(seconds=60)) is None
    world.index_time = None
    assert rule(gate(world).check(sell(), NOW)) == "freshness"
    world.index_time = NOW
    world.chain[PUT.instrument_id] = replace(world.chain[PUT.instrument_id], greeks_ts=None)
    assert rule(gate(world).check(sell(), NOW)) == "freshness"


def test_a_buy_back_does_not_wait_for_greeks(world: FakeWorld) -> None:
    world.held = [Position(PUT, D(-100))]
    world.chain[PUT.instrument_id] = replace(world.chain[PUT.instrument_id], greeks_ts=None)
    assert gate(world).check(buy(), NOW) is None
    assert rule(gate(world).check(buy(), NOW + timedelta(seconds=61))) == "freshness"


def test_price_sanity(world: FakeWorld) -> None:
    # mark is 0.0105: sells may not go below 0.0084, buys not above 0.01575
    assert gate(world).check(sell(price="0.0084"), NOW) is None
    assert rule(gate(world).check(sell(price="0.0083"), NOW)) == "price"
    world.held = [Position(PUT, D(-100))]
    assert gate(world).check(buy(price="0.0157"), NOW) is None
    assert rule(gate(world).check(buy(price="0.0158"), NOW)) == "price"
    world.chain[PUT.instrument_id] = replace(world.chain[PUT.instrument_id], mark=None)
    assert rule(gate(world).check(buy(), NOW)) == "price"


def test_trading_state(world: FakeWorld) -> None:
    store = MemoryStore()
    world.held = [Position(PUT, D(-50))]
    store.set_trading_state(TradingState.REDUCING, "margin")
    assert rule(gate(world, store).check(sell("10"), NOW)) == "trading_state"
    assert gate(world, store).check(buy("50"), NOW) is None
    store.set_trading_state(TradingState.HALTED, "loss")
    assert rule(gate(world, store).check(buy("50"), NOW)) == "trading_state"
    assert gate(world, store).check(replace(buy("50"), emergency=True), NOW) is None
    assert rule(gate(world, store).check(replace(buy("51"), emergency=True), NOW)) == "action"
    halted_sell = gate(world, store).check(replace(sell("10"), emergency=True), NOW)
    assert rule(halted_sell) == "trading_state"


def test_state_for_every_strategy_overrides_a_looser_own_state(world: FakeWorld) -> None:
    store = MemoryStore()
    store.every_state = (TradingState.HALTED, "stop all")
    assert rule(gate(world, store).check(sell("10"), NOW)) == "trading_state"
    store.set_trading_state(TradingState.REDUCING, "margin")
    assert store.get_trading_state() == (TradingState.HALTED, "all strategies: stop all")


def test_own_state_wins_when_tighter_or_equal() -> None:
    active = (TradingState.ACTIVE, "")
    reducing = (TradingState.REDUCING, "margin")
    halted = (TradingState.HALTED, "loss")
    assert tighter(halted, reducing) == halted
    assert tighter(reducing, (TradingState.REDUCING, "all")) == reducing
    assert tighter(active, active) == active
    assert tighter(active, reducing) == (TradingState.REDUCING, "all strategies: margin")


def router(world: FakeWorld, store: MemoryStore, events: RecordingEvents, dry_run: bool):
    return OrderRouter(gate(world, store), world, store, events, dry_run)


def test_router_sends_only_approved_orders(world: FakeWorld) -> None:
    store, events = MemoryStore(), RecordingEvents()
    r = router(world, store, events, dry_run=False)
    r.submit(sell("101"), NOW)
    assert world.submitted == [] and events.rejects[0][0] == "leverage"
    assert store.risk_events[0][1] == "leverage"
    r.submit(sell("100"), NOW)
    assert len(world.submitted) == 1 and store.count_orders(NOW.date()) == 1


def test_dry_run_sends_nothing(world: FakeWorld) -> None:
    store, events = MemoryStore(), RecordingEvents()
    r = router(world, store, events, dry_run=True)
    r.submit(sell("100"), NOW)
    r.submit(sell("101"), NOW)
    assert world.submitted == []
    assert events.orders == [("DRY-RUN", True)] and len(events.rejects) == 1


def monitor(
    world: FakeWorld, store: MemoryStore, events: RecordingEvents, calls: list | None = None
) -> RiskMonitor:
    sink = calls if calls is not None else []
    return RiskMonitor(LIMITS, world, store, world, events, lambda reason, now: sink.append(reason))


def test_margin_alert_then_reducing(world: FakeWorld) -> None:
    store, events = MemoryStore(), RecordingEvents()
    m = monitor(world, store, events)
    world.margin = D("4")
    m.sample(NOW)
    m.sample(NOW + timedelta(minutes=1))
    assert len(events.alerts) == 1 and store.get_trading_state()[0] is TradingState.ACTIVE
    world.margin = D("2.9")
    m.sample(NOW + timedelta(minutes=2))
    assert store.get_trading_state()[0] is TradingState.REDUCING
    assert world.state is TradingState.REDUCING


def test_margin_under_the_halt_line_triggers_an_emergency_close(world: FakeWorld) -> None:
    store, calls = MemoryStore(), []
    m = monitor(world, store, RecordingEvents(), calls)
    world.margin = D("2.9")
    m.sample(NOW)
    m.sample(NOW + timedelta(minutes=1))
    assert len(calls) == 2, "repeated while the condition holds so a failed close retries"


def test_position_loss_triggers_an_emergency_close(world: FakeWorld) -> None:
    store, calls = MemoryStore(), []
    m = monitor(world, store, RecordingEvents(), calls)
    # Equity 0.87 with a floating loss of 0.13: 13% of the 1.00 it was opened with.
    world.equity_value, world.floating = D("0.87"), D("-0.13")
    m.sample(NOW)
    assert calls == [] and store.get_trading_state()[0] is TradingState.ACTIVE
    world.equity_value, world.floating = D("0.84"), D("-0.16")
    m.sample(NOW + timedelta(minutes=1))
    assert len(calls) == 1 and store.get_trading_state()[0] is TradingState.REDUCING
    world.floating = D("0.2")
    m.sample(NOW + timedelta(minutes=2))
    assert len(calls) == 1


def test_daily_loss_halts_and_never_self_recovers(world: FakeWorld) -> None:
    store, events = MemoryStore(), RecordingEvents()
    m = monitor(world, store, events)
    m.sample(NOW)
    world.equity_value = D("0.93")
    m.sample(NOW + timedelta(hours=1))
    assert store.get_trading_state()[0] is TradingState.ACTIVE
    world.equity_value = D("0.91")
    m.sample(NOW + timedelta(hours=2))
    assert store.get_trading_state()[0] is TradingState.HALTED
    assert world.cancel_all_calls == 1 and world.state is TradingState.HALTED
    world.equity_value = D("1.5")
    m.sample(NOW + timedelta(hours=3))
    m.halt(TradingState.REDUCING, "weaker", NOW)
    assert store.get_trading_state()[0] is TradingState.HALTED


def test_reconciliation(world: FakeWorld) -> None:
    store, events = MemoryStore(), RecordingEvents()
    m = monitor(world, store, events)
    held = [Position(PUT, D(-100))]
    assert m.reconcile(held, list(held), NOW)
    assert not m.reconcile(held, [Position(PUT, D(-90))], NOW)
    assert store.get_trading_state()[0] is TradingState.HALTED
    assert events.states[0][1] is TradingState.HALTED


def test_restart_reapplies_persisted_state(world: FakeWorld) -> None:
    store = MemoryStore()
    store.set_trading_state(TradingState.HALTED, "earlier")
    assert monitor(world, store, RecordingEvents()).restore() is TradingState.HALTED
    assert world.state is TradingState.HALTED
