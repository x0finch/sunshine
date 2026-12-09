"""Hosted code reaches the world only through its warden and its egress proxy.

The code is a NautilusTrader strategy run by the real runner in a process of its own
(`tests.hosted_node`); the warden's side is its socket server with a real `OrderRouter` and
`RiskGate` over a fake venue. Confinement itself (uids, namespaces, limits) needs root and
runs in the image: `arb.hosted.selftest`.
"""

from __future__ import annotations

import dataclasses
import socket
import tempfile
import threading
from collections.abc import Callable, Iterator
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.core.types import Intent, OptionKind, Position
from arb.hosted.desk import OrderDesk
from arb.hosted.egress import Egress, check_request
from arb.hosted.fake_okx import FakeOkx
from arb.hosted.journal import Event
from arb.hosted.relay import Relay
from arb.hosted.remote import take_queued
from arb.hosted.warden import VenueIds, serve
from arb.hosted.wire import Lines
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient, ItemState
from arb.risk.gate import RiskGate
from arb.risk.limits import RiskLimits
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from tests.fakes import (
    LIMITS,
    RECEIPT_KEY,
    Crash,
    FakeWorld,
    MemoryItemTables,
    MemoryJournal,
    NoItems,
    RecordingEvents,
    contract,
    quote,
    utc,
)
from tests.hosted_node import SCRIPTED, HostedNode, temporary_directory

NOW = utc(2026, 11, 2)
PUT = contract(utc(2026, 11, 13), 90000, OptionKind.PUT)
SYMBOL = PUT.instrument_id.removesuffix(".OKX")
MANIFEST = {
    "id": "Agent-001",
    "keys": [
        {"slot": "main-trade", "venue": "okx", "permission": "trade"},
        {"slot": "main-read", "venue": "okx", "permission": "read"},
    ],
}


def _account(world: FakeWorld, desk: OrderDesk) -> Callable[[], dict[str, Any]]:
    """What the warden reads of the account, over the fake venue."""

    def read() -> dict[str, Any]:
        return {
            "currency": "BTC",
            "equity": None if world.equity_value is None else str(world.equity_value),
            "positions": [
                {"instrument": p.contract.instrument_id, "contracts": str(p.contracts)}
                for p in world.held
            ],
            "opens": desk.opens(),
        }

    return read


@dataclasses.dataclass
class Hosted:
    """A hosted strategy's warden over a fake venue, and where its code finds it."""

    world: FakeWorld
    events: RecordingEvents
    desk: OrderDesk
    directory: Path
    okx: FakeOkx
    nodes: list[HostedNode] = dataclasses.field(default_factory=list)

    def ask(self, message: dict[str, Any]) -> dict[str, Any]:
        """One message on `orders.sock`, as the code's process sends it."""
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(10)
            s.connect(str(self.directory / "sock" / "orders.sock"))
            lines = Lines(s)
            lines.write(message)
            answer: dict[str, Any] = lines.read()
            return answer

    def submit(
        self,
        request_id: str,
        action: dict[str, object],
        slot: str | None = None,
        strategy: str = "Agent-001",
    ) -> dict[str, Any]:
        request = {**_request(request_id, action), "strategy": strategy}
        if slot is not None:
            request["slot"] = slot
        return self.ask({"op": "order", "request": request})

    def run(self, *steps: dict[str, str]) -> HostedNode:
        """Start the strategy's node; it takes `steps` one after another."""
        settings = {"instrument": PUT.instrument_id, "steps": list(steps)}
        node = HostedNode(
            self.directory, {"strategy.py": SCRIPTED}, "strategy:Scripted", settings, self.okx
        )
        self.nodes.append(node)
        return node

    def receipts(self, order_id: str, *statuses: str, fill: str = "0", detail: str = "") -> None:
        """What the warden's loop records when the signer's receipts say this of an order."""
        price = "0.0155" if fill != "0" else None
        state = ItemState(statuses[-1], fill, price, detail or None, list(statuses))
        self.desk.follow({order_id: state})


