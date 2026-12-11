"""Hosted code reaches the world only through its warden and its egress proxy.

The code is a NautilusTrader strategy run by the real runner in a process of its own
(`tests.hosted_node`); the warden's side is its socket server with a real `OrderRouter`,
`RiskGate` and item key over a fake venue and a fake item store. Confinement itself (uids,
namespaces, limits) needs root and runs in the image: `arb.hosted.selftest`.
"""

from __future__ import annotations

import dataclasses
import json
import socket
import ssl
import tempfile
import threading
from collections.abc import Callable, Iterator
from datetime import datetime, time, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.core.ports import Store, TradingState
from arb.core.types import OptionKind, Position
from arb.hosted import remote, warden
from arb.hosted.beside import Beside
from arb.hosted.desk import OrderDesk
from arb.hosted.egress import Egress, check_request
from arb.hosted.facilities import (
    Facilities,
    MemoryUnavailable,
    notify,
    recall,
    remember,
)
from arb.hosted.fake_okx import FakeOkx
from arb.hosted.guard import Guard, Unclosed, unclosed_opens
from arb.hosted.relay import Relay
from arb.hosted.startcheck import StartCheck
from arb.hosted.warden import Trusted, VenueIds, follow, serve
from arb.hosted.wire import Lines
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient
from arb.items.codec import client_order_id, seal
from arb.items.contracts import validator
from arb.obs.metrics import Metrics
from arb.risk.gate import RiskGate
from arb.risk.limits import RiskLimits
from arb.risk.router import OrderRouter
from arb.runtime.okx_rest import WorkingOrder
from arb.store.memory import MemoryStore
from arb.store.mirrored import MirroredStore
from arb.store.warden_tables import CloseAsked, MemoryWardenTables
from tests.fakes import (
    LIMITS,
    RECEIPT_KEY,
    Crash,
    FakeWorld,
    MemoryItemTables,
    RecordingEvents,
    contract,
    quote,
    utc,
)
from tests.hosted_node import SCRIPTED, HostedNode, temporary_directory

NOW = utc(2026, 11, 2)
# After NOW, so the first round of a warden built in a test does not reconcile.
RECONCILE_AT = time(23, 0)
PUT = contract(utc(2026, 11, 13), 90000, OptionKind.PUT)
SYMBOL = PUT.instrument_id.removesuffix(".OKX")
MANIFEST = {
    "id": "Agent-001",
    "keys": [
        {"slot": "main-trade", "venue": "okx", "permission": "trade"},
        {"slot": "main-read", "venue": "okx", "permission": "read"},
    ],
}
ITEM_KEY = Ed25519PrivateKey.generate()
OPEN_THRICE = dataclasses.replace(LIMITS, max_open_cycles_per_day=3)


@dataclasses.dataclass
class Process:
    """What a warden or a remote host builds at start: orders leave as signed items."""

    desk: OrderDesk
    broker: SignerBroker
    store: MemoryStore
    events: RecordingEvents
    guard: Guard


def _process(
    world: FakeWorld,
    tables: MemoryItemTables,
    limits: RiskLimits = OPEN_THRICE,
    dry_run: bool = False,
    risk_state: Store | None = None,
) -> Process:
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
    store, events = MemoryStore(), RecordingEvents()
    state = risk_state or store
    gate = RiskGate(limits, world, state, lambda: True)
    router = OrderRouter(gate, VenueIds(broker, "OKX"), state, events, dry_run)
    guard = Guard(
        limits,
        world,
        router,
        broker,
        state,
        events,
        lambda symbol: world.contract(f"{symbol}.OKX"),
        timedelta(seconds=60),
        RECONCILE_AT,
    )
    guard.start()
    desk = OrderDesk(
        MANIFEST, router, _venue_contract(world), "OKX", lambda: NOW, broker, guard.blocked
    )
    return Process(desk, broker, store, events, guard)


def _venue_contract(world: FakeWorld):  # type: ignore[no-untyped-def]
    def lookup(symbol: str):  # type: ignore[no-untyped-def]
        found = world.contract(f"{symbol}.OKX")
        return None if found is None else dataclasses.replace(found, instrument_id=symbol)

    return lookup


def _account(world: FakeWorld, desk: OrderDesk) -> Callable[[], dict[str, Any]]:
    """What the warden reads of the account, over the fake venue."""

    def read() -> dict[str, Any]:
        return {
            "currency": "BTC",
            "equity": None if world.equity_value is None else str(world.equity_value),
            "positions": [
                # The fake venue opened every position at the same price.
                {
                    "instrument": p.contract.instrument_id,
                    "contracts": str(p.contracts),
                    "avg_price": "0.015",
                }
                for p in world.held
            ],
            "opens": desk.opens(),
        }

    return read


def _actions(tables: MemoryItemTables) -> list[dict[str, Any]]:
    """Every item written so far, as the signing machine would read its action."""
    return [item["body"]["action"] for item, _, _ in tables.items]


def _ids(tables: MemoryItemTables) -> list[str]:
    return [item["id"] for item, _, _ in tables.items]


@dataclasses.dataclass
class Hosted:
    """A hosted strategy's warden over a fake venue, and where its code finds it."""

    world: FakeWorld
    tables: MemoryItemTables
    process: Process
    directory: Path
    okx: FakeOkx
    nodes: list[HostedNode] = dataclasses.field(default_factory=list)

    @property
    def desk(self) -> OrderDesk:
        return self.process.desk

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

    def items(self, count: int) -> list[str]:
        """The ids of the items written, once there are `count` of them."""
        _wait(lambda: len(self.tables.items) >= count)
        assert len(self.tables.items) == count
        return _ids(self.tables)

    def receipts(self, order_id: str, *statuses: str, fill: str = "0", detail: str = "") -> None:
        """The signing machine writes these receipts for an order; the warden's loop reads them."""
        for status in statuses:
            extra: dict[str, Any] = {"detail": detail} if detail else {}
            if fill != "0" and status == statuses[-1]:
                extra["fill"] = {"size": fill, "avg_price": "0.0155"}
            self.tables.sign(status, order_id, **extra)
        self.process.broker.refresh()


def _hosted(dry_run: bool = False) -> Iterator[Hosted]:
    world = FakeWorld(now=NOW)
    world.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    world.touch(NOW)
    tables = MemoryItemTables()
    process = _process(world, tables, dry_run=dry_run)
    okx = FakeOkx([SYMBOL])
    with temporary_directory() as d:
        directory = Path(d)
        (directory / "sock").mkdir()
        server = serve(
            process.desk, str(directory / "sock" / "orders.sock"), _account(world, process.desk)
        )
        h = Hosted(world, tables, process, directory, okx)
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
SOLD = {"instrument": SYMBOL, "side": "sell", "size": "1", "price": "0.0155"}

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


