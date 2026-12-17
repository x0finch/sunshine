"""Hosted code reaches the world only through its warden and its egress proxy.

The code is a NautilusTrader strategy run by the real runner in a process of its own
(`tests.hosted_node`); the warden's side is its socket server with a real `OrderRouter` and
item key over a fake venue and a fake item store. Confinement itself (uids,
namespaces, limits) needs root and runs in the image: `arb.hosted.selftest`.
"""

from __future__ import annotations

import dataclasses
import functools
import json
import socket
import ssl
import tempfile
import threading
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.hosted.beside import Beside
from arb.hosted.commands import Commands
from arb.hosted.desk import OrderDesk
from arb.hosted.egress import Egress, check_request
from arb.hosted.facilities import Facilities
from arb.hosted.fake_okx import FakeOkx
from arb.hosted.guard import Guard
from arb.hosted.router import OrderRouter
from arb.hosted.warden import Trusted, VenueIds, follow, serve
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient
from arb.items.codec import seal
from arb.items.contracts import validator
from arb.orders import Instrument, Position
from arb.store.memory import MemoryStore
from arb.store.mirrored import MirroredStore
from arb.store.records import Store
from arb.store.warden_tables import MemoryWardenTables, Press
from sunshine import MemoryUnavailable, notify, recall, remember
from sunshine.commands import Button, Command, Reply
from sunshine.commands import Commands as SunshineCommands
from sunshine.commands import utc as report_time
from sunshine.relay import Relay
from sunshine.wire import Lines
from sunshine.wire import ask as ask_socket
from tests.fakes import (
    RECEIPT_KEY,
    Crash,
    FakeWorld,
    MemoryItemTables,
    OptionKind,
    RecordingEvents,
    contract,
    quote,
    utc,
)
from tests.hosted_node import DECLARED, SCRIPTED, HostedNode, temporary_directory

NOW = utc(2026, 11, 2)
PUT = contract(utc(2026, 11, 13), 90000, OptionKind.PUT)
PERP_SYMBOL = "BTC-USD-SWAP"
PERP = Instrument(f"{PERP_SYMBOL}.OKX", Decimal("0.1"))
SYMBOL = PUT.instrument_id.removesuffix(".OKX")
MANIFEST = {"id": "Agent-001"}
ITEM_KEY = Ed25519PrivateKey.generate()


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
    dry_run: bool = False,
    risk_state: Store | None = None,
) -> Process:
    client = ItemClient(
        tables, "Agent-001", ITEM_KEY, RECEIPT_KEY.public_key(), "demo", now=lambda: NOW
    )
    broker = SignerBroker(client)
    store, events = MemoryStore(), RecordingEvents()
    state = risk_state or store
    router = OrderRouter(VenueIds(broker, "OKX"), state, events, dry_run)
    guard = Guard(world, router, broker, state, events)
    desk = OrderDesk(
        MANIFEST, router, _venue_contract(world), "OKX", lambda: NOW, broker, guard.blocked
    )
    return Process(desk, broker, store, events, guard)


def _venue_contract(world: FakeWorld):  # type: ignore[no-untyped-def]
    def lookup(symbol: str):  # type: ignore[no-untyped-def]
        found = world.instrument(f"{symbol}.OKX")
        return None if found is None else dataclasses.replace(found, instrument_id=symbol)

    return lookup