def _hosted(dry_run: bool = False) -> Iterator[Hosted]:
    world = FakeWorld(now=NOW)
    world.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    world.touch(NOW)
    events = RecordingEvents()
    store = MemoryStore()
    limits = dataclasses.replace(LIMITS, max_open_cycles_per_day=3)
    router = OrderRouter(
        RiskGate(limits, world, store, lambda: True), world, store, events, dry_run
    )
    desk = OrderDesk(
        MANIFEST,
        router,
        _venue_contract(world),
        "OKX",
        lambda: NOW,
        MemoryJournal(),
        "hosted",
        NoItems(),
    )
    okx = FakeOkx([SYMBOL])
    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        server = serve(desk, str(directory / "sock" / "orders.sock"), _account(world, desk))
        h = Hosted(world, events, desk, directory, okx)
        yield h
        for node in h.nodes:
            node.close()
        server.close()
    okx.close()


@pytest.fixture
def hosted() -> Iterator[Hosted]:
    yield from _hosted()


@pytest.fixture
def hosted_dry_run() -> Iterator[Hosted]:
    yield from _hosted(dry_run=True)


def sell(size: str = "1", price: str = "0.0155") -> dict[str, object]:
    order = {"instrument": SYMBOL, "side": "sell", "size": size, "price": price}
    return {"kind": "open", "order": order}


SELL = {"do": "sell", "name": "a", "size": "1", "price": "0.0155"}

# The strategy in its node ----------------------------------------------------------------------


def test_a_hosted_strategy_runs_in_a_node_with_the_venue_behind_its_proxy(hosted: Hosted) -> None:
    node = hosted.run()
    started = node.expect("started")
    # The option and the family's perpetual, with the terms the venue lists for them.
    assert started["instruments"] == 2
    assert (started["multiplier"], started["tick"]) == ("0.01", "0.0001")
    # The account is the one its warden reads.
    assert started["equity"] == ["1.00000000 BTC"]
    assert node.expect("quote") == {"event": "quote", "bid": "0.0150", "ask": "0.0160"}
    assert ("bbo-tbt", SYMBOL) in hosted.okx.subscribed


def test_an_order_the_strategy_submits_passes_the_gate_and_router_of_its_warden(
    hosted: Hosted,
) -> None:
    node = hosted.run(SELL, {"wait": "OrderFilled"}, {"do": "report", "name": "a"})
    submitted = node.expect("OrderSubmitted", order="a")
    _wait(lambda: len(hosted.world.submitted) == 1)
    [(_, intent)] = hosted.world.submitted
    assert intent.intent is Intent.SELL_OPEN
    assert intent.contract.instrument_id == PUT.instrument_id
    assert (intent.contracts, intent.limit_price) == (Decimal(1), Decimal("0.0155"))
    # The request is the order's own id: sent again, it is answered as before, not placed.
    again = hosted.submit(submitted["id"], sell())
    assert again == {"request_id": submitted["id"], "status": "submitted", "order_id": "O-1"}
    assert len(hosted.world.submitted) == 1
    # What the signer's receipts say comes back as the framework's order events.
    hosted.receipts("O-1", "accepted", "sent", "working")
    assert node.expect("OrderAccepted", order="a")["venue_order_id"] == "O-1"
    hosted.receipts("O-1", "accepted", "sent", "working", "filled", fill="1")
    node.expect("OrderFilled", order="a")
    report = node.expect("report")
    assert (report["status"], report["filled"]) == ("FILLED", "1")
    assert Decimal(report["position"]) == Decimal(-1)


def test_the_strategy_is_told_what_the_gate_and_the_warden_refuse(hosted: Hosted) -> None:
    node = hosted.run(
        {**SELL, "price": "0.005"},
        {"wait": "OrderRejected"},
        {"do": "market", "name": "m"},
        {"wait": "OrderRejected"},
        {"do": "buy", "name": "b", "size": "1", "price": "0.016"},
    )
    assert node.expect("OrderRejected", order="a")["reason"].startswith("risk gate: price")
    assert "only limit orders" in node.expect("OrderRejected", order="m")["reason"]
    # A buy closes what was sold; with nothing sold there is nothing to close.
    assert "none was placed" in node.expect("OrderRejected", order="b")["reason"]
    assert hosted.world.submitted == []
    assert [rule for rule, _ in hosted.events.rejects] == ["price"]