def test_an_order_the_strategy_submits_becomes_one_signed_item_carrying_its_request_id(
    hosted: Hosted,
) -> None:
    node = hosted.run(SELL, {"wait": "OrderFilled"}, {"do": "report", "name": "a"})
    submitted = node.expect("OrderSubmitted", order="a")
    [order_id] = hosted.items(1)
    [(item, _, _)] = hosted.tables.items
    assert item["body"]["action"] == {"kind": "open", "order": SOLD}
    # A version 2 item as the signing machine checks it; the request is the order's own id.
    assert not list(validator("item.v2").iter_errors(item))
    assert item["body"]["request_id"] == submitted["id"]
    # Sent again, the request is answered with that order and nothing more is written.
    again = hosted.submit(submitted["id"], sell())
    assert again == {"request_id": submitted["id"], "status": "submitted", "order_id": order_id}
    assert len(hosted.tables.items) == 1
    # What the signer's receipts say comes back as the framework's order events.
    hosted.receipts(order_id, "accepted", "sent", "working")
    assert node.expect("OrderAccepted", order="a")["venue_order_id"] == order_id
    hosted.receipts(order_id, "filled", fill="1")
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
    assert hosted.tables.items == []
    assert [rule for rule, _ in hosted.process.events.rejects] == ["price"]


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
    [sold] = hosted.items(1)
    hosted.world.fill(PUT, Decimal(-1))
    hosted.receipts(sold, "working", "filled", fill="1")
    node.expect("OrderSubmitted", order="b")
    [_, bought] = hosted.items(2)
    close = _actions(hosted.tables)[1]
    assert (close["kind"], close["parent"]) == ("close", sold)
    assert (close["order"]["side"], close["order"]["price"]) == ("buy", "0.016")
    node.expect("OrderSubmitted", order="c")
    [_, _, second] = hosted.items(3)
    hosted.receipts(second, "working")
    node.expect("OrderAccepted", order="c")
    node.expect("OrderPendingCancel", order="c")
    # The warden took the cancel; the order ends when its receipt says so.
    hosted.items(4)
    assert _actions(hosted.tables)[3] == {"kind": "cancel", "parent": second}
    hosted.receipts(second, "canceled")
    node.expect("OrderCanceled", order="c")
    # Four requests, four items, each under a request id of its own.
    assert len({item["body"]["request_id"] for item, _, _ in hosted.tables.items}) == 4
    assert bought != sold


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
    [first] = hosted.items(1)
    hosted.receipts(first, "working")
    assert "only the price" in node.expect("OrderModifyRejected", order="a")["reason"]
    low = node.expect("OrderModifyRejected", order="a")
    assert low["reason"].startswith("risk gate: price")
    updated = node.expect("OrderUpdated", order="a")
    [_, replacement] = hosted.items(2)
    assert _actions(hosted.tables)[1] == {"kind": "reprice", "parent": first, "price": "0.0158"}
    assert updated["venue_order_id"] == replacement
    # The order it replaced is canceled at the venue; the strategy's order is not.
    hosted.receipts(first, "canceled")
    hosted.receipts(replacement, "working", "filled", fill="1")
    node.expect("OrderFilled", order="a")
    report = node.expect("report")
    assert (report["status"], report["price"]) == ("FILLED", "0.0158")


def test_a_new_price_that_never_reaches_the_venue_leaves_the_order_live_at_its_own(
    hosted: Hosted,
) -> None:
    node = hosted.run(
        SELL,
        {"wait": "OrderAccepted"},
        {"do": "reprice", "name": "a", "price": "0.0158"},
        {"wait": "OrderUpdated"},
        {"wait": "OrderUpdated"},
        {"do": "report", "name": "a"},
        {"do": "cancel", "name": "a"},
    )
    [first] = hosted.items(1)
    hosted.receipts(first, "accepted", "working")
    node.expect("OrderUpdated", order="a")
    [_, replacement] = hosted.items(2)
    # The human undoes the new price before the signer places it.
    hosted.receipts(replacement, "accepted", "voided", detail="undone in Telegram")
    back = node.expect("OrderUpdated", order="a")
    assert back["venue_order_id"] == first
    report = node.expect("report")
    assert (report["status"], report["price"]) == ("ACCEPTED", "0.0155")
    # A later cancel names the order still at the venue.
    hosted.items(3)
    assert _actions(hosted.tables)[2] == {"kind": "cancel", "parent": first}


def test_what_an_order_filled_before_its_reprice_reached_the_venue_reaches_the_node(
    hosted: Hosted,
) -> None:
    node = hosted.run(
        {**SELL, "size": "5"},
        {"wait": "OrderAccepted"},
        {"do": "reprice", "name": "a", "price": "0.0158"},
        {"wait": "OrderUpdated"},
        {"wait": "OrderFilled", "times": 2},
        {"do": "report", "name": "a"},
        {"do": "close", "name": "b", "parent": "a", "price": "0.016"},
    )
    [first] = hosted.items(1)
    hosted.receipts(first, "accepted", "working")
    node.expect("OrderAccepted", order="a")
    # Two of five fill at the venue; the strategy then moves its price.
    hosted.receipts(first, "working", fill="2")
    node.expect("OrderUpdated", order="a")
    [_, replacement] = hosted.items(2)
    # The signer takes the order down, says what it filled, and places what is left.
    hosted.receipts(first, "filled", fill="2")
    hosted.receipts(replacement, "accepted", "sent", "working")
    hosted.receipts(replacement, "filled", fill="3")
    hosted.world.held.append(Position(PUT, Decimal(-5)))
    fills = [node.expect("OrderFilled", order="a")["qty"] for _ in range(2)]
    assert fills == ["2", "3"]
    report = node.expect("report")
    assert (report["status"], report["filled"]) == ("FILLED", "5")
    assert Decimal(report["position"]) == Decimal(-5)
    # The close the strategy sizes from its position asks for all five.
    node.expect("OrderAccepted", order="b")
    hosted.items(3)
    assert _actions(hosted.tables)[2] == {
        "kind": "close",
        "parent": replacement,
        "order": {"instrument": SYMBOL, "side": "buy", "size": "5", "price": "0.016"},
    }


def test_an_order_that_fills_while_its_reprice_waits_is_one_filled_order(hosted: Hosted) -> None:
    node = hosted.run(
        {**SELL, "size": "5"},
        {"wait": "OrderAccepted"},
        {"do": "reprice", "name": "a", "price": "0.0158"},
        {"wait": "OrderFilled"},
        {"do": "report", "name": "a"},
    )
    [first] = hosted.items(1)
    hosted.receipts(first, "accepted", "working")
    node.expect("OrderAccepted", order="a")
    node.expect("OrderUpdated", order="a")
    [_, replacement] = hosted.items(2)
    # The whole order fills while the new price waits for its approval: nothing is left to
    # place, and the signer refuses the reprice.
    hosted.receipts(first, "filled", fill="5")
    hosted.receipts(replacement, "accepted", "rejected", detail="parent order filled")
    assert node.expect("OrderFilled", order="a")["qty"] == "5"
    report = node.expect("report")
    assert (report["status"], report["filled"]) == ("FILLED", "5")
    assert Decimal(report["position"]) == Decimal(-5)
    events = [line for line in node.output if '"OrderFilled"' in line]
    assert len(events) == 1
    assert len(hosted.tables.items) == 2


def test_a_fill_reaches_the_node_from_the_receipts_fields_whatever_its_detail_says(
    hosted: Hosted,
) -> None:
    node = hosted.run(SELL, {"wait": "OrderFilled"}, {"do": "report", "name": "a"})
    [order_id] = hosted.items(1)
    hosted.receipts(order_id, "accepted", "sent")
    # The signer's wording of a receipt is for people; the fill is read from its fields.
    hosted.receipts(order_id, "filled", fill="1", detail="filled at the venue")
    assert node.expect("OrderFilled", order="a")["qty"] == "1"
    assert node.expect("report")["filled"] == "1"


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
                    # The node's other questions, as the real warden answers them.
                    answers = {
                        "account": _account(hosted.world, hosted.desk),
                        "book": hosted.desk.book,
                    }
                    lines.write(answers[message["op"]]())

    threading.Thread(target=serve_until_an_order, daemon=True).start()
    node = hosted.run(SELL)
    submitted = node.expect("OrderSubmitted", order="a")
    [order_id] = hosted.items(1)
    hosted.receipts(order_id, "working")
    # Accepted only because the client asked again under the same id and was told the order.
    assert node.expect("OrderAccepted", order="a")["venue_order_id"] == order_id
    events = hosted.ask({"op": "status", "request_id": submitted["id"]})["events"]
    assert [e["status"] for e in events] == ["submitted", "working"]
    assert len(hosted.tables.items) == 1


def test_an_order_placed_while_the_item_store_dropped_the_reply_is_found_by_the_next_ask(
    hosted: Hosted,
) -> None:
    hosted.tables.lose_reply = True
    node = hosted.run(SELL)
    node.expect("OrderSubmitted", order="a")
    # The client was told to ask again; its next round finds the item and the order goes on.
    accepted = node.expect("OrderAccepted", order="a")
    assert [accepted["venue_order_id"]] == hosted.items(1)


