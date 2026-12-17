"""A hosted strategy's code reaches OKX and the hosts its approved manifest declares, no more.

The launcher is driven as the supervisor's loop drives it, and the proxy is built from the
command the launcher starts it with, as `arb.hosted.egress` builds it. DNS and the far side are
the outside world and are faked.
"""

from __future__ import annotations

import socket
import tempfile
from pathlib import Path
from typing import Any

import pytest

from arb.hosted.egress import Egress, allowed_hosts
from arb.supervisor.envelope import ApiKey
from arb.supervisor.hosted import HostedLauncher
from arb.supervisor.procs import Supervisor
from arb.supervisor.strategies import Strategy
from tests.test_agent_strategies import SupervisorReads, World, manifest
from tests.test_agent_strategies import w as w
from tests.test_strategy_env import Groups
from tests.test_supervisor import FakeProcess

PUBLIC = "8.8.8.8"


class Held:
    def read_key(self, strategy: Strategy) -> ApiKey | None:
        return ApiKey("read", "s", "p")


def proxy_of(w: World, m: dict[str, Any], base: Path, resolve: Any = None) -> tuple[Egress, list]:
    """The proxy the supervisor starts for the strategy once a human enabled `m`."""
    w.propose(m)
    w.sign(w.registration("enable", m))
    commands: list[list[str]] = []

    def spawn(cmd: Any, env: Any) -> FakeProcess:
        commands.append(list(cmd))
        return FakeProcess()

    sup = Supervisor(spawn)
    launcher = HostedLauncher(
        sup,
        SupervisorReads(w.db),
        w.secrets,
        {},
        "postgresql://item-store",
        None,
        Groups(),  # type: ignore[arg-type]
        base=base,
        read_keys=Held(),  # type: ignore[arg-type]
    )
    assert launcher.start(w.book.tick()[m["id"]]) is None
    sup.tick()
    (started,) = [c for c in commands if "arb.hosted.egress" in c]
    hosts = started[started.index("arb.hosted.egress") + 2]
    reached: list[tuple[str, int]] = []

    def connect(address: str, port: int) -> socket.socket:
        reached.append((address, port))
        near, far = socket.socketpair()
        far.close()
        return near

    return Egress(allowed_hosts(hosts), resolve or (lambda host: [PUBLIC]), connect), reached


def ask(egress: Egress, host: str) -> bytes:
    with tempfile.TemporaryDirectory() as d:
        path = str(Path(d) / "egress.sock")
        server = egress.serve(path)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(5)
            client.connect(path)
            client.sendall(f"CONNECT {host}:443 HTTP/1.1\r\n\r\n".encode())
            answer = client.recv(4096)
        server.close()
        return answer


def with_hosts(*hosts: str) -> dict[str, Any]:
    m = manifest()
    m["code"] = {**m["code"], "hosts": list(hosts)}
    return m


def test_a_strategy_reaches_okx_and_the_hosts_its_approved_manifest_declares(
    w: World, tmp_path: Path
) -> None:
    egress, reached = proxy_of(w, with_hosts("www.deribit.com", "api.alternative.me"), tmp_path)
    for host in ("www.okx.com", "ws.okx.com", "www.deribit.com", "api.alternative.me"):
        assert ask(egress, host).startswith(b"HTTP/1.1 200"), host
    assert reached == [(PUBLIC, 443)] * 4
    # A host no one approved, a parent or a child of a declared one included.
    for host in ("evil.example", "deribit.com", "test.www.deribit.com"):
        refused = ask(egress, host)
        assert refused.startswith(b"HTTP/1.1 403") and b"not in the manifest's hosts" in refused
    assert len(reached) == 4


def test_a_strategy_that_declares_no_host_reaches_okx_only(w: World, tmp_path: Path) -> None:
    egress, reached = proxy_of(w, manifest(), tmp_path)
    assert ask(egress, "www.okx.com").startswith(b"HTTP/1.1 200")
    assert ask(egress, "www.deribit.com").startswith(b"HTTP/1.1 403")
    assert reached == [(PUBLIC, 443)]


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "10.0.0.7",
        "169.254.169.254",
        "100.64.0.1",
        "::1",
        "fdaa::3",
        "::ffff:10.0.0.7",
        # NAT64: a gateway would turn it into 10.0.0.7.
        "64:ff9b::a00:7",
    ],
)
def test_a_declared_host_that_names_an_inside_address_is_refused(
    w: World, tmp_path: Path, address: str
) -> None:
    # A human approved the name; where it points is the name's owner's choice, at any time.
    inside = "db.internal.example.com"
    egress, reached = proxy_of(w, with_hosts(inside), tmp_path, lambda host: [address])
    refused = ask(egress, inside)
    assert refused.startswith(b"HTTP/1.1 403") and b"resolves to no public address" in refused
    assert reached == []