def test_a_buy_closes_what_a_sell_opened_and_a_cancel_withdraws_an_order(hosted: Hosted) -> None:
    node = hosted.run(
        SELL,
        {"wait": "OrderFilled"},
        {"do": "buy", "name": "b", "size": "1", "price": "0.016"},
        {"wait": "OrderSubmitted"},
        {"do": "sell", "name": "c", "size": "1", "price": "0.0156"},
        {"wait": "OrderAccepted"},
        {"do": "cancel", "name": "c"},
    )
    node.expect("OrderSubmitted", order="a")
    _wait(lambda: len(hosted.world.submitted) == 1)
    hosted.world.fill(PUT, Decimal(-1))
    hosted.receipts("O-1", "working", "filled", fill="1")
    node.expect("OrderSubmitted", order="b")
    _wait(lambda: len(hosted.world.submitted) == 2)
    close = hosted.world.submitted[-1][1]
    assert close.intent is Intent.BUY_CLOSE and close.limit_price == Decimal("0.016")
    node.expect("OrderSubmitted", order="c")
    _wait(lambda: len(hosted.world.submitted) == 3)
    hosted.receipts("O-3", "working")
    node.expect("OrderAccepted", order="c")
    node.expect("OrderPendingCancel", order="c")
    # The warden took the cancel; the order ends when its receipt says so.
    _wait(lambda: hosted.world.canceled == ["O-3"])
    hosted.receipts("O-3", "working", "canceled")
    node.expect("OrderCanceled", order="c")


def test_a_new_price_passes_the_gate_and_the_order_lives_on_under_it(hosted: Hosted) -> None:
    node = hosted.run(
        SELL,
        {"wait": "OrderAccepted"},
        {"do": "resize", "name": "a", "size": "2"},
        {"wait": "OrderModifyRejected"},
        {"do": "reprice", "name": "a", "price": "0.005"},
        {"wait": "OrderModifyRejected"},
        {"do": "reprice", "name": "a", "price": "0.0158"},
        {"wait": "OrderFilled"},
        {"do": "report", "name": "a"},
    )
    node.expect("OrderSubmitted", order="a")
    _wait(lambda: len(hosted.world.submitted) == 1)
    hosted.receipts("O-1", "working")
    assert "only the price" in node.expect("OrderModifyRejected", order="a")["reason"]
    low = node.expect("OrderModifyRejected", order="a")
    assert low["reason"].startswith("risk gate: price")
    updated = node.expect("OrderUpdated", order="a")
    [(replaced, new_id, intent)] = hosted.world.repriced
    assert (replaced, updated["venue_order_id"]) == ("O-1", new_id)
    assert intent.intent is Intent.SELL_OPEN and intent.limit_price == Decimal("0.0158")
    # The order it replaced is canceled at the venue; the strategy's order is not.
    hosted.receipts("O-1", "working", "canceled")
    hosted.receipts(new_id, "working", "filled", fill="1")
    node.expect("OrderFilled", order="a")
    report = node.expect("report")
    assert (report["status"], report["price"]) == ("FILLED", "0.0158")


def test_an_order_whose_answer_was_lost_is_asked_about_again_and_placed_once(
    hosted: Hosted,
) -> None:
    path = str(hosted.directory / "sock" / "orders.sock")
    # A warden that takes one order and dies before answering; then the real one is back.
    Path(path).unlink()
    flaky = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    flaky.bind(path)
    flaky.listen(4)

    def serve_until_an_order() -> None:
        while True:
            conn, _ = flaky.accept()
            lines = Lines(conn)
            with conn:
                while (message := lines.read()) is not None:
                    if message["op"] == "order":
                        hosted.desk.handle(message["request"])
                        flaky.close()
                        serve(hosted.desk, path, _account(hosted.world, hosted.desk))
                        return
                    lines.write(_account(hosted.world, hosted.desk)())

    threading.Thread(target=serve_until_an_order, daemon=True).start()
    node = hosted.run(SELL)
    submitted = node.expect("OrderSubmitted", order="a")
    _wait(lambda: len(hosted.world.submitted) == 1)
    hosted.receipts("O-1", "working")
    # Accepted only because the client asked again under the same id and was told "O-1".
    assert node.expect("OrderAccepted", order="a")["venue_order_id"] == "O-1"
    events = hosted.ask({"op": "status", "request_id": submitted["id"]})["events"]
    assert [e["status"] for e in events] == ["placing", "submitted", "working"]
    assert len(hosted.world.submitted) == 1


def test_in_a_dry_run_the_strategy_is_told_its_order_was_not_sent(
    hosted_dry_run: Hosted,
) -> None:
    node = hosted_dry_run.run(SELL)
    assert node.expect("OrderRejected", order="a")["reason"].startswith("dry run")
    assert hosted_dry_run.world.submitted == []


