"""Each strategy trades in the OKX environment the human chose when enabling it.

One engine runs demo and live strategies side by side. The environment comes from the
passkey-signed enable only: the supervisor keeps it per strategy, hands it to the strategy's
processes, and holds its read key to it. These drive the supervisor's book, key library and
launcher as its loop does, and a warden built from the environment the launcher gives it,
against a fake OKX that, like OKX, keeps a demo key and a live key apart by the
`x-simulated-trading` header.
"""

from __future__ import annotations

import json
import os
import threading
from collections.abc import Iterator
from dataclasses import dataclass, field
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from arb import okx_rest
from arb.hosted import warden
from arb.items import route as signer_route
from arb.items.contracts import library_status_problems
from arb.okx_rest import DeadKey, key_config_either_env
from arb.orders import Intent, OptionKind, OrderIntent
from arb.supervisor.envelope import ApiKey
from arb.supervisor.hosted import HostedLauncher
from arb.supervisor.procs import Supervisor
from arb.supervisor.strategies import Strategy
from tests.fakes import RECEIPT_KEY, MemoryItemTables, contract, utc
from tests.test_agent_strategies import World, manifest
from tests.test_agent_strategies import w as w
from tests.test_key_library import READ_KEY_ID, Venue
from tests.test_key_library import supervisor as library_supervisor
from tests.test_supervisor import FakeProcess

OTHER_ENVIRONMENT = {
    "code": "50101",
    "msg": "APIKey does not match current environment.",
    "data": [],
}


@dataclass
class FakeOkx:
    """OKX's two environments behind one host. A key belongs to one of them: asked about at
    the other (the demo header present or not), OKX answers 50101. Every signed request is
    recorded with the environment it was sent to."""

    envs: dict[str, str] = field(default_factory=dict)
    seen: list[tuple[str, str, str]] = field(default_factory=list)
    url: str = ""

    def answer(self, path: str, headers: Any) -> tuple[int, dict[str, Any]]:
        asked = "demo" if headers.get("x-simulated-trading") == "1" else "live"
        api_key = headers.get("OK-ACCESS-KEY")
        if api_key is None:
            return 200, {"code": "0", "msg": "", "data": []}
        self.seen.append((path, api_key, asked))
        if self.envs.get(api_key) != asked:
            return 401, OTHER_ENVIRONMENT
        data: list[Any] = []
        if path.startswith("/api/v5/account/config"):
            data = [
                {
                    "uid": "448811",
                    "mainUid": "448800",
                    "perm": "read_only",
                    "ip": "",
                    "label": f"sun-{asked}",
                    "type": "1",
                }
            ]
        elif path.startswith("/api/v5/account/balance"):
            data = [{"mgnRatio": "", "details": [{"ccy": "BTC", "eq": "1.5", "mgnRatio": ""}]}]
        return 200, {"code": "0", "msg": "", "data": data}

    def asked(self, api_key: str) -> set[str]:
        return {env for _, k, env in self.seen if k == api_key}


@pytest.fixture
def okx() -> Iterator[FakeOkx]:
    venue = FakeOkx()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            status, body = venue.answer(self.path, self.headers)
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    venue.url = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        yield venue
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def at_okx(okx: FakeOkx, monkeypatch: pytest.MonkeyPatch) -> FakeOkx:
    """The supervisor's key checks reach the fake OKX, through no proxy."""
    monkeypatch.setenv("OKX_REST_BASE_URL", okx.url)
    for name in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY"):
        monkeypatch.delenv(name, raising=False)
    return okx


# Key checks ------------------------------------------------------------------------------


def test_a_key_whose_live_check_answers_50101_is_found_to_be_a_demo_key(at_okx: FakeOkx) -> None:
    at_okx.envs = {"demo-key": "demo", "live-key": "live"}
    demo = key_config_either_env("demo-key", "s", "p")
    assert isinstance(demo, dict) and okx_rest.answered_env(demo) == "demo"
    # Live first, then demo.
    assert [env for _, _, env in at_okx.seen] == ["live", "demo"]
    at_okx.seen.clear()
    live = key_config_either_env("live-key", "s", "p")
    assert isinstance(live, dict) and okx_rest.answered_env(live) == "live"
    # A live key is never sent to the demo endpoint.
    assert at_okx.asked("live-key") == {"live"}


def test_a_key_neither_environment_knows_is_refused_with_okxs_reason(at_okx: FakeOkx) -> None:
    answer = key_config_either_env("unknown-key", "s", "p")
    assert answer == DeadKey("the key is not for this OKX environment (live or demo)")
    assert at_okx.asked("unknown-key") == {"live", "demo"}


def test_the_library_status_shows_the_environment_whose_endpoint_answered(
    at_okx: FakeOkx,
) -> None:
    from tests.test_key_library import READ_ADD

    class Okx(Venue):
        """The supervisor's own key check, asking the fake OKX."""

        def config(self, key: ApiKey) -> Any:
            return key_config_either_env(key.api_key, key.secret, key.passphrase)

    sup = library_supervisor(Okx())
    at_okx.envs = {READ_ADD["opened"]["apiKey"]: "demo"}
    sup.ask(READ_ADD["request"])
    sup.intake.tick()
    status = sup.status(READ_KEY_ID)
    assert status is not None and status["state"] == "stored"
    assert status["reported"]["env"] == "demo"
    assert library_status_problems(status) == []