def _account(world: FakeWorld, desk: OrderDesk) -> Callable[..., dict[str, Any]]:
    """What the warden reads of the account, over the fake venue."""

    def read(currency: str | None = None) -> dict[str, Any]:
        return {
            "currency": currency or "BTC",
            "equity": None if world.equity_value is None else str(world.equity_value),
            "positions": [
                # The fake venue opened every position at the same price.
                {
                    "instrument": p.instrument.instrument_id,
                    "contracts": str(p.size),
                    "avg_price": "0.015",
                }
                for p in world.held
            ],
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
        self, request_id: str, action: dict[str, object], strategy: str = "Agent-001"
    ) -> dict[str, Any]:
        request = {**_request(request_id, action), "strategy": strategy}
        return self.ask({"op": "order", "request": request})

    def run(
        self, *steps: dict[str, Any], code: str = SCRIPTED, instrument: Instrument = PUT
    ) -> HostedNode:
        """Start the strategy's node; it takes `steps` one after another."""
        settings = {"instrument": instrument.instrument_id, "steps": list(steps)}
        node = HostedNode(
            self.directory, {"strategy.py": code}, "strategy:Scripted", settings, self.okx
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
    # A version 3 item as the signing machine checks it; the request is the order's own id.
    assert not list(validator("item.v3").iter_errors(item))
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


def test_the_strategy_is_told_what_the_warden_refuses_and_any_limit_order_goes_to_the_signer(
    hosted: Hosted,
) -> None:
    node = hosted.run(
        {"do": "market", "name": "m"},
        {"wait": "OrderRejected"},
        {**SELL, "price": "0.005"},
    )
    assert node.expect("OrderRejected", order="m")["reason"] == "平台只接限价单"
    # No price band and no limit of the engine's own: the human sees the price when
    # approving it at the signer.
    node.expect("OrderSubmitted", order="a")
    hosted.items(1)
    assert _actions(hosted.tables) == [{"kind": "open", "order": {**SOLD, "price": "0.005"}}]
    assert hosted.process.events.rejects == []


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
    assert close["kind"] == "close"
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


def test_a_strategy_that_declares_its_market_buys_a_perpetual_to_open_and_sells_it_to_close(
    hosted: Hosted,
) -> None:
    hosted.world.add(quote(PERP, "0", bid="99990", ask="100010"))
    node = hosted.run(
        {"do": "buy", "name": "a", "size": "2", "price": "100000"},
        {"wait": "OrderFilled"},
        {"do": "sell", "name": "b", "size": "2", "price": "100500", "reduce_only": True},
        code=DECLARED,
        instrument=PERP,
    )
    # Its node loaded the perpetual it declared, and no option.
    assert node.expect("started")["instruments"] == 1
    node.expect("OrderSubmitted", order="a")
    [bought] = hosted.items(1)
    bought_order = {"instrument": PERP_SYMBOL, "side": "buy", "size": "2", "price": "100000"}
    assert _actions(hosted.tables) == [{"kind": "open", "order": bought_order}]
    hosted.world.fill(PERP, Decimal(2))
    hosted.receipts(bought, "working", "filled", fill="2")
    node.expect("OrderFilled", order="a")
    node.expect("OrderSubmitted", order="b")
    hosted.items(2)
    assert _actions(hosted.tables)[1] == {
        "kind": "close",
        "order": {**bought_order, "side": "sell", "price": "100500"},
    }


def test_a_strategy_written_for_a_newer_interface_does_not_start(hosted: Hosted) -> None:
    newer = DECLARED.replace("INTERFACE_VERSION = 2", "INTERFACE_VERSION = 99")
    node = hosted.run(code=newer, instrument=PERP)
    assert node.ended() != 0
    assert "written for platform interface 99" in node.tail()


def test_a_new_price_reaches_the_signer_and_the_order_lives_on_under_it(hosted: Hosted) -> None:
    node = hosted.run(
        SELL,
        {"wait": "OrderAccepted"},
        {"do": "resize", "name": "a", "size": "2"},
        {"wait": "OrderModifyRejected"},
        {"do": "reprice", "name": "a", "price": "0.0158"},
        {"wait": "OrderFilled"},
        {"do": "report", "name": "a"},
    )
    node.expect("OrderSubmitted", order="a")
    [first] = hosted.items(1)
    hosted.receipts(first, "working")
    assert node.expect("OrderModifyRejected", order="a")["reason"] == "挂单只能改价格"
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
        {"do": "close", "name": "b", "price": "0.016"},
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
    assert node.expect("OrderRejected", order="a")["reason"] == "演练：没有下单"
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


def test_the_rehearsal_agents_example_sells_at_the_ask_through_its_warden(
    hosted: Hosted,
) -> None:
    rehearsal = Path(__file__).resolve().parents[3] / "ops" / "rehearsal"
    example = (rehearsal / "example_strategy.py").read_text()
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


def test_what_the_warden_refuses_leaves_nothing_behind_and_the_same_request_is_judged_again(
    hosted: Hosted,
) -> None:
    del hosted.world.chain[PUT.instrument_id]
    gone = hosted.submit("open-0002", sell(price="0.005"))
    assert gone["status"] == "refused" and gone["detail"].startswith("交易所没有挂牌 ")
    assert hosted.tables.items == []
    assert hosted.ask({"op": "status", "request_id": "open-0002"})["events"] == []
    # Listed again: the same request id is judged again and becomes the one order.
    hosted.world.add(quote(PUT, "-0.2", bid="0.0045", ask="0.0055"))
    placed = hosted.submit("open-0002", sell(price="0.005"))
    assert placed["status"] == "submitted" and [placed["order_id"]] == _ids(hosted.tables)


def test_an_open_may_buy_and_a_close_may_sell_in_any_instrument_the_venue_lists(
    hosted: Hosted,
) -> None:
    # A perpetual, bought to open and sold to close: the side and the instrument are the
    # strategy's own choice.
    hosted.world.add(quote(PERP, "0", bid="99990", ask="100010"))
    bought = {"instrument": PERP_SYMBOL, "side": "buy", "size": "2", "price": "100000"}
    sold = {**bought, "side": "sell", "price": "100500"}
    assert hosted.submit("open-0001", {"kind": "open", "order": bought})["status"] == "submitted"
    assert hosted.submit("close-0001", {"kind": "close", "order": sold})["status"] == "submitted"
    assert _actions(hosted.tables) == [
        {"kind": "open", "order": bought},
        {"kind": "close", "order": sold},
    ]
    # A reprice keeps the side of the order it replaces.
    assert (
        hosted.submit("repr-0001", {"kind": "reprice", "parent": "close-0001", "price": "100400"})[
            "status"
        ]
        == "submitted"
    )
    assert [i.intent.value for i in hosted.process.events.intents] == [
        "BUY_OPEN",
        "SELL_CLOSE",
        "SELL_CLOSE",
    ]


def test_a_close_buys_back_what_its_open_sold_and_a_cancel_names_it(hosted: Hosted) -> None:
    opened = hosted.submit("open-0004", sell())["order_id"]
    hosted.world.fill(PUT, Decimal(-1))
    close = {
        "kind": "close",
        "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
    }
    assert hosted.submit("close-0001", close)["status"] == "submitted"
    assert _actions(hosted.tables)[1] == close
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
    ("request_id", "action", "fragment"),
    [
        ("open-0005", {"kind": "open"}, "不是合格的下单请求："),
        ("close-0002", {"kind": "cancel", "parent": "never-sent"}, "的开仓或平仓请求"),
        (
            "open-0007",
            {**sell(), "order": {**sell()["order"], "instrument": "BTC-USD-X"}},
            "交易所没有挂牌 ",
        ),  # type: ignore[dict-item]
        (
            "repr-0001",
            {"kind": "reprice", "parent": "open-0001", "price": "0.016"},
            "的开仓或平仓请求",
        ),
    ],
)
def test_the_warden_refuses_requests_it_cannot_turn_into_an_order(
    hosted: Hosted, request_id: str, action: dict[str, object], fragment: str
) -> None:
    outcome = hosted.submit(request_id, action)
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
    }
    # Asking changes nothing, and anything else on the socket is refused.
    assert hosted.ask({"op": "resume"})["status"] == "refused"
    assert len(hosted.tables.items) == 1


