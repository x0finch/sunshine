"""Each strategy trades in the OKX environment the human chose when enabling it.

One engine runs demo and live strategies side by side. The environment comes from the
passkey-signed enable only: the supervisor keeps it per strategy, hands it to the strategy's
processes, and holds every read key to it. These drive the supervisor's book, key intake and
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

from arb.core.types import Intent, OptionKind, OrderIntent
from arb.hosted import warden
from arb.items.contracts import library_status_problems
from arb.runtime import okx_rest, signer_route
from arb.runtime.okx_rest import DeadKey, key_config_either_env
from arb.supervisor.bindings import ReadKeys
from arb.supervisor.envelope import ApiKey
from arb.supervisor.hosted import HostedLauncher
from arb.supervisor.intake import KeyRequestRow
from arb.supervisor.procs import Supervisor
from tests.fakes import RECEIPT_KEY, MemoryItemTables, contract, utc
from tests.test_agent_strategies import World, manifest
from tests.test_agent_strategies import w as w
from tests.test_key_bindings import READ_API, SID, Clock
from tests.test_key_bindings import Supervisor as KeySupervisor
from tests.test_key_bindings import Venue as KeyVenue
from tests.test_key_bindings import s as s
from tests.test_key_library import READ_KEY_ID, MemoryLibrary, Venue
from tests.test_key_library import supervisor as library_supervisor
from tests.test_supervisor import NOW, FakeProcess, Halts, MemorySecrets, SoftPasskey

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts" / "vectors"
V2_READ_API = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["plaintext"]["apiKey"]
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


# Bindings and key requests ---------------------------------------------------------------


def test_a_demo_read_key_cannot_fill_a_slot_of_a_strategy_enabled_for_live(
    s: KeySupervisor,
) -> None:
    kid = s.add(READ_API)
    assert s.status(kid)["reported"]["env"] == "demo"  # type: ignore[index]
    s.strategies.envs[SID] = "live"
    s.bind(s.binding({"main-read": kid}))
    assert s.handed() is None
    assert s.waits() == "waits for read keys: main-read"
    assert any("the key is a demo key and the strategy is enabled for live" in a for a in s.alerts)
    # A live key fills it.
    s.venue.says("test-live-read-key", answered_env="live")
    live = s.add("test-live-read-key")
    s.bind(s.binding({"main-read": live}))
    assert s.handed() == "test-live-read-key"


def test_a_demo_key_bound_before_is_not_used_once_the_strategy_is_enabled_for_live(
    s: KeySupervisor,
) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    assert s.handed() == READ_API
    # Taken off, then enabled again for live: the binding stays, the key does not fill it.
    s.strategies.envs[SID] = "live"
    assert s.handed() is None
    assert s.waits() == "waits for read keys: main-read"
    assert any("it is a demo key and the strategy is enabled for live" in a for a in s.alerts)


def test_a_version_2_key_request_for_a_live_strategy_refuses_a_demo_key(s: KeySupervisor) -> None:
    v2 = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["request"]
    s.strategies.envs[SID] = "live"

    def ask() -> None:
        s.requests.items.append(
            KeyRequestRow(
                len(s.requests.items) + 1,
                v2["id"],
                "main-read",
                v2["body"],
                v2["envelopes"]["main-read"],
                s.passkey.approve(v2["id"]),
            )
        )
        s.intake.tick()

    ask()
    assert s.refusals[-1][3] == "the key is a demo key and the strategy is enabled for live"
    assert s.handed() is None
    # Not used up: the same request passes for the strategy enabled for demo.
    s.strategies.envs[SID] = "demo"
    ask()
    assert s.handed() == V2_READ_API
    assert s.store.read_key_env(SID, "main-read") == "demo"
    # Enabled again for live, the demo key it holds is not handed to the strategy.
    s.strategies.envs[SID] = "live"
    assert s.handed() is None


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
    assert w.book.tick()["Agent-001"].run_hash() == demo.run_hash()
    assert w.book.env_of("Agent-001") == "demo"
    assert "Agent-001 is live for demo: take it off before enabling it for live" in caplog.text
    # Taken off, then enabled for live: it runs again, restarted, in live.
    w.sign(w.registration("disable", m))
    assert w.book.tick() == {}
    assert w.book.env_of("Agent-001") is None
    w.sign(w.registration("enable", m, env="live", nonce="ab" * 16))
    live = w.book.tick()["Agent-001"]
    assert w.book.env_of("Agent-001") == "live"
    assert live.run_hash() != demo.run_hash()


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
    demo = manifest(id="Demo-001", subaccount="sub-demo", subaccount_uid="448831")
    live = manifest(id="Live-001", subaccount="sub-live", subaccount_uid="448832")
    for m, env in ((demo, "demo"), (live, "live")):
        w.propose(m)
        w.sign(w.registration("enable", m, env=env))
    wanted = w.book.tick()
    assert sorted(wanted) == ["Demo-001", "Live-001"]
    # Each slot holds a key of its strategy's environment, as the key intake stores it.
    okx.envs = {"demo-read": "demo", "live-read": "live"}
    w.secrets.put_read_key(
        "Demo-001", ApiKey("demo-read", "s", "p"), "ab" * 32, "main-read", "demo"
    )
    w.secrets.put_read_key(
        "Live-001", ApiKey("live-read", "s", "p"), "cd" * 32, "main-read", "live"
    )

    started: dict[str, dict[str, str]] = {}

    def spawn(cmd: Any, env: Any) -> FakeProcess:
        started[cmd[-1] + ":" + env.get("ARB_STRATEGY_ID", "")] = dict(env)
        return FakeProcess()

    from tests.test_agent_strategies import SupervisorReads

    sup = Supervisor(Halts(), lambda: NOW, spawn)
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
        read_keys=ReadKeys(w.secrets, None, w.book.env_of),
    )
    for strategy in wanted.values():
        assert launcher.start(strategy)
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
    monkeypatch.setattr(signer_route, "recover_opens", lambda *_: None)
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


# A binding signed right after its enable ------------------------------------------------


class Book:
    """The supervisor's strategy book as its key intake reads it (`arb.supervisor.__main__`)."""

    def __init__(self, w: World) -> None:
        self.approved = self
        self.live = w.book.live_manifest
        self.env_of = w.book.env_of
        self.pending = w.book.registration_pending
        self._w = w

    def get(self, sid: str) -> Any:
        return self._w.book.approved_manifest(sid)