# Registrations ---------------------------------------------------------------------------


def test_an_enable_for_live_while_enabled_for_demo_is_refused_until_it_is_taken_off(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    m = manifest()
    w.propose(m)
    w.sign(w.registration("enable", m))
    demo = w.book.tick()["Agent-001"]
    assert w.book.env_of("Agent-001") == "demo"
    w.sign(w.registration("enable", m, env="live"))
    assert w.book.tick()["Agent-001"].approved_registration == demo.approved_registration
    assert w.book.env_of("Agent-001") == "demo"
    assert "Agent-001 is live for demo: take it off before enabling it for live" in caplog.text
    # Taken off, then enabled for live: it runs again, restarted, in live.
    w.sign(w.registration("disable", m))
    assert w.book.tick() == {}
    assert w.book.env_of("Agent-001") is None
    w.sign(w.registration("enable", m, env="live", nonce="ab" * 16))
    live = w.book.tick()["Agent-001"]
    assert w.book.env_of("Agent-001") == "live"
    assert live.approved_registration != demo.approved_registration


# Side by side ----------------------------------------------------------------------------


class Groups:
    """Cgroups stand-in: the launcher's code child is never started here."""

    class Group:
        def remove(self) -> None:
            pass

    def group(self, *_: object) -> Groups.Group:
        return Groups.Group()


def test_a_demo_and_a_live_strategy_side_by_side_each_read_their_own_okx_and_sign_their_env(
    w: World, okx: FakeOkx, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    demo = manifest(id="Demo-001")
    live = manifest(id="Live-001")
    for m, env, uid, keys in (
        (demo, "demo", "448831", {"trade": "11" * 32, "read": "12" * 32}),
        (live, "live", "448832", {"trade": "21" * 32, "read": "22" * 32}),
    ):
        w.propose(m)
        w.sign(w.registration("enable", m, env=env, subaccount_uid=uid, keys=keys))
    wanted = w.book.tick()
    assert sorted(wanted) == ["Demo-001", "Live-001"]
    # Each strategy reads with a key of its environment, as its enable named it.
    okx.envs = {"demo-read": "demo", "live-read": "live"}
    held = {"12" * 32: ApiKey("demo-read", "s", "p"), "22" * 32: ApiKey("live-read", "s", "p")}

    class Held:
        def read_key(self, strategy: Strategy) -> ApiKey | None:
            return held.get(strategy.read_key or "")

    started: dict[str, dict[str, str]] = {}

    def spawn(cmd: Any, env: Any) -> FakeProcess:
        started[cmd[-1] + ":" + env.get("ARB_STRATEGY_ID", "")] = dict(env)
        return FakeProcess()

    from tests.test_agent_strategies import SupervisorReads

    sup = Supervisor(spawn)
    base = {
        "PATH": os.environ["PATH"],
        "OKX_REST_BASE_URL": okx.url,
        "SIGNER_RECEIPT_PUBLIC_KEY": RECEIPT_KEY.public_key().public_bytes_raw().hex(),
        "DRY_RUN": "false",
    }
    launcher = HostedLauncher(
        sup,
        SupervisorReads(w.db),
        w.secrets,
        base,
        "postgresql://item-store",
        None,
        Groups(),  # type: ignore[arg-type]
        base=tmp_path,
        read_keys=Held(),  # type: ignore[arg-type]
    )
    for strategy in wanted.values():
        assert launcher.start(strategy) is None
    sup.tick()
    wardens = {k.split(":")[1]: v for k, v in started.items() if k.startswith("arb.hosted.warden")}
    assert {sid: env["OKX_ENV"] for sid, env in wardens.items()} == {
        "Demo-001": "demo",
        "Live-001": "live",
    }

    # Each warden, built from exactly what it was handed, reads its own OKX environment and
    # names its strategy's environment in every item.
    items = MemoryItemTables()
    monkeypatch.setattr(signer_route, "PgItemTables", lambda *_: items)
    put = contract(utc(2026, 12, 22), 90000, OptionKind.PUT)
    signed: dict[str, str] = {}
    for sid, m in (("Demo-001", demo), ("Live-001", live)):
        monkeypatch.setattr(os, "environ", dict(wardens[sid]))
        t = warden.trusted(sid, m)
        assert t.account()["equity"] == "1.5"
        t.broker.submit_limit(
            OrderIntent("c1", Intent.SELL_OPEN, put, Decimal(1), Decimal("0.02"), request_id=sid)
        )
        body = items.items[-1][0]["body"]
        signed[body["strategy"]] = body["env"]
    assert okx.asked("demo-read") == {"demo"}
    assert okx.asked("live-read") == {"live"}
    assert signed == {"Demo-001": "demo", "Live-001": "live"}


def test_a_warden_handed_no_environment_does_not_start(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OKX_ENV", raising=False)
    with pytest.raises(SystemExit, match="OKX_ENV must be demo or live"):
        warden.trusted("Agent-001", manifest())
    monkeypatch.setenv("OKX_ENV", "release")
    with pytest.raises(SystemExit, match="OKX_ENV must be demo or live"):
        warden.trusted("Agent-001", manifest())