BROKEN = """
from nautilus_trader.config import StrategyConfig
from nautilus_trader.trading import Strategy


class BrokenConfig(StrategyConfig):
    def __init__(self, **_kwargs):
        super().__init__()


class Broken(Strategy):
    def on_start(self):
        raise RuntimeError("no")
"""


def test_a_strategy_that_fails_to_start_ends_its_process(hosted: Hosted) -> None:
    node = HostedNode(hosted.directory, {"strategy.py": BROKEN}, "strategy:Broken", {}, hosted.okx)
    hosted.nodes.append(node)
    assert node.ended() != 0


def test_the_example_in_the_setup_guide_sells_at_the_ask_through_its_warden(
    hosted: Hosted,
) -> None:
    guide = (Path(__file__).resolve().parents[3] / "docs" / "v2-setup.md").read_text()
    section = guide.split("### Writing a hosted strategy", 1)[1]
    example = section.split("```python\n", 1)[1].split("```", 1)[0]
    settings = {"instrument": PUT.instrument_id, "contracts": "1"}
    node = HostedNode(
        hosted.directory, {"strategy.py": example}, "strategy:Seller", settings, hosted.okx
    )
    hosted.nodes.append(node)
    _wait(lambda: len(hosted.world.submitted) == 1)
    order = hosted.world.submitted[0][1]
    assert order.intent is Intent.SELL_OPEN
    assert (order.contracts, order.limit_price) == (Decimal(1), Decimal("0.016"))


def _wait(done: Callable[[], bool], secs: float = 20.0) -> None:
    pause = threading.Event()
    for _ in range(int(secs / 0.05)):
        if done():
            return
        pause.wait(0.05)
    raise AssertionError("did not happen in time")


# The warden's socket ----------------------------------------------------------------------------


def test_the_warden_answers_the_same_request_as_before_and_never_places_it_twice(
    hosted: Hosted,
) -> None:
    outcome = hosted.submit("open-0001", sell())
    assert outcome == {"request_id": "open-0001", "status": "submitted", "order_id": "O-1"}
    [(_, intent)] = hosted.world.submitted
    assert intent.intent is Intent.SELL_OPEN
    assert intent.contract.instrument_id == PUT.instrument_id
    assert (intent.contracts, intent.limit_price) == (Decimal(1), Decimal("0.0155"))
    assert hosted.submit("open-0001", sell()) == outcome
    assert len(hosted.world.submitted) == 1


def test_the_gate_refuses_what_the_risk_file_does_not_allow(hosted: Hosted) -> None:
    cheap = hosted.submit("open-0002", sell(price="0.005"))
    assert cheap["status"] == "refused" and cheap["detail"].startswith("risk gate: price")
    buy = hosted.submit("open-0003", {**sell(), "order": {**sell()["order"], "side": "buy"}})  # type: ignore[dict-item]
    assert buy["status"] == "refused"
    assert hosted.world.submitted == []
    assert [rule for rule, _ in hosted.events.rejects] == ["price"]


def test_a_close_buys_back_what_its_open_sold_and_a_cancel_names_it(hosted: Hosted) -> None:
    hosted.submit("open-0004", sell())
    hosted.world.fill(PUT, Decimal(-1))
    close = {
        "kind": "close",
        "parent": "open-0004",
        "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
    }
    assert hosted.submit("close-0001", close)["status"] == "submitted"
    assert hosted.world.submitted[-1][1].intent is Intent.BUY_CLOSE
    cancel = hosted.submit("cancel-001", {"kind": "cancel", "parent": "open-0004"})
    assert cancel == {"request_id": "cancel-001", "status": "canceled", "order_id": "O-1"}
    assert hosted.world.canceled == ["O-1"]


@pytest.mark.parametrize(
    ("request_id", "action", "slot", "fragment"),
    [
        ("open-0005", {"kind": "open"}, None, "not an order request"),
        ("open-0006", sell(), "other-slot", "slot main-trade only"),
        ("close-0002", {"kind": "cancel", "parent": "never-sent"}, None, "no open request"),
        (
            "open-0007",
            {**sell(), "order": {**sell()["order"], "instrument": "BTC-USD-X"}},
            None,
            "not a listed option",
        ),  # type: ignore[dict-item]
        (
            "repr-0001",
            {"kind": "reprice", "parent": "open-0001", "price": "0.016"},
            None,
            "no open request",
        ),
    ],
)
def test_the_warden_refuses_requests_it_cannot_turn_into_an_order(
    hosted: Hosted, request_id: str, action: dict[str, object], slot: str | None, fragment: str
) -> None:
    outcome = hosted.submit(request_id, action, slot)
    assert outcome["status"] == "refused" and fragment in outcome["detail"]
    assert hosted.world.submitted == []