def test_in_a_dry_run_the_strategy_is_told_its_order_was_not_sent(
    hosted_dry_run: Hosted,
) -> None:
    node = hosted_dry_run.run(SELL)
    assert node.expect("OrderRejected", order="a")["reason"].startswith("dry run")
    assert hosted_dry_run.tables.items == []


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


def test_a_restarted_node_knows_its_working_order_and_its_position_and_can_cancel_it(
    hosted: Hosted,
) -> None:
    first = hosted.run(SELL)
    first.expect("OrderSubmitted", order="a")
    [order_id] = hosted.items(1)
    hosted.receipts(order_id, "working")
    accepted = first.expect("OrderAccepted", order="a")
    first.close()
    # Meanwhile the venue holds a short the strategy's node never heard of.
    hosted.world.held.append(Position(PUT, Decimal(-2)))
    again = hosted.run({"do": "known"}, {"do": "cancel", "name": accepted["id"]})
    known = again.expect("known")
    assert known["orders"] == [
        {
            "id": accepted["id"],
            "status": "ACCEPTED",
            "side": "SELL",
            "price": "0.0155",
            "filled": "0",
            "item": order_id,
        }
    ]
    assert Decimal(known["position"]) == Decimal(-2)
    # Cancelled under the id the first node gave it; the cancel names the open's item.
    hosted.items(2)
    assert _actions(hosted.tables)[1] == {"kind": "cancel", "parent": order_id}
    hosted.receipts(order_id, "canceled")
    assert again.expect("OrderCanceled", id=accepted["id"])
    assert len(hosted.tables.items) == 2


def test_a_restarted_node_follows_a_partly_filled_order_and_is_told_only_the_new_fill(
    hosted: Hosted,
) -> None:
    first = hosted.run({**SELL, "size": "2"})
    first.expect("OrderSubmitted", order="a")
    [order_id] = hosted.items(1)
    hosted.receipts(order_id, "working")
    accepted = first.expect("OrderAccepted", order="a")
    first.close()
    hosted.receipts(order_id, "working", fill="1")
    again = hosted.run({"do": "known"})
    [known] = again.expect("known")["orders"]
    assert (known["status"], known["filled"]) == ("PARTIALLY_FILLED", "1")
    hosted.receipts(order_id, "filled", fill="2")
    # One contract filled before the restart, so the node is told of the second only.
    assert again.expect("OrderFilled", id=accepted["id"])["qty"] == "1"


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
    hosted.items(1)
    assert _actions(hosted.tables) == [{"kind": "open", "order": {**SOLD, "price": "0.016"}}]


def _wait(done: Callable[[], bool], secs: float = 20.0) -> None:
    pause = threading.Event()
    for _ in range(int(secs / 0.05)):
        if done():
            return
        pause.wait(0.05)
    raise AssertionError("did not happen in time")


# The warden's socket ----------------------------------------------------------------------------


def test_a_request_sent_again_is_answered_with_its_order_and_never_placed_twice(
    hosted: Hosted,
) -> None:
    outcome = hosted.submit("open-0001", sell())
    [order_id] = _ids(hosted.tables)
    assert outcome == {"request_id": "open-0001", "status": "submitted", "order_id": order_id}
    assert _actions(hosted.tables) == [{"kind": "open", "order": SOLD}]
    assert hosted.submit("open-0001", sell()) == outcome
    assert len(hosted.tables.items) == 1


def test_what_the_gate_refuses_leaves_nothing_behind_and_the_same_request_is_judged_again(
    hosted: Hosted,
) -> None:
    cheap = hosted.submit("open-0002", sell(price="0.005"))
    assert cheap["status"] == "refused" and cheap["detail"].startswith("risk gate: price")
    buy = hosted.submit("open-0003", {**sell(), "order": {**sell()["order"], "side": "buy"}})  # type: ignore[dict-item]
    assert buy["status"] == "refused"
    assert hosted.tables.items == []
    # The refusal is a risk event and an answer, nothing else: no order to ask about.
    assert [rule for rule, _ in hosted.process.events.rejects] == ["price"]
    assert [(rule, outcome) for _, rule, _, outcome in hosted.process.store.risk_events] == [
        ("price", "rejected")
    ]
    assert hosted.ask({"op": "status", "request_id": "open-0002"})["events"] == []
    # The quote moved: the same request id passes the gate now and becomes the one order.
    hosted.world.add(quote(PUT, "-0.2", bid="0.0045", ask="0.0055"))
    placed = hosted.submit("open-0002", sell(price="0.005"))
    assert placed["status"] == "submitted" and [placed["order_id"]] == _ids(hosted.tables)


def test_a_close_buys_back_what_its_open_sold_and_a_cancel_names_it(hosted: Hosted) -> None:
    opened = hosted.submit("open-0004", sell())["order_id"]
    hosted.world.fill(PUT, Decimal(-1))
    close = {
        "kind": "close",
        "parent": "open-0004",
        "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
    }
    assert hosted.submit("close-0001", close)["status"] == "submitted"
    # The request names its parent by request id; the item names the order it became.
    assert _actions(hosted.tables)[1] == {**close, "parent": opened}
    cancel = hosted.submit("cancel-001", {"kind": "cancel", "parent": "open-0004"})
    assert cancel == {"request_id": "cancel-001", "status": "canceled", "order_id": opened}
    assert _actions(hosted.tables)[2] == {"kind": "cancel", "parent": opened}
    # Each request is an item of its own, under its own request id.
    assert [item["body"]["request_id"] for item, _, _ in hosted.tables.items] == [
        "open-0004",
        "close-0001",
        "cancel-001",
    ]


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
    assert hosted.tables.items == []


def test_a_request_for_another_strategy_is_refused(hosted: Hosted) -> None:
    outcome = hosted.submit("open-0008", sell(), strategy="Agent-002")
    assert outcome["status"] == "refused" and "Agent-001" in outcome["detail"]


def test_the_code_can_ask_what_became_of_a_request_and_what_its_warden_reads(
    hosted: Hosted,
) -> None:
    order_id = hosted.submit("open-0009", sell())["order_id"]
    hosted.receipts(order_id, "accepted", "working")
    answer = hosted.ask({"op": "status", "request_id": "open-0009"})
    assert (answer["status"], answer["order_id"]) == ("working", order_id)
    assert [e["status"] for e in answer["events"]] == ["submitted", "accepted", "working"]
    assert hosted.ask({"op": "status", "request_id": "never-sent"})["events"] == []
    hosted.world.held.append(Position(PUT, Decimal(-1)))
    assert hosted.ask({"op": "account"}) == {
        "currency": "BTC",
        "equity": "1",
        "positions": [{"instrument": PUT.instrument_id, "contracts": "-1", "avg_price": "0.015"}],
        "opens": [{"request_id": "open-0009", "instrument": SYMBOL, "size": "1"}],
    }
    # Asking changes nothing, and anything else on the socket is refused.
    assert hosted.ask({"op": "resume"})["status"] == "refused"
    assert len(hosted.tables.items) == 1


# Across restarts and a failing item store -----------------------------------------------------
# A restarted warden or remote host is a new process over the same item store and venue. It
# keeps no record of its own: what it knows of a request is the item under its request id.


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
    tables = MemoryItemTables()
    first = _process(world, tables).desk.handle(_request("open-0001", sell()))
    assert first.status == "submitted"
    world.fill(PUT, Decimal(-1))
    restarted = _process(world, tables).desk
    assert restarted.handle(_request("open-0001", sell())) == first
    assert len(tables.items) == 1
    close = restarted.handle(_request("close-0001", _close("open-0001")))
    assert close.status == "submitted"
    assert _actions(tables)[1]["parent"] == first.order_id
    cancel = _process(world, tables).desk.handle(
        _request("cancel-001", {"kind": "cancel", "parent": "open-0001"})
    )
    assert cancel.status == "canceled" and cancel.order_id == first.order_id
    assert _actions(tables)[2] == {"kind": "cancel", "parent": first.order_id}
    # Each process continued the strategy's nonces where the item store says they are.
    assert [nonce for _, _, nonce in tables.items] == [0, 1, 2]


