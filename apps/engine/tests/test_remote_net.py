"""A remote strategy's host reaches the world only by the ways the supervisor laid out.

Inside its network namespace there is only loopback (checked as root by
`python -m arb.hosted.selftest`). These tests drive the two ends that do not need root: what
the supervisor lays out from its own configuration, and how the host's clients are pointed
at it.
"""

from __future__ import annotations

import socket
import tempfile
import threading
from pathlib import Path

from psycopg.conninfo import conninfo_to_dict

from arb.hosted.remote import through_routes
from arb.hosted.tunnel import Tunnel
from arb.supervisor.remote import plan_routes


def _echo_server() -> tuple[socket.socket, int]:
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.bind(("127.0.0.1", 0))
    server.listen(4)

    def serve() -> None:
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            with conn:
                conn.sendall(b"db:" + conn.recv(64))

    threading.Thread(target=serve, daemon=True).start()
    return server, server.getsockname()[1]


def test_the_host_reaches_its_item_store_through_the_route_and_keeps_its_name_for_tls() -> None:
    db, port = _echo_server()
    with tempfile.TemporaryDirectory() as d:
        net_dir = Path(d)
        env = {
            "ITEM_STORE_URL": f"postgresql://item_engine:pw@localhost:{port}/items?sslmode=require",
            "HTTP_PROXY": "http://corporate:3128",
        }
        planned = plan_routes(net_dir, env)
        assert not isinstance(planned, str)
        routes, hosts = planned
        for route in routes:
            Tunnel(route).serve()
        (net_dir / "egress.sock").touch()

        through_routes(net_dir, env)

        info = conninfo_to_dict(env["ITEM_STORE_URL"])
        assert info["host"] == "localhost"
        assert info["hostaddr"] == "127.0.0.1"
        assert info["sslmode"] == "require"
        with socket.create_connection(("127.0.0.1", int(str(info["port"]))), timeout=5) as c:
            c.sendall(b"hello")
            assert c.recv(64) == b"db:hello"
        assert hosts == ["www.okx.com"]
        assert env["HTTPS_PROXY"].startswith("http://127.0.0.1:")
        assert "HTTP_PROXY" not in env
    db.close()


def test_routes_lead_only_to_the_supervisors_own_databases() -> None:
    net_dir = Path("/run/x")
    planned = plan_routes(
        net_dir,
        {
            "ITEM_STORE_URL": "postgresql://e:pw@items.internal:5433/items",
            "DATABASE_URL": "postgresql://m:pw@main.internal/main",
        },
    )
    assert not isinstance(planned, str)
    routes, _ = planned
    assert [(r.host, r.port) for r in routes] == [("items.internal", 5433), ("main.internal", 5432)]


def test_a_database_url_naming_several_hosts_is_refused() -> None:
    refusal = plan_routes(Path("/run/x"), {"ITEM_STORE_URL": "postgresql://e@a:5432,b:5432/items"})
    assert isinstance(refusal, str) and "one TCP host" in refusal


def test_only_a_rehearsal_points_a_remote_hosts_venue_elsewhere() -> None:
    env = {
        "ITEM_STORE_URL": "postgresql://e@items.internal/items",
        "OKX_REST_BASE_URL": "http://localhost:4200",
    }
    for arb_env in ({}, {"ARB_ENV": "live"}, {"ARB_ENV": "demo"}, {"ARB_ENV": "sandbox"}):
        refusal = plan_routes(Path("/run/x"), {**env, **arb_env})
        assert isinstance(refusal, str) and "OKX_REST_BASE_URL is refused" in refusal
    planned = plan_routes(Path("/run/x"), {**env, "ARB_ENV": "rehearsal"})
    assert not isinstance(planned, str)
    routes, hosts = planned
    assert hosts == []
    assert (routes[-1].host, routes[-1].port) == ("localhost", 4200)