# Across restarts and a failing item store -----------------------------------------------------
# A restarted warden or remote host is a new process over the same item store and venue. It
# keeps no record of its own: what it knows of a request is the item under its request id.


def _request(request_id: str, action: dict[str, object]) -> dict[str, object]:
    return {
        "version": 2,
        "type": "order_request",
        "strategy": "Agent-001",
        "request_id": request_id,
        "action": action,
    }


def _close(price: str = "0.016", size: str = "1") -> dict[str, object]:
    order = {"instrument": SYMBOL, "side": "buy", "size": size, "price": price}
    return {"kind": "close", "order": order}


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
    close = restarted.handle(_request("close-0001", _close()))
    assert close.status == "submitted"
    assert _actions(tables)[1] == _close()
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
    assert outcome.status == "retry" and "请原样再发一次，不会重复下单" in outcome.detail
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
    process = _process(world, tables)
    tables.lose_reply = True
    unknown = process.desk.handle(request)
    assert unknown.status == "retry" and "可能已下单也可能没有" in unknown.detail
    outcome = process.desk.handle(request)
    assert (outcome.status, [outcome.order_id]) == ("submitted", _ids(tables))
    # The broker counts the order it found as working, and the next item takes the next nonce.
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
    assert outcome.status == "refused" and "验签不通过；这个请求编号下没有下单" in outcome.detail
    assert outcome.order_id is None and len(tables.items) == 1


def test_a_request_id_used_again_for_another_request_is_refused(world: FakeWorld) -> None:
    tables = MemoryItemTables()
    _process(world, tables).desk.handle(_request("open-0004", sell()))
    other = _process(world, tables).desk.handle(_request("open-0004", sell(size="2")))
    assert other.status == "refused" and other.detail == "请求编号 open-0004 已用于另一个请求"
    assert len(tables.items) == 1