def intake_of(book: Book) -> KeySupervisor:
    return KeySupervisor(
        MemoryLibrary(),
        MemorySecrets(),
        SoftPasskey(),
        KeyVenue(),
        book,  # type: ignore[arg-type]
        Clock(),
    )


def _enable_then_bind(w: World, s: KeySupervisor, signer: Any = None) -> tuple[str, list[str]]:
    """The console's enable dialog: the enable, then at once a binding of the read slot to a
    library key; the supervisor's key intake runs before its book has read the enable."""
    m = manifest(subaccount_uid="448811")
    w.propose(m)
    kid = s.add(READ_API)
    w.sign(w.registration("enable", m), signer)
    binding = s.binding({"main-read": kid}, m)
    s.requests.items.append(
        KeyRequestRow(
            len(s.requests.items) + 100,
            binding["id"],
            "main-read",
            dict(binding["body"]),
            None,
            s.passkey.approve(binding["id"]),
        )
    )
    return m["id"], [r.id for r in s.requests.items]


def test_a_binding_signed_with_its_enable_waits_for_the_enable_and_then_binds(w: World) -> None:
    s = intake_of(Book(w))
    sid, waiting = _enable_then_bind(w, s)
    # The intake's pass comes first: the binding waits, is not used up and stays stored.
    assert s.tick() == []
    assert [r.id for r in s.requests.items] == waiting
    assert s.refusals == [] and not any("绑定被拒绝" in a for a in s.alerts)
    # The book applies the enable; the next intake pass binds the slot.
    assert sid in w.book.tick()
    assert s.tick() == [sid]
    assert s.requests.items == []
    assert s.handed(sid, w.book.live_manifest(sid)) == READ_API  # type: ignore[arg-type]


def test_a_binding_whose_enable_is_refused_is_refused_after_it(w: World) -> None:
    s = intake_of(Book(w))
    # Signed by a passkey the supervisor does not know: the enable is refused.
    sid, _ = _enable_then_bind(w, s, SoftPasskey())
    assert s.tick() == []
    assert s.requests.items != []
    assert w.book.tick() == {}
    s.tick()
    assert s.requests.items == []
    assert any(f"{sid} is not live" in a for a in s.alerts)
    assert s.handed(sid, manifest(subaccount_uid="448811")) is None
