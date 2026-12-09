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
from arb.hosted.runner import Context
from arb.hosted.warden import serve
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from tests.fakes import LIMITS, FakeWorld, RecordingEvents, contract, quote, utc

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

    desk = OrderDesk(MANIFEST, router, venue_contract, "OKX", lambda: NOW)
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