def test_a_request_for_another_strategy_is_refused(hosted: Hosted) -> None:
    outcome = hosted.submit("open-0008", sell(), strategy="Agent-002")
    assert outcome["status"] == "refused" and "Agent-001" in outcome["detail"]


def test_the_code_can_ask_what_became_of_a_request_and_what_its_warden_reads(
    hosted: Hosted,
) -> None:
    hosted.submit("open-0009", sell())
    hosted.receipts("O-1", "accepted", "working")
    events = hosted.ask({"op": "status", "request_id": "open-0009"})["events"]
    assert [e["status"] for e in events] == ["placing", "submitted", "accepted", "working"]
    assert hosted.ask({"op": "status", "request_id": "never-sent"})["events"] == []
    hosted.world.held.append(Position(PUT, Decimal(-1)))
    assert hosted.ask({"op": "account"}) == {
        "currency": "BTC",
        "equity": "1",
        "positions": [{"instrument": PUT.instrument_id, "contracts": "-1"}],
        "opens": [{"request_id": "open-0009", "instrument": SYMBOL, "size": "1"}],
    }
    # Asking changes nothing, and anything else on the socket is refused.
    assert hosted.ask({"op": "resume"})["status"] == "refused"
    assert len(hosted.world.submitted) == 1


# The desk across restarts -------------------------------------------------------------------
# A restarted warden or remote host is a new desk over the same journal (the main database)
# and the same venue.


def _venue_contract(world: FakeWorld):  # type: ignore[no-untyped-def]
    def lookup(symbol: str):  # type: ignore[no-untyped-def]
        found = world.contract(f"{symbol}.OKX")
        return None if found is None else dataclasses.replace(found, instrument_id=symbol)

    return lookup


def _desk(
    world: FakeWorld, journal: MemoryJournal, source: str = "hosted", limits: RiskLimits = LIMITS
) -> OrderDesk:
    store = MemoryStore()
    gate = RiskGate(limits, world, store, lambda: True)
    router = OrderRouter(gate, world, store, RecordingEvents(), False)
    return OrderDesk(
        MANIFEST, router, _venue_contract(world), "OKX", lambda: NOW, journal, source, NoItems()
    )


def _request(request_id: str, action: dict[str, object]) -> dict[str, object]:
    return {
        "version": 1,
        "type": "order_request",
        "strategy": "Agent-001",
        "request_id": request_id,
        "action": action,
    }


def _close(parent: str, price: str = "0.016") -> dict[str, object]:
    order = {"instrument": SYMBOL, "side": "buy", "size": "1", "price": price}
    return {"kind": "close", "parent": parent, "order": order}


@pytest.fixture
def world() -> FakeWorld:
    w = FakeWorld(now=NOW)
    w.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    w.touch(NOW)
    return w


def test_after_a_restart_a_retried_request_is_answered_as_before_and_a_close_goes_through(
    world: FakeWorld,
) -> None:
    journal = MemoryJournal()
    first = _desk(world, journal).handle(_request("open-0001", sell()))
    assert first.status == "submitted"
    world.fill(PUT, Decimal(-1))
    restarted = _desk(world, journal)
    assert restarted.handle(_request("open-0001", sell())) == first
    assert len(world.submitted) == 1
    close = restarted.handle(_request("close-0001", _close("open-0001")))
    assert close.status == "submitted"
    assert world.submitted[-1][1].intent is Intent.BUY_CLOSE
    cancel = _desk(world, journal).handle(
        _request("cancel-001", {"kind": "cancel", "parent": "open-0001"})
    )
    assert cancel.status == "canceled" and world.canceled == [first.order_id]


def test_without_its_journal_the_desk_places_nothing(world: FakeWorld) -> None:
    journal = MemoryJournal()
    journal.broken = True
    outcome = _desk(world, journal).handle(_request("open-0002", sell()))
    assert outcome.status == "refused" and "journal unavailable" in outcome.detail
    assert world.submitted == []


