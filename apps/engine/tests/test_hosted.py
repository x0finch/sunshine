"""Hosted code reaches the world only through its warden and its egress proxy.

The code's side is the runner's `Context`, as the hosted code uses it; the warden's side is
its socket server with a real `OrderRouter` and `RiskGate` over a fake venue. Confinement
itself (uids, namespaces, limits) needs root and runs in the image: `arb.hosted.selftest`.
"""

from __future__ import annotations

import dataclasses
import socket
import tempfile
import threading
from collections.abc import Iterator
from decimal import Decimal
from pathlib import Path

import pytest

from arb.core.types import Intent, OptionKind
from arb.hosted.desk import OrderDesk
from arb.hosted.egress import Egress, check_request
from arb.hosted.journal import Event
from arb.hosted.runner import Context
from arb.hosted.warden import serve
from arb.items.client import ItemState
from arb.risk.gate import RiskGate
from arb.risk.limits import RiskLimits
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from tests.fakes import (
    LIMITS,
    FakeWorld,
    MemoryJournal,
    RecordingEvents,
    contract,
    quote,
    utc,
)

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


@dataclasses.dataclass
class Hosted:
    world: FakeWorld
    events: RecordingEvents
    ctx: Context


@pytest.fixture
def hosted() -> Iterator[Hosted]:
    world = FakeWorld(now=NOW)
    world.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    world.touch(NOW)
    events = RecordingEvents()
    store = MemoryStore()
    router = OrderRouter(RiskGate(LIMITS, world, store, lambda: True), world, store, events, False)

    def venue_contract(symbol: str):  # type: ignore[no-untyped-def]
        found = world.contract(f"{symbol}.OKX")
        return None if found is None else dataclasses.replace(found, instrument_id=symbol)

    journal = MemoryJournal()
    desk = OrderDesk(MANIFEST, router, venue_contract, "OKX", lambda: NOW, journal, "hosted")
    with tempfile.TemporaryDirectory() as d:
        sock = Path(d)
        server = serve(desk, str(sock / "orders.sock"))
        yield Hosted(world, events, Context("Agent-001", {}, sock))
        server.close()


def sell(size: str = "1", price: str = "0.0155") -> dict[str, object]:
    order = {"instrument": SYMBOL, "side": "sell", "size": size, "price": price}
    return {"kind": "open", "order": order}


def test_hosted_code_hands_an_order_to_the_gate_and_router_of_its_warden(hosted: Hosted) -> None:
    outcome = hosted.ctx.submit("open-0001", sell())
    assert outcome == {"request_id": "open-0001", "status": "submitted", "order_id": "O-1"}
    [(_, intent)] = hosted.world.submitted
    assert intent.intent is Intent.SELL_OPEN
    assert intent.contract.instrument_id == PUT.instrument_id
    assert (intent.contracts, intent.limit_price) == (Decimal(1), Decimal("0.0155"))
    # Sent again, the same request is answered as before and never placed twice.
    assert hosted.ctx.submit("open-0001", sell()) == outcome
    assert len(hosted.world.submitted) == 1


def test_the_gate_refuses_what_the_risk_file_does_not_allow(hosted: Hosted) -> None:
    cheap = hosted.ctx.submit("open-0002", sell(price="0.005"))
    assert cheap["status"] == "refused" and cheap["detail"].startswith("risk gate: price")
    buy = hosted.ctx.submit("open-0003", {**sell(), "order": {**sell()["order"], "side": "buy"}})  # type: ignore[dict-item]
    assert buy["status"] == "refused"
    assert hosted.world.submitted == []
    assert [rule for rule, _ in hosted.events.rejects] == ["price"]


def test_a_close_buys_back_what_its_open_sold_and_a_cancel_names_it(hosted: Hosted) -> None:
    hosted.ctx.submit("open-0004", sell())
    hosted.world.fill(PUT, Decimal(-1))
    close = {
        "kind": "close",
        "parent": "open-0004",
        "order": {"instrument": SYMBOL, "side": "buy", "size": "1", "price": "0.016"},
    }
    assert hosted.ctx.submit("close-0001", close)["status"] == "submitted"
    assert hosted.world.submitted[-1][1].intent is Intent.BUY_CLOSE
    cancel = hosted.ctx.submit("cancel-001", {"kind": "cancel", "parent": "open-0004"})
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
    outcome = hosted.ctx.submit(request_id, action, slot)
    assert outcome["status"] == "refused" and fragment in outcome["detail"]
    assert hosted.world.submitted == []


def test_a_request_for_another_strategy_is_refused(hosted: Hosted) -> None:
    other = Context("Agent-002", {}, Path(hosted.ctx._orders_path).parent)
    outcome = other.submit("open-0008", sell())
    assert outcome["status"] == "refused" and "Agent-001" in outcome["detail"]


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
    return OrderDesk(MANIFEST, router, _venue_contract(world), "OKX", lambda: NOW, journal, source)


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


def test_hosted_code_gets_an_error_for_a_host_outside_its_manifest() -> None:
    egress = Egress(ALLOWED, resolve=lambda host: ["8.8.8.8"], connect=lambda a, p: socket.socket())
    with tempfile.TemporaryDirectory() as d:
        server = egress.serve(str(Path(d) / "egress.sock"))
        ctx = Context("Agent-001", {}, Path(d))
        with pytest.raises(PermissionError, match="not in the manifest's hosts"):
            ctx.https("GET", "https://evil.example/")
        with pytest.raises(ValueError):
            ctx.https("GET", "http://www.okx.com/")
        server.close()