def test_a_reprice_becomes_an_item_and_later_requests_act_on_the_new_order(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    desk = _process(world, tables).desk
    opened = desk.handle(_request("open-0005", sell()))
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

    def record_order(self, *args: Any) -> None:
        if self.down:
            raise ConnectionError("main database is down")
        super().record_order(*args)


def _warden(world: FakeWorld, main: MainDatabase, said: list[str]) -> Trusted:
    """A warden as `trusted` builds it, its orders and fills written to the main database."""
    mirrored = MirroredStore(main, on_error=said.append)
    mirrored.start()
    process = _process(world, MemoryItemTables(), risk_state=mirrored)
    return Trusted(process.desk, process.broker, False, lambda: {}, process.guard, mirrored)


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


# The close-all facility in the warden ------------------------------------------------------------
# The default 立刻平仓 command asks for it (`sunshine.commands`); each close it sends is an
# ordinary order a human approves at the signer.


def _filled_open(world: FakeWorld, tables: MemoryItemTables, p: Process, rid: str) -> str:
    """An open the signer filled, and the short it left at the venue."""
    order_id = p.desk.handle(_request(rid, sell())).order_id
    assert order_id is not None
    tables.sign("filled", order_id, fill={"size": "1", "avg_price": "0.0155"})
    p.broker.refresh()
    world.fill(PUT, Decimal(-1))
    return order_id


def _close_all(p: Process, now: datetime = NOW) -> None:
    """What the close command asks of the warden, then the warden's next round."""
    p.guard.close_asked = True
    p.guard.round(now)


def test_a_close_asked_by_the_strategys_command_buys_back_every_short_at_the_ask(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    # The code's own buy, still working, when the close is asked.
    working = p.desk.handle(_request("close-0001", _close())).order_id
    _close_all(p)
    # The code's buy is canceled; until the signer confirms it, it may still fill.
    assert len(tables.items) == 3
    tables.sign("canceled", working)
    p.broker.refresh()
    p.guard.round(NOW + timedelta(seconds=1))
    # Then the warden's own buy, at the ask.
    actions = _actions(tables)
    assert actions[2:] == [
        {"kind": "cancel", "parent": working},
        {
            "kind": "close",
            "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
        },
    ]
    [own] = [item for item, _, _ in tables.items][3:]
    assert own["body"]["request_id"].startswith("warden-close-")
    assert p.events.alerts[0] == "开始平仓：策略的平仓命令"
    # Meanwhile the code may cancel but not place.
    refused = p.desk.handle(_request("close-0002", _close()))
    assert refused.status == "refused" and refused.detail == "平台正在平仓（策略的平仓命令）"
    # Bought back: the venue is flat and the strategy's orders are taken again.
    tables.sign("filled", own["id"], fill={"size": "1", "avg_price": "0.016"})
    p.broker.refresh()
    world.fill(PUT, Decimal(1))
    p.guard.round(NOW + timedelta(seconds=30))
    # It waits for the venue's positions to show the fill before it calls the close done.
    assert not p.events.alerts[-1].startswith("平仓完成：")
    p.guard.round(NOW + timedelta(seconds=45))
    assert p.events.alerts[-1].startswith("平仓完成：")
    assert p.desk.handle(_request("open-0002", sell())).status == "submitted"
    # Asked once: later rounds close nothing more.
    p.guard.round(NOW + timedelta(seconds=60))
    assert len(tables.items) == 5


def test_a_close_asked_sells_a_long_at_the_bid_and_is_done_only_once_the_venue_is_flat(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    world.add(quote(PERP, "0", bid="99990", ask="100010"))
    world.fill(PERP, Decimal(3))
    _close_all(p)
    [own] = [item for item, _, _ in tables.items]
    assert own["body"]["action"] == {
        "kind": "close",
        "order": {"instrument": PERP_SYMBOL, "side": "sell", "size": "3", "price": "99990"},
    }
    # Nobody bids: the long's close follows the mark.
    world.add(quote(PERP, "0", bid="0", ask="100010", mark="99950"))
    tables.sign("working", own["id"])
    p.broker.refresh()
    p.guard.round(NOW + timedelta(seconds=40))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own["id"], "price": "99950"}
    assert not any(a.startswith("平仓完成：") for a in p.events.alerts)
    [_, repriced] = [item for item, _, _ in tables.items]
    tables.sign("canceled", own["id"])
    tables.sign("filled", repriced["id"], fill={"size": "3", "avg_price": "99950"})
    p.broker.refresh()
    world.fill(PERP, Decimal(-3))
    p.guard.round(NOW + timedelta(seconds=60))
    p.guard.round(NOW + timedelta(seconds=75))
    assert p.events.alerts[-1].startswith("平仓完成：")


def test_a_close_asked_in_a_dry_run_ends_and_leaves_the_strategys_orders_free(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables, dry_run=True)
    p.broker.refresh()
    world.fill(PUT, Decimal(-1))
    _close_all(p)
    assert p.events.alerts[-1].startswith("平仓结束（演练，没有下单）：策略的平仓命令。本应平掉 ")
    assert not p.guard.forced.active
    assert p.desk.handle(_request("close-0001", _close())).status == "submitted"


def test_a_close_left_unfilled_follows_the_ask_or_the_mark_when_nobody_offers(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    _close_all(p)
    own = _ids(tables)[-1]
    tables.sign("working", own)
    p.broker.refresh()
    # The ask runs away: no ceiling of the engine's own, the human sees the price.
    world.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0400", mark="0.0155"))
    world.touch(NOW)
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.04"}
    repriced = _ids(tables)[-1]
    tables.sign("working", repriced)
    p.broker.refresh()
    world.add(quote(PUT, "-0.2", bid="0.0150", ask=None, mark="0.0170"))
    world.touch(NOW)
    p.guard.round(NOW + timedelta(seconds=62))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": repriced, "price": "0.017"}


def _ask_at(world: FakeWorld, ask: str, at: datetime) -> None:
    world.add(quote(PUT, "-0.2", bid="0.0150", ask=ask, mark="0.0155"))
    world.touch(at)


def test_a_close_waiting_for_its_approval_is_never_repriced_and_follows_once_sent(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    _close_all(p)
    own = _ids(tables)[-1]
    # The ask moves on every round while a human takes minutes to approve.
    for minute, price in enumerate(("0.0161", "0.0162", "0.0163", "0.0164"), start=1):
        _ask_at(world, price, NOW + timedelta(minutes=minute))
        if minute == 2:
            tables.sign("accepted", own)
            p.broker.refresh()
        p.guard.round(NOW + timedelta(minutes=minute))
    assert _ids(tables)[-1] == own and _actions(tables)[-1]["kind"] == "close"
    # Sent to the venue: from now on it follows the ask.
    tables.sign("sent", own)
    p.broker.refresh()
    _ask_at(world, "0.0165", NOW + timedelta(minutes=5))
    p.guard.round(NOW + timedelta(minutes=5))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.0165"}


def test_a_close_reprice_asks_only_for_what_the_close_it_replaces_has_left(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    _filled_open(world, tables, p, "open-0002")
    _close_all(p)
    # Two contracts short: the close buys back both.
    close = _actions(tables)[-1]
    assert close["kind"] == "close" and close["order"]["size"] == "2"
    own = _ids(tables)[-1]
    tables.sign("sent", own)
    tables.sign("working", own, fill={"size": "1", "avg_price": "0.016"})
    p.broker.refresh()
    world.fill(PUT, Decimal(1))
    _ask_at(world, "0.0162", NOW + timedelta(seconds=31))
    p.guard.round(NOW + timedelta(seconds=31))
    assert _actions(tables)[-1] == {"kind": "reprice", "parent": own, "price": "0.0162"}
    assert [i.size for i in p.events.intents[-2:]] == [Decimal(2), Decimal(1)]


def test_a_close_reprice_the_human_declines_leaves_one_close_working_not_two(
    world: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    _close_all(p)
    own = _ids(tables)[-1]
    tables.sign("sent", own)
    p.broker.refresh()
    _ask_at(world, "0.0162", NOW + timedelta(seconds=31))
    p.guard.round(NOW + timedelta(seconds=31))
    reprice = _ids(tables)[-1]
    assert _actions(tables)[-1]["kind"] == "reprice"
    # Declined: it never reached the venue, so the first close still rests there.
    tables.sign("rejected", reprice)
    p.broker.refresh()
    before = len(tables.items)
    for seconds in (40, 60, 90):
        p.guard.round(NOW + timedelta(seconds=seconds))
    # No second close goes out while the first can still fill.
    assert [a["kind"] for a in _actions(tables)[before:]] == []
    assert p.guard.forced.active


def test_after_a_restart_a_close_all_cancels_the_orders_sent_before_it(world: FakeWorld) -> None:
    tables = MemoryItemTables()
    p = _process(world, tables)
    _filled_open(world, tables, p, "open-0001")
    resting = p.desk.handle(_request("open-0002", sell())).order_id
    tables.sign("sent", resting)
    restarted = _process(world, tables)
    _close_all(restarted)
    assert {"kind": "cancel", "parent": resting} in _actions(tables)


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
    return Beside(tables, p.guard, pings or Pings(), ALIVE_URL)


def test_a_pause_the_strategys_command_set_refuses_its_opens_and_survives_a_restart(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    commands = Commands(tables, p.guard)
    _filled_open(world, items, p, "open-0001")
    assert commands.opens({"paused": True}) == {"paused": True}
    refused = p.desk.handle(_request("open-0002", sell()))
    assert refused.status == "refused" and refused.detail == "这个策略已暂停开仓"
    assert p.desk.handle(_request("close-0001", _close())).status == "submitted"
    # A restarted warden reads the pause back before the code can open.
    restarted = _process(world, items)
    _beside(world, restarted, tables).round(NOW)
    assert restarted.desk.handle(_request("open-0002", sell())).status == "refused"
    assert Commands(tables, restarted.guard).opens({"paused": False}) == {"paused": False}
    assert restarted.desk.handle(_request("open-0002", sell())).status == "submitted"


def test_a_close_all_survives_a_restart_of_the_warden_and_is_forgotten_once_done(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    _filled_open(world, items, p, "open-0001")
    assert Commands(tables, p.guard).close_all({}) == {"closing": True, "paused": True}
    # The warden ends before its round could start the close.
    restarted = _process(world, items)
    beside = _beside(world, restarted, tables)
    restarted.broker.refresh()
    beside.round(NOW)
    restarted.guard.round(NOW)
    assert restarted.guard.forced.active
    [close] = [a for a in _actions(items) if a["kind"] == "close"]
    assert close["order"]["side"] == "buy"
    # Bought back and flat: the close ends, and so does what the table says of it.
    [own] = [item for item, _, _ in items.items if item["body"]["action"]["kind"] == "close"]
    items.sign("filled", own["id"], fill={"size": "1", "avg_price": "0.016"})
    restarted.broker.refresh()
    world.fill(PUT, Decimal(1))
    for seconds in (30, 45):
        restarted.guard.round(NOW + timedelta(seconds=seconds))
        beside.round(NOW + timedelta(seconds=seconds))
    assert not restarted.guard.forced.active
    assert (tables.closing(), tables.paused()) == (False, True)


def test_each_fill_the_receipts_show_is_recorded_and_announced_once_even_across_a_restart(
    world: FakeWorld,
) -> None:
    items = MemoryItemTables()
    p = _process(world, items)
    # As the warden's own round does: the receipts are read, then the guard runs.
    p.broker.refresh()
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
    # Its first read of the receipts failed; the next one is still what it started from.
    again = _process(world, items)
    again.guard.round(NOW + timedelta(seconds=5))
    again.broker.refresh()
    again.guard.round(NOW + timedelta(seconds=6))
    assert again.events.fills == []


def test_the_warden_beats_each_minute_for_the_run_board_and_pings_its_alive_url(
    world: FakeWorld,
) -> None:
    tables, items, pings = MemoryWardenTables(), MemoryItemTables(), Pings()
    p = _process(world, items)
    beside = _beside(world, p, tables, pings)
    beside.round(NOW)
    assert (tables.beat_at, pings.urls) == (NOW, [ALIVE_URL])
    beside.round(NOW + timedelta(seconds=30))
    assert (tables.beat_at, pings.urls) == (NOW, [ALIVE_URL])
    beside.round(NOW + timedelta(seconds=60))
    assert tables.beat_at == NOW + timedelta(seconds=60)
    beside.round(NOW + timedelta(minutes=5))
    assert (tables.beat_at, pings.urls) == (NOW + timedelta(minutes=5), [ALIVE_URL, ALIVE_URL])
    # The platform reads nothing of the venue for display: the strategy reports what it holds.
    assert tables.report is None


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


# A strategy's commands ---------------------------------------------------------------------
# The code's side (`sunshine.commands`) over the warden's real socket; the presses are the rows
# the supervisor writes once a human's passkey and the hold let them through.


class Seller:
    """A strategy with one command of its own and a report, as its node calls them."""

    def __init__(self) -> None:
        self.leverage = "1"
        self.pressed: list[tuple[str, str | None]] = []

    def commands(self) -> list[Command]:
        buttons = [[Button(f"{x} 倍", x) for x in ("1", "1.5", "2")]]
        return [Command("leverage", "杠杆", buttons, self.leverage)]

    def report(self) -> dict[str, Any]:
        return {
            "version": 1,
            "summary": f"空仓，杠杆 {self.leverage} 倍",
            "state": "空仓",
            "next_at": report_time(NOW + timedelta(hours=3)),
        }

    def on_command(self, command: str, data: str | None) -> Reply:
        self.pressed.append((command, data))
        assert data is not None
        self.leverage = data
        return Reply(f"杠杆 {data} 倍，下次开仓起生效")


@dataclasses.dataclass
class Panel:
    """A warden's socket with its commands, and the code's side asking it."""

    tables: MemoryWardenTables
    items: MemoryItemTables
    process: Process
    code: SunshineCommands
    strategy: Seller
    # The warden's clock, which stamps each report it keeps.
    clock: list[datetime]


@pytest.fixture
def panel(world: FakeWorld) -> Iterator[Panel]:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    with temporary_directory() as d:
        path = str(Path(d) / "orders.sock")
        clock = [NOW]
        commands = Commands(tables, p.guard, lambda: clock[0])
        server = serve(p.desk, path, _account(world, p.desk), commands=commands)
        strategy = Seller()
        asker = functools.partial(ask_socket, path, timeout=5)
        yield Panel(tables, items, p, SunshineCommands(strategy, asker), strategy, clock)
        server.close()


def test_a_strategy_declares_its_commands_after_the_defaults(panel: Panel) -> None:
    panel.code.tick()
    assert panel.tables.panel == {
        "defaults": [
            {"command": "pause", "description": "暂停开仓"},
            {"command": "close", "description": "立刻平仓"},
        ],
        "commands": [
            {
                "command": "leverage",
                "description": "杠杆",
                "inline_keyboard": [
                    [
                        {"text": "1 倍", "callback_data": "1"},
                        {"text": "1.5 倍", "callback_data": "1.5"},
                        {"text": "2 倍", "callback_data": "2"},
                    ]
                ],
                "current": "1",
            }
        ],
    }


def test_a_strategy_reports_after_it_starts_after_each_press_and_when_a_human_asks(
    panel: Panel,
) -> None:
    clock = panel.clock
    panel.code.tick()
    first = {
        "version": 1,
        "summary": "空仓，杠杆 1 倍",
        "state": "空仓",
        "next_at": "2026-11-02T11:00:00Z",
    }
    assert (panel.tables.report, panel.tables.made_at) == (first, NOW)
    clock[0] = NOW + timedelta(minutes=1)
    panel.code.tick()
    # Nothing new: the report stays as it was made.
    assert panel.tables.made_at == NOW
    panel.tables.presses.append(Press("ab" * 32, "leverage", "2"))
    panel.code.tick()
    assert panel.tables.report is not None
    assert panel.tables.report["summary"] == "空仓，杠杆 2 倍"
    assert panel.tables.made_at == NOW + timedelta(minutes=1)
    # 刷新 on the run page: one new report, however many ticks follow.
    panel.tables.asked_at = NOW + timedelta(minutes=2)
    clock[0] = NOW + timedelta(minutes=3)
    panel.code.tick()
    panel.code.tick()
    assert panel.tables.made_at == NOW + timedelta(minutes=3)
    clock[0] = NOW + timedelta(minutes=4)
    panel.code.tick()
    assert panel.tables.made_at == NOW + timedelta(minutes=3)


def test_a_strategy_reports_again_every_five_minutes_with_nobody_asking(panel: Panel) -> None:
    clock, code_secs = panel.clock, [0.0]
    panel.code.clock = lambda: code_secs[0]
    panel.code.tick()
    assert panel.tables.made_at == NOW
    clock[0], code_secs[0] = NOW + timedelta(seconds=299), 299.0
    panel.code.tick()
    assert panel.tables.made_at == NOW
    clock[0], code_secs[0] = NOW + timedelta(seconds=300), 300.0
    panel.code.tick()
    panel.code.tick()
    assert panel.tables.made_at == NOW + timedelta(seconds=300)
    # The period counts from the last report, whatever asked for it.
    clock[0], code_secs[0] = NOW + timedelta(seconds=599), 599.0
    panel.code.tick()
    assert panel.tables.made_at == NOW + timedelta(seconds=300)
    clock[0], code_secs[0] = NOW + timedelta(seconds=600), 600.0
    panel.code.tick()
    assert panel.tables.made_at == NOW + timedelta(seconds=600)


def test_each_accepted_report_is_kept_as_history_for_ninety_days(panel: Panel) -> None:
    clock, code_secs = panel.clock, [0.0]
    panel.code.clock = lambda: code_secs[0]
    panel.code.tick()
    later = NOW + timedelta(days=89)
    clock[0], code_secs[0] = later, 300.0
    panel.strategy.leverage = "2"
    panel.code.tick()
    assert {at: r["summary"] for at, r in panel.tables.history.items()} == {
        NOW: "空仓，杠杆 1 倍",
        later: "空仓，杠杆 2 倍",
    }
    # The first is older than ninety days by the time of the third.
    last = NOW + timedelta(days=90, seconds=1)
    clock[0], code_secs[0] = last, 600.0
    panel.code.tick()
    assert sorted(panel.tables.history) == [later, last]


def test_a_refused_report_adds_nothing_to_the_history(panel: Panel) -> None:
    commands = Commands(panel.tables, panel.process.guard, lambda: NOW)
    assert commands.report({"report": {"version": 1}})["status"] == "refused"
    assert panel.tables.history == {}


def test_a_report_over_its_caps_is_refused_and_the_last_good_one_stays(panel: Panel) -> None:
    class Wordy(Seller):
        def report(self) -> dict[str, Any]:
            good = super().report()
            if self.leverage == "1":
                return good
            return {**good, "details": [{"format": "plain", "text": "长" * 1001}]}

    wordy = Wordy()
    panel.code.strategy = wordy
    panel.code.tick()
    kept = panel.tables.report
    assert kept is not None and kept["summary"] == "空仓，杠杆 1 倍"
    panel.tables.presses.append(Press("ab" * 32, "leverage", "2"))
    panel.code.tick()
    assert wordy.leverage == "2" and panel.tables.report == kept


def test_a_press_reaches_the_strategys_callback_once_and_its_answer_is_kept(panel: Panel) -> None:
    panel.code.tick()
    panel.tables.presses.append(Press("ab" * 32, "leverage", "1.5"))
    panel.code.tick()
    panel.code.tick()
    assert panel.strategy.pressed == [("leverage", "1.5")]
    assert panel.tables.answers == {"ab" * 32: {"text": "杠杆 1.5 倍，下次开仓起生效"}}
    # The value it now holds is what the panel shows as current.
    assert panel.tables.panel is not None
    assert panel.tables.panel["commands"][0]["current"] == "1.5"


def test_the_default_pause_and_close_act_at_the_warden_without_the_strategys_help(
    world: FakeWorld, panel: Panel
) -> None:
    p = panel.process
    items = panel.items
    _filled_open(world, items, p, "open-0001")
    panel.tables.presses.append(Press("01" * 32, "pause", None))
    panel.code.tick()
    assert panel.tables.answers["01" * 32] == {"text": "已暂停开仓"}
    assert p.desk.handle(_request("open-0002", sell())).status == "refused"
    # Paused, the toggle offers to resume.
    assert panel.tables.panel is not None
    assert panel.tables.panel["defaults"][0] == {"command": "resume", "description": "恢复开仓"}
    panel.tables.presses.append(Press("02" * 32, "close", None))
    panel.code.tick()
    assert "开始平仓" in panel.tables.answers["02" * 32]["text"]
    p.guard.round(NOW)
    assert _actions(items)[-1]["kind"] == "close"
    assert panel.strategy.pressed == []


def test_a_strategy_that_declares_a_default_answers_it_itself(panel: Panel) -> None:
    class Careful(Seller):
        def commands(self) -> list[Command]:
            return [Command("close", "平掉一半"), *super().commands()]

    careful = Careful()
    panel.code.strategy = careful
    panel.tables.presses.append(Press("03" * 32, "close", None))
    panel.code.tick()
    assert careful.pressed == [("close", None)]
    assert panel.tables.panel is not None
    assert panel.tables.panel["defaults"][1] == {"command": "close", "description": "平掉一半"}
    assert not panel.process.guard.close_asked


def test_a_callback_that_fails_is_answered_and_a_bad_declaration_is_refused(
    panel: Panel,
) -> None:
    class Failing(Seller):
        def on_command(self, command: str, data: str | None) -> Reply:
            raise ValueError("no")

        def commands(self) -> list[Command]:
            return [*super().commands(), Command("x" * 40, "杠杆")]

    panel.code.strategy = Failing()
    panel.tables.presses.append(Press("04" * 32, "leverage", "2"))
    panel.code.tick()
    assert panel.tables.answers["04" * 32] == {"text": "命令出错：ValueError"}
    # The declaration breaks its schema, so the console keeps showing none.
    assert panel.tables.panel is None


def test_a_press_taken_by_a_process_that_died_before_answering_ends_as_unknown_not_twice(
    world: FakeWorld,
) -> None:
    tables, items = MemoryWardenTables(), MemoryItemTables()
    p = _process(world, items)
    tables.presses.append(Press("cd" * 32, "close", None))
    # The process took the press and ended before it answered.
    assert [x["request"] for x in Commands(tables, p.guard).presses({})["presses"]] == ["cd" * 32]
    restarted = Commands(tables, _process(world, items).guard)
    restarted.end_unanswered()
    assert tables.answers["cd" * 32]["text"].startswith("策略在回应这次按键前重启")
    # Ended, it is never handed over again, and a later answer does not replace it.
    assert restarted.presses({})["presses"] == []
    restarted.answer({"request": "cd" * 32, "reply": {"text": "已平仓"}})
    assert tables.answers["cd" * 32]["text"].startswith("策略在回应这次按键前重启")


def test_a_remote_hosts_default_command_says_so_when_it_could_not_act(world: FakeWorld) -> None:
    class PauseDown(MemoryWardenTables):
        def set_paused(self, paused: bool) -> None:
            raise ConnectionError("main database is down")

    tables = PauseDown()
    p = _process(world, MemoryItemTables())
    tables.presses.append(Press("ef" * 32, "pause", None))
    Commands(tables, p.guard).answer_defaults()
    assert tables.answers["ef" * 32]["text"].startswith("未能暂停开仓")
    assert not p.guard.paused


def test_a_press_made_while_the_strategy_was_down_is_not_acted_on_in_a_later_run(
    world: FakeWorld,
) -> None:
    tables = MemoryWardenTables()
    tables.presses += [Press("aa" * 32, "close", None), Press("bb" * 32, "pause", None)]
    # Pressed an hour before this run started; the other a moment ago.
    tables.pressed_at["aa" * 32] = NOW - timedelta(hours=1)
    tables.pressed_at["bb" * 32] = NOW - timedelta(seconds=5)
    commands = Commands(tables, _process(world, MemoryItemTables()).guard, lambda: NOW)
    commands.end_unanswered()
    assert tables.answers["aa" * 32]["text"].startswith("按下时策略未在运行")
    assert [p["request"] for p in commands.presses({})["presses"]] == ["bb" * 32]