def test_a_request_taken_up_but_not_recorded_before_a_restart_is_not_placed_again(
    world: FakeWorld,
) -> None:
    journal = MemoryJournal()
    request = _request("open-0003", sell())
    # The desk took it up, then the process died before recording what happened.
    journal.add("Agent-001", request, "hosted")
    journal.append("Agent-001", "open-0003", Event("placing"))
    outcome = _desk(world, journal).handle(request)
    assert outcome.status == "refused" and "not placed again" in outcome.detail
    assert world.submitted == []
    assert _desk(world, journal).handle(request) == outcome


def test_a_request_id_used_again_for_another_request_is_refused(world: FakeWorld) -> None:
    journal = MemoryJournal()
    _desk(world, journal).handle(_request("open-0004", sell()))
    other = _desk(world, journal).handle(_request("open-0004", sell(size="2")))
    assert other.status == "refused" and "another request" in other.detail
    assert len(world.submitted) == 1


def test_a_reprice_passes_the_gate_and_later_requests_act_on_the_new_order(
    world: FakeWorld,
) -> None:
    journal = MemoryJournal()
    desk = _desk(world, journal)
    opened = desk.handle(_request("open-0005", sell()))
    low = desk.handle(
        _request("repr-0001", {"kind": "reprice", "parent": "open-0005", "price": "0.005"})
    )
    assert low.status == "refused" and low.detail.startswith("risk gate: price")
    moved = _desk(world, journal).handle(
        _request("repr-0002", {"kind": "reprice", "parent": "open-0005", "price": "0.0158"})
    )
    assert moved.status == "submitted"
    [(parent, new_id, intent)] = world.repriced
    assert parent == opened.order_id and new_id == moved.order_id
    assert intent.intent is Intent.SELL_OPEN and intent.limit_price == Decimal("0.0158")
    cancel = _desk(world, journal).handle(
        _request("cancel-002", {"kind": "cancel", "parent": "open-0005"})
    )
    assert cancel.order_id == moved.order_id and world.canceled == [moved.order_id]


def test_what_the_signer_does_with_each_order_is_recorded_for_the_agent(
    world: FakeWorld,
) -> None:
    journal = MemoryJournal()
    desk = _desk(world, journal, limits=dataclasses.replace(LIMITS, max_open_cycles_per_day=2))
    held = desk.handle(_request("open-0006", sell()))
    undone = desk.handle(_request("open-0007", sell()))
    assert held.order_id and undone.order_id
    desk.follow({held.order_id: ItemState("accepted", statuses=["accepted"])})
    states = {
        held.order_id: ItemState("filled", "1", "0.0155", statuses=["accepted", "sent", "filled"]),
        undone.order_id: ItemState(
            "voided", detail="undone in Telegram", statuses=["accepted", "voided"]
        ),
    }
    desk.follow(states)
    desk.follow(states)
    statuses = {
        rid: [(e.status, e.detail) for e in journal.events[("Agent-001", rid)]]
        for rid in ("open-0006", "open-0007")
    }
    assert statuses == {
        "open-0006": [
            ("placing", ""),
            ("submitted", ""),
            ("accepted", ""),
            ("sent", ""),
            ("filled", "1 at 0.0155"),
        ],
        "open-0007": [
            ("placing", ""),
            ("submitted", ""),
            ("accepted", "undone in Telegram"),
            ("voided", "undone in Telegram"),
        ],
    }
    assert journal.unsettled("Agent-001") == []


# A request interrupted while being placed -----------------------------------------------------

ITEM_KEY = Ed25519PrivateKey.generate()


def _process(
    world: FakeWorld, journal: MemoryJournal, tables: MemoryItemTables, source: str = "hosted"
) -> tuple[OrderDesk, SignerBroker]:
    """What a warden or a remote host builds at start: orders leave as signed items."""
    client = ItemClient(
        tables,
        "Agent-001",
        ITEM_KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "agent",
        now=lambda: NOW,
        slot="main-trade",
    )
    broker = SignerBroker(client)
    store = MemoryStore()
    gate = RiskGate(LIMITS, world, store, lambda: True)
    router = OrderRouter(gate, VenueIds(broker, "OKX"), store, RecordingEvents(), False)
    desk = OrderDesk(
        MANIFEST, router, _venue_contract(world), "OKX", lambda: NOW, journal, source, broker
    )
    return desk, broker


def _decisions(journal: MemoryJournal, request_id: str) -> list[str]:
    events = journal.events.get(("Agent-001", request_id), [])
    return [e.status for e in events if e.status != "placing"]