def test_while_the_item_store_does_not_answer_nothing_is_placed_and_the_caller_tries_again(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    desk = _process(world, tables).desk
    request = _request("open-0002", sell())
    tables.down = True
    outcome = desk.handle(request)
    assert outcome.status == "retry" and "send the same request again" in outcome.detail
    assert outcome.order_id is None and tables.items == []
    tables.down = False
    placed = desk.handle(request)
    assert (placed.status, [placed.order_id]) == ("submitted", _ids(tables))


def test_a_request_interrupted_before_its_item_was_written_is_placed_once_when_sent_again(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    request = _request("open-0003", sell())
    tables.crash = "before_write"
    with pytest.raises(Crash):
        _process(world, tables).desk.handle(request)
    tables.crash = None
    assert tables.items == []
    # Nothing remembers the first attempt, and nothing needs to: there is no item.
    outcome = _process(world, tables).desk.handle(request)
    assert (outcome.status, [outcome.order_id]) == ("submitted", _ids(tables))
    assert _process(world, tables).desk.handle(request) == outcome
    assert len(tables.items) == 1


def test_a_request_interrupted_after_its_item_was_written_is_answered_with_that_order(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    request = _request("open-0010", sell())
    tables.crash = "after_write"
    with pytest.raises(Crash):
        _process(world, tables).desk.handle(request)
    tables.crash = None
    [order_id] = _ids(tables)
    restarted = _process(world, tables)
    outcome = restarted.desk.handle(request)
    assert (outcome.status, outcome.order_id) == ("submitted", order_id)
    assert restarted.desk.handle(request) == outcome
    assert len(tables.items) == 1
    # Its receipts are read like any order's, by the request id.
    tables.sign("accepted", order_id)
    tables.sign("filled", order_id, fill={"size": "1", "avg_price": "0.0155"})
    restarted.broker.refresh()
    answer = restarted.desk.status("open-0010")
    assert [(e["status"], e.get("detail")) for e in answer["events"]] == [
        ("submitted", None),
        ("accepted", None),
        ("filled", "1 at 0.0155"),
    ]


def test_while_the_item_store_cannot_be_read_a_retried_request_has_no_outcome_yet(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    request = _request("open-0012", sell())
    tables.crash = "after_write"
    with pytest.raises(Crash):
        _process(world, tables).desk.handle(request)
    tables.crash = None
    desk = _process(world, tables).desk
    tables.down = True
    unknown = desk.handle(request)
    assert unknown.status == "retry" and unknown.order_id is None
    tables.down = False
    outcome = desk.handle(request)
    assert (outcome.status, [outcome.order_id]) == ("submitted", _ids(tables))


def test_an_item_written_while_the_reply_was_lost_is_found_and_not_written_twice(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    request = _request("open-0013", sell())
    process = _process(world, tables, limits=dataclasses.replace(LIMITS, max_open_cycles_per_day=2))
    tables.lose_reply = True
    unknown = process.desk.handle(request)
    assert unknown.status == "retry" and "may or may not be placed" in unknown.detail
    outcome = process.desk.handle(request)
    assert (outcome.status, [outcome.order_id]) == ("submitted", _ids(tables))
    # The gate counts the order it found as working, and the next item takes the next nonce.
    assert process.broker.working_sell_contracts() == Decimal(1)
    process.desk.handle(_request("open-0014", sell()))
    assert [nonce for _, _, nonce in tables.items] == [0, 1]


def test_an_item_the_look_up_missed_is_stopped_by_the_item_store_and_answered_as_that_order(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    request = _request("open-0015", sell())
    first = _process(world, tables).desk.handle(request)
    again = _process(world, tables).desk
    tables.stale_read = True
    assert again.handle(request) == first
    assert len(tables.items) == 1


def test_an_item_under_the_request_id_that_the_strategy_did_not_sign_is_never_its_order(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    body = {"strategy": "Agent-001", "request_id": "open-0017", "action": sell()}
    tables.items.append((seal(body, Ed25519PrivateKey.generate()), "Agent-001", 0))
    outcome = _process(world, tables).desk.handle(_request("open-0017", sell()))
    assert outcome.status == "refused" and "does not verify" in outcome.detail
    assert outcome.order_id is None and len(tables.items) == 1


def test_a_request_id_used_again_for_another_request_is_refused(world: FakeWorld) -> None:
    tables = MemoryItemTables()
    _process(world, tables).desk.handle(_request("open-0004", sell()))
    other = _process(world, tables).desk.handle(_request("open-0004", sell(size="2")))
    assert other.status == "refused" and "another request" in other.detail
    assert len(tables.items) == 1


def test_a_reprice_passes_the_gate_and_later_requests_act_on_the_new_order(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    desk = _process(world, tables).desk
    opened = desk.handle(_request("open-0005", sell()))
    low = desk.handle(
        _request("repr-0001", {"kind": "reprice", "parent": "open-0005", "price": "0.005"})
    )
    assert low.status == "refused" and low.detail.startswith("risk gate: price")
    moved = _process(world, tables).desk.handle(
        _request("repr-0002", {"kind": "reprice", "parent": "open-0005", "price": "0.0158"})
    )
    assert moved.status == "submitted"
    assert _actions(tables)[1] == {"kind": "reprice", "parent": opened.order_id, "price": "0.0158"}
    assert tables.items[1][0]["body"]["request_id"] == "repr-0002"
    cancel = _process(world, tables).desk.handle(
        _request("cancel-002", {"kind": "cancel", "parent": "open-0005"})
    )
    assert cancel.order_id == moved.order_id
    assert _actions(tables)[2] == {"kind": "cancel", "parent": moved.order_id}


def test_a_reprice_of_the_days_open_passes_a_gate_that_allows_one_open_cycle_a_day(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    desk = _process(world, tables, limits=LIMITS).desk
    assert LIMITS.max_open_cycles_per_day == 1
    assert desk.handle(_request("open-0031", sell())).status == "submitted"
    for n, price in enumerate(("0.0154", "0.0153")):
        moved = desk.handle(
            _request(f"repr-003{n}", {"kind": "reprice", "parent": "open-0031", "price": price})
        )
        assert moved.status == "submitted", moved.detail
    # A second open the same day is what the limit refuses.
    again = desk.handle(_request("open-0032", sell()))
    assert again.status == "refused" and "open cap" in again.detail


def test_a_reprice_the_signer_never_placed_leaves_the_order_it_named_the_live_one(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    process = _process(world, tables)
    opened = process.desk.handle(_request("open-0018", sell()))
    moved = process.desk.handle(
        _request("repr-0018", {"kind": "reprice", "parent": "open-0018", "price": "0.0158"})
    )
    assert opened.order_id and moved.order_id
    tables.sign("working", opened.order_id)
    tables.sign("rejected", moved.order_id, detail="price outside the band")
    process.broker.refresh()
    cancel = process.desk.handle(_request("cancel-018", {"kind": "cancel", "parent": "open-0018"}))
    assert cancel.order_id == opened.order_id
    assert _actions(tables)[2] == {"kind": "cancel", "parent": opened.order_id}


def test_what_the_signer_does_with_each_order_is_read_from_its_receipts(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    process = _process(world, tables)
    held = process.desk.handle(_request("open-0006", sell()))
    undone = process.desk.handle(_request("open-0007", sell()))
    assert held.order_id and undone.order_id
    tables.sign("accepted", held.order_id)
    tables.sign("sent", held.order_id)
    tables.sign("filled", held.order_id, fill={"size": "1", "avg_price": "0.0155"})
    tables.sign("accepted", undone.order_id)
    tables.sign("voided", undone.order_id, detail="undone in Telegram")
    # A process started later reads the same from the item store: it kept nothing itself.
    later = _process(world, tables)
    later.broker.refresh()
    seen = {
        rid: [(e["status"], e.get("detail", "")) for e in later.desk.status(rid)["events"]]
        for rid in ("open-0006", "open-0007")
    }
    assert seen == {
        "open-0006": [("submitted", ""), ("accepted", ""), ("sent", ""), ("filled", "1 at 0.0155")],
        "open-0007": [("submitted", ""), ("accepted", ""), ("voided", "undone in Telegram")],
    }
    recent = later.desk.recent()["orders"]
    assert [(o["request_id"], o["status"]) for o in recent] == [
        ("open-0007", "voided"),
        ("open-0006", "filled"),
    ]
    # An order the signer never placed is not one a close can name.
    assert [o["request_id"] for o in later.desk.opens()] == ["open-0006"]


def test_a_cancel_interrupted_after_its_item_was_written_is_reported_canceled(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    desk = _process(world, tables).desk
    opened = desk.handle(_request("open-0016", sell()))
    cancel = _request("cancel-016", {"kind": "cancel", "parent": "open-0016"})
    tables.crash = "after_write"
    with pytest.raises(Crash):
        desk.handle(cancel)
    tables.crash = None
    outcome = _process(world, tables).desk.handle(cancel)
    assert (outcome.status, outcome.order_id) == ("canceled", opened.order_id)
    assert [a["kind"] for a in _actions(tables)] == ["open", "cancel"]


# The main database is beside the order path -------------------------------------------------


class MainDatabase(MemoryStore):
    """The main database as a warden's own store reaches it; `down` makes every call fail."""

    down = False

    def get_trading_state(self) -> tuple[TradingState, str]:
        if self.down:
            raise ConnectionError("main database is down")
        return super().get_trading_state()

    def record_order(self, *args: Any) -> None:
        if self.down:
            raise ConnectionError("main database is down")
        super().record_order(*args)


def _warden(world: FakeWorld, main: MainDatabase, said: list[str]) -> Trusted:
    """A warden as `trusted` builds it, its gate reading a copy of the main database."""
    mirrored = MirroredStore(main, on_error=said.append)
    mirrored.start(NOW.date())
    process = _process(world, MemoryItemTables(), risk_state=mirrored)
    return Trusted(process.desk, process.broker, False, lambda: {}, process.guard, mirrored)


def test_a_halt_written_to_the_main_database_reaches_a_running_warden_and_a_resume_does_not(
    world: FakeWorld,
) -> None:
    main = MainDatabase()
    warden = _warden(world, main, [])
    assert warden.desk.handle(_request("open-0001", sell())).status == "submitted"
    # The supervisor, or a human, halts the strategy while its warden runs.
    main.set_trading_state(TradingState.HALTED, "supervisor: crashed three times")
    follow(warden)
    halted = warden.desk.handle(_request("open-0002", sell()))
    assert halted.status == "refused" and "HALTED: supervisor" in halted.detail
    # Only a restart after a human's resume moves it back.
    main.set_trading_state(TradingState.ACTIVE, "resumed by operator")
    follow(warden)
    assert warden.desk.handle(_request("open-0002", sell())).status == "refused"
    restarted = _warden(world, main, [])
    assert restarted.desk.handle(_request("open-0002", sell())).status == "submitted"


def test_with_the_main_database_down_an_order_is_still_placed_and_the_failure_is_reported(
    world: FakeWorld,
) -> None:
    main, said = MainDatabase(), []
    warden = _warden(world, main, said)
    main.down = True
    follow(warden)
    placed = warden.desk.handle(_request("open-0001", sell()))
    assert placed.status == "submitted" and placed.order_id is not None
    assert warden.mirrored is not None
    warden.mirrored.close()
    assert said == ["database write failed: ConnectionError"]


# The risk layer in the warden ------------------------------------------------------------------
# The same for every strategy, from the warden's own reads; the strategy's code is not asked.


def _filled_open(world: FakeWorld, tables: MemoryItemTables, p: Process, rid: str) -> str:
    """An open the signer filled, and the short it left at the venue."""
    order_id = p.desk.handle(_request(rid, sell())).order_id
    assert order_id is not None
    tables.sign("filled", order_id, fill={"size": "1", "avg_price": "0.0155"})
    p.broker.refresh()
    world.fill(PUT, Decimal(-1))
    return order_id


def test_a_floating_loss_over_the_limit_makes_the_warden_close_the_short_itself(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    opened = _filled_open(world, tables, p, "open-0001")
    # The code's own buy, still working, when the loss passes the line.
    working = p.desk.handle(_request("close-0001", _close("open-0001"))).order_id
    world.equity_value, world.floating = Decimal("0.8"), Decimal("-0.2")
    p.guard.round(NOW)
    assert p.store.get_trading_state()[0] is TradingState.REDUCING
    # The code's buy is canceled; until the signer confirms it, it may still fill.
    assert len(tables.items) == 3
    tables.sign("canceled", working)
    p.broker.refresh()
    p.guard.round(NOW + timedelta(seconds=1))
    # Then the warden's own buy, naming the open, at the ask.
    actions = _actions(tables)
    assert actions[2:] == [
        {"kind": "cancel", "parent": working},
        {
            "kind": "close",
            "parent": opened,
            "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
        },
    ]
    [own] = [item for item, _, _ in tables.items][3:]
    assert own["body"]["request_id"].startswith("warden-close-")
    # Meanwhile the code may cancel but not place.
    refused = p.desk.handle(_request("close-0002", _close("open-0001")))
    assert refused.status == "refused" and "the warden is closing" in refused.detail
    # Bought back: the venue is flat and the strategy's orders are taken again (the gate
    # still refuses an open while REDUCING).
    tables.sign("filled", own["id"], fill={"size": "1", "avg_price": "0.016"})
    p.broker.refresh()
    world.fill(PUT, Decimal(1))
    world.floating = None
    p.guard.round(NOW + timedelta(seconds=30))
    # It waits for the venue's positions to show the fill before it calls the close done.
    assert not p.events.alerts[-1].startswith("forced close done")
    p.guard.round(NOW + timedelta(seconds=45))
    assert p.events.alerts[-1].startswith("forced close done")
    reopen = p.desk.handle(_request("open-0002", sell()))
    assert reopen.status == "refused" and "REDUCING" in reopen.detail
    assert len(tables.items) == 4


def test_a_forced_close_left_unfilled_follows_the_ask_and_never_buys_above_the_ceiling(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    world.equity_value, world.floating = Decimal("0.8"), Decimal("-0.2")
    p.guard.round(NOW)
    own = _ids(tables)[-1]
    tables.sign("working", own)
    p.broker.refresh()
    # The ask runs away, far above mark: the reprice stops at the gate's ceiling.
    world.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0400", mark="0.0155"))
    world.touch(NOW)
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.0232"}


def test_a_daily_loss_over_the_limit_halts_and_pulls_the_strategys_working_orders(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    p.guard.round(NOW)
    working = p.desk.handle(_request("open-0001", sell())).order_id
    world.equity_value = Decimal("0.9")
    p.guard.round(NOW + timedelta(seconds=61))
    assert p.store.get_trading_state()[0] is TradingState.HALTED
    assert _actions(tables)[-1] == {"kind": "cancel", "parent": working}
    assert p.desk.handle(_request("open-0002", sell())).status == "refused"


def test_a_strategy_restarted_in_reducing_halts_on_a_daily_loss_and_pulls_its_close(
    world: FakeWorld,
) -> None:
    # #48 B2: REDUCING -> HALTED, starting in REDUCING (persisted, as after a restart).
    tables, state = MemoryItemTables(), MemoryStore()
    p = _process(world, tables, risk_state=state)
    p.guard.round(NOW)
    _filled_open(world, tables, p, "open-0001")
    state.set_trading_state(TradingState.REDUCING, "margin ratio 2.9 < 3")
    p = _process(world, tables, risk_state=state)
    assert p.guard.start() is TradingState.REDUCING
    reopen = p.desk.handle(_request("open-0002", sell()))
    assert reopen.status == "refused" and "REDUCING" in reopen.detail
    close = p.desk.handle(_request("close-0001", _close("open-0001"))).order_id
    assert close is not None
    world.equity_value = Decimal("0.9")
    p.guard.round(NOW + timedelta(seconds=61))
    assert state.get_trading_state() == (TradingState.HALTED, "daily loss 0.1000 > 0.08")
    assert _actions(tables)[-1] == {"kind": "cancel", "parent": close}
    assert p.desk.handle(_request("close-0002", _close("open-0001"))).status == "refused"
    assert p.events.states[-1][:2] == (TradingState.REDUCING, TradingState.HALTED)


def test_at_the_reconcile_time_a_venue_position_the_orders_do_not_explain_halts(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    p.guard.round(NOW.replace(hour=23, minute=1))
    assert p.store.get_trading_state()[0] is TradingState.ACTIVE
    # Someone sold another contract outside the platform.
    world.fill(PUT, Decimal(-1))
    p.guard.round(NOW.replace(hour=23, minute=2) + timedelta(days=1))
    state, reason = p.store.get_trading_state()
    assert state is TradingState.HALTED and "reconciliation mismatch" in reason


def _losing(world: FakeWorld, ask: str = "0.0160", at: datetime = NOW) -> None:
    """A floating loss over the limit, with the ask at `ask` as of `at`."""
    world.equity_value, world.floating = Decimal("0.8"), Decimal("-0.2")
    world.add(quote(PUT, "-0.2", bid="0.0150", ask=ask, mark="0.0155"))
    world.touch(at)


def test_a_forced_close_waiting_for_its_approval_is_never_repriced_and_follows_once_sent(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    _losing(world)
    p.guard.round(NOW)
    own = _ids(tables)[-1]
    # The ask moves on every sample while a human takes minutes to approve.
    for minute, price in enumerate(("0.0161", "0.0162", "0.0163", "0.0164"), start=1):
        _losing(world, price, NOW + timedelta(minutes=minute))
        if minute == 2:
            tables.sign("accepted", own)
            p.broker.refresh()
        p.guard.round(NOW + timedelta(minutes=minute))
    assert _ids(tables)[-1] == own and _actions(tables)[-1]["kind"] == "close"
    # Sent to the venue: from now on it follows the ask.
    tables.sign("sent", own)
    p.broker.refresh()
    _losing(world, "0.0165", NOW + timedelta(minutes=5))
    p.guard.round(NOW + timedelta(minutes=5))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.0165"}


def test_a_forced_close_reprice_asks_only_for_what_the_close_it_replaces_has_left(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    second = _filled_open(world, tables, p, "open-0002")
    _losing(world)
    p.guard.round(NOW)
    # Two contracts short, one from each open: the close names the newest and takes its one.
    close = _actions(tables)[-1]
    assert close["parent"] == second and close["order"]["size"] == "1"
    own = _ids(tables)[-1]
    tables.sign("sent", own)
    p.broker.refresh()
    _losing(world, "0.0162", NOW + timedelta(seconds=31))
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.0162"}
    assert [i.contracts for i in p.events.intents[-2:]] == [Decimal(1), Decimal(1)]


def test_a_short_opened_on_the_earlier_path_is_reconciled_and_left_to_a_human_said_once(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    # The built-in strategy's earlier path signed version 1 items, naming the venue too; the
    # item store still holds them.
    order = {"instrument": f"{SYMBOL}.OKX", "side": "sell", "size": "1", "price": "0.0155"}
    earlier = {
        "version": 1,
        "type": "item",
        "strategy": "Agent-001",
        "nonce": 0,
        "expires_at": "2026-12-08T09:15:00Z",
        "env": "preview",
        "subaccount": "agent",
        "action": {"kind": "open", "order": order},
    }
    sealed = seal(earlier, ITEM_KEY)
    tables.insert_item(sealed, "Agent-001", 0)
    opened = str(sealed["id"])
    tables.sign("filled", opened, fill={"size": "1", "avg_price": "0.0155"})
    world.fill(PUT, Decimal(-1))
    p = _process(world, tables)
    p.broker.refresh()
    # The daily reconciliation finds the short explained.
    p.guard.round(NOW.replace(hour=23, minute=1))
    assert p.store.get_trading_state()[0] is TradingState.ACTIVE
    assert unclosed_opens(p.broker, SYMBOL)[0] == [Unclosed(opened, Decimal(1), True)]
    # A forced close cannot name it (the signer holds a close to its open's slot): it says
    # so once, then reminds, and places nothing.
    _losing(world)
    later = NOW.replace(hour=23, minute=2)
    for seconds in range(0, 600, 60):
        p.guard.round(later + timedelta(seconds=seconds))
    said = [a for a in p.events.alerts if "earlier path" in a]
    assert len(said) == 1 and said[0].endswith("a human must")
    p.guard.round(later + timedelta(minutes=16))
    assert [a for a in p.events.alerts if "earlier path" in a][-1].startswith("still: ")
    assert [a["kind"] for a in _actions(tables)] == ["open"]
    # A human's signed close request tries again at once and says so again, and is not
    # left to name a later close of the warden's own.
    p.guard.forced.start("operator request", later + timedelta(minutes=17), "ab" * 32)
    said = [a for a in p.events.alerts if "earlier path" in a]
    assert len(said) == 3 and not said[-1].startswith("still: ")
    assert p.guard.forced.close_request is None
    assert [a["kind"] for a in _actions(tables)] == ["open"]


def test_the_strategy_cannot_send_a_request_under_the_wardens_own_ids(world: FakeWorld) -> None:
    p = _process(world, MemoryItemTables())
    outcome = p.desk.handle(_request("warden-close-1", sell()))
    assert outcome.status == "refused" and "warden" in outcome.detail


# Beside the order path: what every warden does for the operator and for the code ------------
# Rows in the main database (here `MemoryWardenTables`), a Telegram message, metrics. None of
# it is the strategy's code's to change, and when it fails no order is held up.

ALIVE_URL = "https://alive.example/ping"


class Pings:
    def __init__(self) -> None:
        self.urls: list[str | None] = []

    def ping(self, url: str | None) -> None:
        self.urls.append(url)


def _beside(
    world: FakeWorld, p: Process, tables: MemoryWardenTables, pings: Pings | None = None
) -> Beside:
    return Beside(
        tables,
        p.guard,
        world,
        p.store,
        Metrics(),
        pings or Pings(),
        ALIVE_URL,
        timedelta(seconds=60),
    )


def test_an_operators_pause_refuses_the_codes_opens_but_never_its_closes(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    _filled_open(world, items, p, "open-0001")
    tables.pause = True
    beside.round(NOW)
    refused = p.desk.handle(_request("open-0002", sell()))
    assert refused.status == "refused" and "paused" in refused.detail
    assert p.desk.handle(_request("close-0001", _close("open-0001"))).status == "submitted"
    tables.pause = False
    beside.round(NOW + timedelta(seconds=1))
    assert p.desk.handle(_request("open-0002", sell())).status == "submitted"


def test_an_operators_close_request_becomes_the_wardens_own_close_and_is_taken_once(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    opened = _filled_open(world, items, p, "open-0001")
    tables.close_requests.append(CloseAsked("operator:alice"))
    beside.round(NOW)
    assert tables.close_requests == []
    assert p.events.alerts[-1] == "forced close: operator request by operator:alice"
    assert _actions(items)[-1] == {
        "kind": "close",
        "parent": opened,
        "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
    }
    refused = p.desk.handle(_request("open-0002", sell()))
    assert refused.status == "refused" and "the warden is closing" in refused.detail
    # The request was taken: later rounds do not close a second time.
    beside.round(NOW + timedelta(seconds=1))
    p.guard.round(NOW + timedelta(seconds=1))
    assert len(items.items) == 2


def test_a_signed_close_request_is_named_by_the_wardens_closes_and_their_reprices(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    opened = _filled_open(world, items, p, "open-0001")
    signed = "ab" * 32
    tables.close_requests.append(CloseAsked("console:passkey", signed))
    beside.round(NOW)
    close = _actions(items)[-1]
    assert close["kind"] == "close" and close["parent"] == opened
    assert close["close_request"] == signed
    own = _ids(items)[-1]
    items.sign("sent", own)
    p.broker.refresh()
    _losing(world, "0.0162", NOW + timedelta(seconds=31))
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(items)[-1] == {
        "kind": "reprice",
        "parent": own,
        "price": "0.0162",
        "close_request": signed,
    }


def test_a_close_request_without_a_signature_names_none(world: FakeWorld) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    _filled_open(world, items, p, "open-0001")
    tables.close_requests.append(CloseAsked("telegram"))
    beside.round(NOW)
    assert "close_request" not in _actions(items)[-1]
    assert p.guard.forced.close_request is None


def test_a_telegram_close_in_progress_names_a_signed_request_that_arrives_later(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    _filled_open(world, items, p, "open-0001")
    tables.close_requests.append(CloseAsked("telegram"))
    beside.round(NOW)
    first = _actions(items)[-1]
    assert first["kind"] == "close" and "close_request" not in first
    own = _ids(items)[-1]
    items.sign("sent", own)
    p.broker.refresh()
    # The signed request lands while that close is still working: no second close starts,
    # and the running one names the request from its next reprice on.
    signed = "cd" * 32
    tables.close_requests.append(CloseAsked("console:passkey", signed))
    beside.round(NOW + timedelta(seconds=1))
    assert len(items.items) == 2 and p.guard.forced.close_request == signed
    _losing(world, "0.0162", NOW + timedelta(seconds=31))
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(items)[-1] == {
        "kind": "reprice",
        "parent": own,
        "price": "0.0162",
        "close_request": signed,
    }


def test_a_halt_from_the_main_database_pulls_the_strategys_working_orders(
    world: FakeWorld,
) -> None:
    items = MemoryItemTables()
    p = _process(world, items)
    p.guard.round(NOW)
    working = p.desk.handle(_request("open-0001", sell())).order_id
    p.store.set_trading_state(TradingState.HALTED, "operator: halt")
    p.guard.round(NOW + timedelta(seconds=1))
    assert _actions(items)[-1] == {"kind": "cancel", "parent": working}
    p.guard.round(NOW + timedelta(seconds=2))
    assert len(items.items) == 2


def test_each_fill_the_receipts_show_is_recorded_and_announced_once_even_across_a_restart(
    world: FakeWorld,
) -> None:
    items = MemoryItemTables()
    p = _process(world, items)
    p.guard.round(NOW)
    order_id = p.desk.handle(_request("open-0001", sell("2"))).order_id
    assert order_id is not None
    items.sign("working", order_id, fill={"size": "1", "avg_price": "0.0155"})
    p.broker.refresh()
    p.guard.round(NOW + timedelta(seconds=1))
    items.sign("filled", order_id, fill={"size": "2", "avg_price": "0.016"})
    p.broker.refresh()
    p.guard.round(NOW + timedelta(seconds=2))
    p.guard.round(NOW + timedelta(seconds=3))
    told = [(f.instrument_id, f.side, f.contracts, f.price) for f in p.events.fills]
    assert told == [
        (SYMBOL, "SELL", Decimal(1), Decimal("0.0155")),
        # The receipt averages both fills; the second one's own price is what it added.
        (SYMBOL, "SELL", Decimal(1), Decimal("0.0165")),
    ]
    assert p.store.fills == p.events.fills
    restarted = _process(world, items)
    restarted.guard.round(NOW + timedelta(seconds=4))
    assert restarted.events.fills == []


def test_the_account_the_warden_reads_is_published_for_the_operator_beside_a_heartbeat(
    world: FakeWorld,
) -> None:
    tables, items, pings = MemoryWardenTables(), MemoryItemTables(), Pings()
    p = _process(world, items)
    beside = _beside(world, p, tables, pings)
    _filled_open(world, items, p, "open-0001")
    beside.round(NOW)
    assert tables.account == (
        NOW,
        world.equity(),
        world.margin_ratio(),
        [(PUT.instrument_id, Decimal(-1))],
    )
    assert pings.urls == [ALIVE_URL]
    beside.round(NOW + timedelta(seconds=30))
    assert tables.account[0] == NOW and pings.urls == [ALIVE_URL]
    beside.round(NOW + timedelta(minutes=5))
    assert tables.account[0] == NOW + timedelta(minutes=5)
    assert pings.urls == [ALIVE_URL, ALIVE_URL]


def test_with_the_main_database_down_the_code_cannot_read_its_memory_and_orders_still_go(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(down=True), MemoryItemTables()
    p = _process(world, items)
    beside = _beside(world, p, tables)
    beside.round(NOW)
    facilities = Facilities("Agent-001", tables, lambda _: None)
    assert facilities.state({"key": "cycle"})["error"] == "unavailable"
    assert facilities.state({"key": "cycle", "value": "3"})["error"] == "unavailable"
    assert p.desk.handle(_request("open-0001", sell())).status == "submitted"


def test_the_code_keeps_a_memory_across_a_restart_and_notifies_through_its_own_socket(
    world: FakeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    tables, sent = MemoryWardenTables(), []
    p = _process(world, MemoryItemTables())
    with temporary_directory() as d:
        (Path(d) / "sock").mkdir()
        monkeypatch.setenv("HOSTED_SANDBOX", d)
        path = str(Path(d) / "sock" / "orders.sock")

        def warden() -> socket.socket:
            facilities = Facilities("Agent-001", tables, sent.append)
            return serve(p.desk, path, lambda: {}, facilities=facilities)

        server = warden()
        try:
            assert recall("cycle") is None
            remember("cycle", "3")
            assert notify("<b>rolled</b>")
        finally:
            server.close()
        server = warden()
        try:
            assert recall("cycle") == "3"
            remember("cycle", None)
            assert recall("cycle") is None
            tables.down = True
            with pytest.raises(MemoryUnavailable):
                recall("cycle")
            with pytest.raises(MemoryUnavailable):
                remember("cycle", "4")
        finally:
            server.close()
    # Marked as the code's own words, its markup shown as text.
    assert sent == ["<b>📝 策略代码的消息 · Agent-001</b>\n&lt;b&gt;rolled&lt;/b&gt;"]


def test_the_codes_memory_and_its_notices_are_bounded() -> None:
    tables, sent, clock = MemoryWardenTables(), [], [0.0]
    f = Facilities("Agent-001", tables, sent.append, clock=lambda: clock[0])
    for key in ("../x", "", "k" * 65, "a b"):
        assert f.state({"key": key})["status"] == "refused"
    assert f.state({"key": "k", "value": "v" * 4097})["status"] == "refused"
    for i in range(64):
        assert f.state({"key": f"k{i}", "value": "v"})["stored"]
    assert f.state({"key": "k64", "value": "v"})["status"] == "refused"
    assert f.state({"key": "k0", "value": "w" * 4096})["stored"]
    assert f.notify({"text": "x" * 1001})["status"] == "refused"
    for _ in range(20):
        assert f.notify({"text": "hello"})["sent"]
    assert f.notify({"text": "hello"})["status"] == "refused"
    clock[0] = 3600.0
    assert f.notify({"text": "hello"})["sent"]
    assert len(sent) == 21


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


def _venue_get(okx: FakeOkx, path: str) -> dict[str, Any]:
    """A GET to the stand-in, the way the hosted node reaches it: TLS for www.okx.com."""
    context = ssl.create_default_context(cadata=okx.ca_pem.decode())
    with (
        okx.connect(okx.resolve("www.okx.com")[0], 443) as raw,
        context.wrap_socket(raw, server_hostname="www.okx.com") as tls,
    ):
        tls.sendall(f"GET {path} HTTP/1.1\r\nHost: www.okx.com\r\n\r\n".encode())
        answer = b""
        while chunk := tls.recv(65536):
            answer += chunk
    return dict(json.loads(answer.split(b"\r\n\r\n", 1)[1]))


def test_the_stand_in_venue_refuses_an_instrument_id_it_does_not_list() -> None:
    okx = FakeOkx([SYMBOL])
    try:
        listed = _venue_get(okx, f"/api/v5/market/ticker?instId={SYMBOL}")
        # The venue suffix is the framework's, never OKX's: OKX answers 51001 for it.
        refused = [
            _venue_get(okx, f"{path}?{kind}instId={SYMBOL}.OKX")
            for path, kind in (
                ("/api/v5/market/ticker", ""),
                ("/api/v5/public/mark-price", "instType=OPTION&"),
                ("/api/v5/public/instruments", "instType=OPTION&"),
            )
        ]
    finally:
        okx.close()
    assert (listed["code"], listed["data"][0]["instId"]) == ("0", SYMBOL)
    assert [(r["code"], r["data"]) for r in refused] == [("51001", [])] * 3


def _start_check(
    world: FakeWorld, p: Process, working: list[WorkingOrder], said: list[str]
) -> StartCheck:
    return StartCheck(
        "Agent-001",
        world.positions,
        lambda: working,
        p.broker,
        lambda symbol: world.contract(f"{symbol}.OKX"),
        said.append,
    )


def test_a_strategy_does_not_start_on_a_subaccount_holding_what_its_orders_do_not_explain(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    working: list[WorkingOrder] = []
    said: list[str] = []
    check = _start_check(world, p, working, said)
    assert check.ready(NOW) and said == []
    # A short sold by hand, or by the app that held the subaccount before.
    world.fill(PUT, Decimal(-1))
    working.append(WorkingOrder(SYMBOL, "", "sell", Decimal(2)))
    assert not check.ready(NOW)
    assert not check.ready(NOW + timedelta(minutes=5))
    assert not check.ready(NOW + timedelta(minutes=15))
    assert len(said) == 2 and said[1].startswith("still: ")
    assert f"a position of -1 {SYMBOL}; its orders filled 0" in said[0]
    assert f"a working sell of 2 {SYMBOL} (no client order id)" in said[0]
    # Bought back and cancelled by the human: it starts, and says so.
    world.fill(PUT, Decimal(1))
    working.clear()
    assert check.ready(NOW + timedelta(minutes=20))
    assert said[-1] == "Agent-001 starts: its subaccount is now explained"


class _Stopped(Exception):
    """Ends a process entry's endless loop once the test has seen what it came for."""


class _AtNow(datetime):
    """The process entry's clock, at the test's NOW (the fake contract expires later)."""

    @classmethod
    def now(cls, tz: Any = None) -> _AtNow:
        return cls.fromtimestamp(NOW.timestamp(), tz)


class _NoRequests:
    def __init__(self, dsn: str, strategy: str) -> None:
        pass

    def listen(self, woken: Callable[[], None], stop: threading.Event) -> None:
        pass


@pytest.mark.parametrize("entry", ["hosted", "remote"])
def test_no_order_is_taken_through_the_process_entry_while_the_start_check_holds(
    world: FakeWorld, monkeypatch: pytest.MonkeyPatch, tmp_path: Path, entry: str
) -> None:
    # #48 B3: the warden (hosted) and the remote host run the start check before they open
    # their socket or take up an order request.
    tables = MemoryItemTables()
    p = _process(world, tables)
    said: list[str] = []
    t = Trusted(p.desk, p.broker, False, lambda: {}, p.guard, None, None, None)
    t = dataclasses.replace(t, start_check=_start_check(world, p, [], said))
    world.fill(PUT, Decimal(-1))
    seen: list[str] = []

    def sleep(_: float) -> None:
        seen.append("waited")
        if seen.count("waited") == 3:
            world.fill(PUT, Decimal(1))  # the human buys the stray short back

    def opened(*_: object, **__: object) -> None:
        seen.append("orders taken")
        raise _Stopped

    monkeypatch.setattr(warden.time, "sleep", sleep)
    monkeypatch.setattr(warden, "datetime", _AtNow)
    monkeypatch.setenv("ARB_STRATEGY_ID", "Agent-001")
    if entry == "hosted":
        monkeypatch.setenv("HOSTED_DIR", str(tmp_path))
        monkeypatch.setenv("HOSTED_MANIFEST", "{}")
        monkeypatch.setattr(warden, "trusted", lambda *_: t)
        monkeypatch.setattr(warden, "serve", opened)
        with pytest.raises(_Stopped):
            warden.main()
    else:
        monkeypatch.delenv("REMOTE_NET_DIR", raising=False)
        monkeypatch.setenv("REMOTE_MANIFEST", "{}")
        monkeypatch.setenv("ITEM_STORE_URL", "postgresql://item-store")
        monkeypatch.setattr(remote, "trusted", lambda *_: t)
        monkeypatch.setattr(remote, "PgRequests", _NoRequests)
        monkeypatch.setattr(remote, "take_up", opened)
        with pytest.raises(_Stopped):
            remote.main()
    assert seen == ["waited"] * 3 + ["orders taken"]
    assert said[0].startswith("Agent-001 does not start: its subaccount holds")
    assert said[-1] == "Agent-001 starts: its subaccount is now explained"


def test_the_remote_hosts_loop_closes_a_strategy_naming_the_humans_signed_request(
    world: FakeWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    # #72: a remote strategy closes through the same round as a hosted one. A remote host that
    # silently closed nothing is the failure the human could not see.
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    _filled_open(world, items, p, "open-0001")
    t = Trusted(p.desk, p.broker, False, lambda: {}, p.guard, beside=_beside(world, p, tables))
    signed = "cd" * 32
    rounds: list[str] = []

    def take_up(*_: object) -> None:
        # The supervisor writes the request while the host runs, after its start check.
        if not rounds:
            tables.close_requests.append(CloseAsked("console:passkey", signed))
        if len(rounds) == 3:
            raise _Stopped
        rounds.append("orders taken")

    def follow(trusted: Trusted) -> None:
        warden.follow(trusted)
        if len(rounds) == 2:
            raise _Stopped

    monkeypatch.setattr(warden, "datetime", _AtNow)
    monkeypatch.setenv("ARB_STRATEGY_ID", "Agent-001")
    monkeypatch.delenv("REMOTE_NET_DIR", raising=False)
    monkeypatch.setenv("REMOTE_MANIFEST", "{}")
    monkeypatch.setenv("ITEM_STORE_URL", "postgresql://item-store")
    monkeypatch.setattr(remote, "trusted", lambda *_: t)
    monkeypatch.setattr(remote, "PgRequests", _NoRequests)
    monkeypatch.setattr(remote, "take_up", take_up)
    monkeypatch.setattr(remote, "follow", follow)
    monkeypatch.setattr(remote, "POLL_SECS", 0)
    with pytest.raises(_Stopped):
        remote.main()
    close = _actions(items)[-1]
    assert close["kind"] == "close" and close["close_request"] == signed
    assert p.guard.forced.close_request == signed


def test_a_strategy_restarts_on_a_subaccount_its_own_orders_explain(world: FakeWorld) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    working_id = p.desk.handle(_request("open-0002", sell())).order_id
    assert working_id is not None
    said: list[str] = []
    working = [WorkingOrder(SYMBOL, client_order_id(working_id), "sell", Decimal(1))]
    assert _start_check(world, p, working, said).ready(NOW) and said == []