def test_a_request_interrupted_after_its_item_was_written_is_reported_submitted_and_followed(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    request = _request("open-0010", sell())
    tables.crash = "after_write"
    with pytest.raises(Crash):
        _process(world, journal, tables)[0].handle(request)
    tables.crash = None
    [(item, _, _)] = tables.items
    desk, broker = _process(world, journal, tables)
    outcome = desk.handle(request)
    assert (outcome.status, outcome.order_id) == ("submitted", item["id"])
    assert desk.handle(request) == outcome
    assert len(tables.items) == 1
    tables.sign("accepted", item["id"])
    tables.sign("filled", item["id"], fill={"size": "1", "avg_price": "0.0155"})
    desk.follow(broker.refresh())
    assert _decisions(journal, "open-0010") == ["submitted", "accepted", "filled"]
    assert journal.events[("Agent-001", "open-0010")][-1].detail == "1 at 0.0155"


def test_a_request_interrupted_before_its_item_was_written_is_refused_and_never_placed(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    request = _request("open-0011", sell())
    tables.crash = "before_write"
    with pytest.raises(Crash):
        _process(world, journal, tables)[0].handle(request)
    tables.crash = None
    desk, _ = _process(world, journal, tables)
    outcome = desk.handle(request)
    assert outcome.status == "refused" and "not placed again" in outcome.detail
    assert outcome.order_id is None
    assert _process(world, journal, tables)[0].handle(request) == outcome
    assert tables.items == []


def test_while_the_item_store_cannot_be_read_an_interrupted_request_has_no_outcome_yet(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    request = _request("open-0012", sell())
    tables.crash = "after_write"
    with pytest.raises(Crash):
        _process(world, journal, tables)[0].handle(request)
    tables.crash = None
    desk, _ = _process(world, journal, tables)
    tables.down = True
    unknown = desk.handle(request)
    assert unknown.status == "placing" and "not yet known" in unknown.detail
    assert unknown.order_id is None
    assert _decisions(journal, "open-0012") == []
    tables.down = False
    outcome = desk.handle(request)
    assert (outcome.status, outcome.order_id) == ("submitted", tables.items[0][0]["id"])
    assert len(tables.items) == 1


def test_an_item_written_while_the_reply_was_lost_is_found_and_not_written_twice(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    request = _request("open-0013", sell())
    desk, _ = _process(world, journal, tables)
    tables.lose_reply = True
    unknown = desk.handle(request)
    assert unknown.status == "placing" and "not yet known" in unknown.detail
    outcome = desk.handle(request)
    assert (outcome.status, outcome.order_id) == ("submitted", tables.items[0][0]["id"])
    assert len(tables.items) == 1


def test_a_remote_request_interrupted_is_settled_by_its_host_without_being_queued_again(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    placed, lost = _request("open-0014", sell()), _request("open-0015", sell())
    journal.add("Agent-001", placed, "remote", "agent-a")
    tables.crash = "after_write"
    with pytest.raises(Crash):
        take_queued(_process(world, journal, tables, "remote")[0], "Agent-001")
    journal.add("Agent-001", lost, "remote", "agent-a")
    tables.crash = "before_write"
    with pytest.raises(Crash):
        take_queued(_process(world, journal, tables, "remote")[0], "Agent-001")
    tables.crash = None
    desk, _ = _process(world, journal, tables, "remote")
    # The queue holds only requests never taken up: neither is handed to the desk again.
    assert take_queued(desk, "Agent-001") == 0
    desk.recover()
    assert _decisions(journal, "open-0014") == ["submitted"]
    assert _decisions(journal, "open-0015") == ["refused"]
    [(item, _, _)] = tables.items
    assert journal.events[("Agent-001", "open-0014")][-1].order_id == item["id"]
    # Its receipts are followed from here on like any order's.
    assert [r.request_id for r in journal.unsettled("Agent-001")] == ["open-0014"]


def test_a_cancel_interrupted_after_its_item_was_written_is_reported_canceled(
    world: FakeWorld,
) -> None:
    journal, tables = MemoryJournal(), MemoryItemTables()
    desk, _ = _process(world, journal, tables)
    opened = desk.handle(_request("open-0016", sell()))
    cancel = _request("cancel-016", {"kind": "cancel", "parent": "open-0016"})
    tables.crash = "after_write"
    with pytest.raises(Crash):
        desk.handle(cancel)
    tables.crash = None
    outcome = _process(world, journal, tables)[0].handle(cancel)
    assert (outcome.status, outcome.order_id) == ("canceled", opened.order_id)
    assert [i["body"]["action"]["kind"] for i, _, _ in tables.items] == ["open", "cancel"]


# The egress proxy ---------------------------------------------------------------------------

ALLOWED = ["www.okx.com"]


@pytest.mark.parametrize(
    ("head", "expected"),
    [
        ("CONNECT www.okx.com:443 HTTP/1.1", ("www.okx.com", 443)),
        ("CONNECT www.okx.com:80 HTTP/1.1", "port 80 is refused; only 443"),
        ("CONNECT evil.example:443 HTTP/1.1", "evil.example is not in the manifest's hosts"),
        ("CONNECT 1.1.1.1:443 HTTP/1.1", "address literals are refused"),
        ("CONNECT [::1]:443 HTTP/1.1", "address literals are refused"),
        ("CONNECT WWW.OKX.COM:443 HTTP/1.1", "not a host name"),
        ("GET http://www.okx.com/ HTTP/1.1", "only CONNECT is served"),
        ("CONNECT www.okx.com HTTP/1.1", "a port is required"),
    ],
)
def test_the_proxy_opens_a_tunnel_only_to_a_manifest_host_on_443(
    head: str, expected: object
) -> None:
    assert check_request(head, ALLOWED) == expected


def _through(egress: Egress, request: bytes) -> bytes:
    with tempfile.TemporaryDirectory() as d:
        path = str(Path(d) / "egress.sock")
        server = egress.serve(path)
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.settimeout(5)
        client.connect(path)
        client.sendall(request)
        answer = b""
        while True:
            chunk = client.recv(4096)
            if not chunk:
                break
            answer += chunk
            if answer.endswith(b"pong"):
                break
        client.close()
        server.close()
        return answer


def test_the_proxy_relays_bytes_to_a_public_address_of_an_allowed_host() -> None:
    upstream, far = socket.socketpair()

    def echo() -> None:
        data = far.recv(1024)
        far.sendall(b"pong" if data == b"ping" else b"??")

    threading.Thread(target=echo, daemon=True).start()
    asked: list[tuple[str, int]] = []

    def connect(address: str, port: int) -> socket.socket:
        asked.append((address, port))
        return upstream

    egress = Egress(ALLOWED, resolve=lambda host: ["10.0.0.5", "8.8.8.8"], connect=connect)
    answer = _through(egress, b"CONNECT www.okx.com:443 HTTP/1.1\r\n\r\nping")
    assert answer == b"HTTP/1.1 200 Connection established\r\n\r\npong"
    # The private address is never tried.
    assert asked == [("8.8.8.8", 443)]


@pytest.mark.parametrize(
    "addresses", [["127.0.0.1"], ["10.1.2.3", "fdaa::3"], ["169.254.169.254"], []]
)
def test_the_proxy_refuses_a_host_that_resolves_to_no_public_address(
    addresses: list[str],
) -> None:
    def connect(address: str, port: int) -> socket.socket:
        raise AssertionError("must not connect")

    egress = Egress(ALLOWED, resolve=lambda host: addresses, connect=connect)
    answer = _through(egress, b"CONNECT www.okx.com:443 HTTP/1.1\r\n\r\n")
    assert answer.startswith(b"HTTP/1.1 403 Forbidden")


def test_the_codes_loopback_port_is_its_egress_proxy_and_decides_nothing() -> None:
    """Inside the confinement the proxy is reached through a loopback port (`Relay`)."""
    egress = Egress(ALLOWED, resolve=lambda host: ["8.8.8.8"], connect=lambda a, p: socket.socket())
    with tempfile.TemporaryDirectory() as d:
        server = egress.serve(str(Path(d) / "egress.sock"))
        relay = Relay(str(Path(d) / "egress.sock"))
        port = relay.start()

        def ask(request: bytes) -> bytes:
            with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
                s.sendall(request)
                return s.recv(200)

        evil = ask(b"CONNECT evil.example:443 HTTP/1.1\r\n\r\n")
        assert evil.startswith(b"HTTP/1.1 403") and b"not in the manifest's hosts" in evil
        plain = ask(b"GET http://www.okx.com/ HTTP/1.1\r\n\r\n")
        assert plain.startswith(b"HTTP/1.1 403") and b"only CONNECT is served" in plain
        relay.close()
        server.close()
