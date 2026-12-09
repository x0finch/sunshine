"""An agent proposes a strategy through the console; only a human's passkey makes it real.

These drive the control API over HTTP as the console does, and the supervisor's strategy book
and key intake as its loop does, with one in-memory main database behind both.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import json
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from arb.config import CONFIG_DIR
from arb.control.approvals import ApprovalService, serve
from arb.control.drafts import DraftService, EnableRequest, StoredManifest
from arb.control.orders import OrderQueue
from arb.core.types import OptionKind
from arb.hosted.desk import OrderDesk
from arb.hosted.remote import take_queued
from arb.items.client import ItemState
from arb.items.codec import body_hash
from arb.items.contracts import manifest_hash
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from arb.supervisor.agents import AgentRun, prepare
from arb.supervisor.envelope import intake_key
from arb.supervisor.intake import KeyRequestRow, ReadKeyIntake
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import RegistrationRow, Strategy, StrategyBook, plan
from tests.fakes import LIMITS as FAKE_LIMITS
from tests.fakes import (
    FakeWorld,
    MemoryJournal,
    NoItems,
    RecordingEvents,
    contract,
    quote,
    utc,
)
from tests.test_control_approvals import TOKEN, FakeTables
from tests.test_strategies import Registrations, Used
from tests.test_supervisor import NOW, MemoryRequests, MemorySecrets, SoftPasskey

CONTRACTS = Path(__file__).resolve().parents[3] / "contracts" / "vectors"
RISK = {
    "name": "risk.yaml",
    "hash": hashlib.sha256((CONFIG_DIR / "risk.yaml").read_bytes()).hexdigest(),
}
BUNDLE = {
    "version": 1,
    "type": "code_bundle",
    "files": {"strategy.py": "class Strategy:\n    pass\n"},
}
SETTINGS = {"watch_strikes_per_side": 3}
LIMITS = {
    "instruments": ["BTC-USD-"],
    "max_size": "1",
    "price_band": "0.05",
    "max_orders_per_day": 4,
    "max_open_contracts": "2",
    "max_notional": "0.02",
}


def manifest(mode: str = "hosted", **over: Any) -> dict[str, Any]:
    m: dict[str, Any] = {
        "version": 1,
        "type": "strategy_manifest",
        "id": "Agent-001",
        "title": "Sell a two-week call",
        "description": "Sells one call near the 30-day average.",
        "mode": mode,
        "subaccount": "sub-agent",
        "risk": RISK,
        "keys": [
            {"slot": "main-trade", "venue": "okx", "permission": "trade"},
            {"slot": "main-read", "venue": "okx", "permission": "read"},
        ],
        "limits": LIMITS,
        "hosts": [],
        "previous": None,
    }
    if mode == "hosted":
        m["code"] = {"hash": body_hash(BUNDLE), "entry": "strategy:Strategy"}
        m["settings_hash"] = body_hash(SETTINGS)
    m.update(over)
    return m


class MainDb:
    """The main database: the strategy list and the append-only agent tables."""

    def __init__(self) -> None:
        self.by_id: dict[str, Strategy] = {}
        self.manifests: dict[str, StoredManifest] = {}
        self.contents: dict[tuple[str, str], dict[str, Any]] = {}
        self.submissions: set[tuple[str, str, str]] = set()
        self.requests: list[EnableRequest] = []
        self.secrets = MemorySecrets()

    # The control API's view (DraftTables)
    def strategies(self) -> list[Strategy]:
        return list(self.by_id.values())

    def create_agent_strategy(self, strategy: str, subaccount: str, agent: str) -> None:
        self.by_id.setdefault(
            strategy,
            Strategy(strategy, subaccount, "agent", "agent", {}, None, False, None, "agent", agent),
        )

    def insert_manifest(
        self, hash_: str, strategy: str, body: Mapping[str, Any], agent: str
    ) -> None:
        self.manifests.setdefault(
            hash_, StoredManifest(hash_, strategy, copy.deepcopy(dict(body)), agent, "t")
        )

    def manifest(self, hash_: str) -> StoredManifest | None:
        return self.manifests.get(hash_)

    def manifests_of(self, strategy: str) -> list[StoredManifest]:
        return [m for m in self.manifests.values() if m.strategy == strategy]

    def insert_content(self, kind: str, hash_: str, body: Mapping[str, Any], agent: str) -> None:
        self.contents.setdefault((kind, hash_), copy.deepcopy(dict(body)))
        self.submissions.add((kind, hash_, agent))

    def content(self, kind: str, hash_: str) -> dict[str, Any] | None:
        return self.contents.get((kind, hash_))

    def submitted(self, kind: str, hash_: str, agent: str) -> bool:
        return (kind, hash_, agent) in self.submissions

    def insert_enable_request(self, strategy: str, manifest: str, agent: str) -> None:
        self.requests.append(EnableRequest(len(self.requests) + 1, strategy, manifest, agent, "t"))

    def enable_requests(self) -> list[EnableRequest]:
        return list(reversed(self.requests))

    def read_keys(self, strategy: str) -> dict[str, str]:
        return {k: r.public_info for (s, k), r in self.secrets.rows.items() if s == strategy}

    def stored_by(self, agent: str) -> int:
        mine = [m for m in self.manifests.values() if m.submitted_by == agent]
        return len(mine) + sum(a == agent for _, _, a in self.submissions)

    # The supervisor's view (StrategyTables)
    def rows(self) -> list[Strategy]:
        return list(self.by_id.values())

    def set_public_key(self, sid: str, public_key: str) -> None:
        self.by_id[sid] = dataclasses.replace(self.by_id[sid], item_public_key=public_key)

    def set_enabled(self, sid: str, enabled: bool, approved_hash: str | None) -> None:
        self.by_id[sid] = dataclasses.replace(
            self.by_id[sid], enabled=enabled, approved_hash=approved_hash
        )


class SupervisorReads:
    """What the supervisor's account may read of the agent tables (ManifestStore)."""

    def __init__(self, db: MainDb) -> None:
        self._db = db

    def manifest(self, hash_: str) -> Any:
        m = self._db.manifests.get(hash_)
        return None if m is None else m.body

    def bundle(self, hash_: str) -> Any:
        return self._db.contents.get(("code_bundle", hash_))

    def settings(self, hash_: str) -> Any:
        return self._db.contents.get(("settings", hash_))


class ItemStore(FakeTables):
    """Registrations the control API relays land where the supervisor reads them."""

    def __init__(self, regs: Registrations) -> None:
        super().__init__()
        self.regs = regs
        self.key_rows: list[tuple[str, str, dict[str, Any]]] = []

    def insert_registration(
        self, registration_id: str, body: Mapping[str, Any], assertion: Mapping[str, str]
    ) -> None:
        super().insert_registration(registration_id, body, assertion)
        self.regs.rows.append(
            RegistrationRow(len(self.regs.rows) + 1, registration_id, dict(body), dict(assertion))
        )

    def insert_key_request(
        self,
        request_id: str,
        role: str,
        recipient: str,
        body: Mapping[str, Any],
        envelope: Mapping[str, Any],
        assertion: Mapping[str, str],
    ) -> None:
        super().insert_key_request(request_id, role, recipient, body, envelope, assertion)
        self.key_rows.append((role, recipient, dict(envelope)))


@dataclasses.dataclass
class World:
    base: str
    db: MainDb
    regs: Registrations
    items: ItemStore
    book: StrategyBook
    passkey: SoftPasskey
    secrets: SecretStore
    journal: MemoryJournal = dataclasses.field(default_factory=MemoryJournal)

    def call(
        self, path: str, body: Any = None, agent: str | None = None, token: str = TOKEN
    ) -> tuple[int, Any]:
        import urllib.error
        import urllib.request

        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, method="POST" if data else "GET")
        req.add_header("authorization", f"Bearer {token}")
        if agent is not None:
            req.add_header("x-agent-id", agent)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=5) as r:
                raw = r.read()
                return r.status, json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")

    def propose(self, m: dict[str, Any], agent: str = "agent-a") -> str:
        """What an agent does over MCP: code first, then the manifest, then ask a human."""
        if m["mode"] == "hosted":
            status, out = self.call("/v1/agent/code-bundles", {"bundle": BUNDLE}, agent)
            assert status == 200, out
        extra = {"settings": SETTINGS} if m["mode"] == "hosted" else {}
        status, out = self.call("/v1/agent/manifests", {"manifest": m, **extra}, agent)
        assert status == 200, out
        h = out["hash"]
        status, out = self.call(
            "/v1/agent/enable-requests", {"strategy": m["id"], "manifest": h}, agent
        )
        assert status == 200, out
        # The supervisor's loop makes the strategy's item key the human's approval names.
        self.book.tick()
        return str(h)

    def registration(self, action: str, m: dict[str, Any], **over: Any) -> dict[str, Any]:
        s = self.db.by_id[m["id"]]
        body: dict[str, Any] = {
            "version": 2,
            "type": "strategy_registration",
            "action": action,
            "strategy": m["id"],
            "nonce": hashlib.sha256(json.dumps([action, m, over]).encode()).hexdigest()[:32],
            "expires_at": (NOW + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
        }
        if action == "enable":
            body["manifest"] = m
            body["item_public_key"] = s.item_public_key
        else:
            body["manifest_hash"] = s.approved_hash
        body.update(over)
        return body

    def sign(self, body: dict[str, Any], signer: SoftPasskey | None = None) -> tuple[int, Any]:
        """What the human's console does: sign the registration id and hand it on."""
        rid = body_hash(body)
        assertion = (signer or self.passkey).approve(rid)
        return self.call(
            "/v1/registrations",
            {"registration": {"id": rid, "body": body}, "assertion": assertion},
        )

    def sneak(self, body: dict[str, Any], signer: SoftPasskey | None = None) -> None:
        """A registration row written straight to the item store, past the control API."""
        rid = body_hash(body)
        self.regs.rows.append(
            RegistrationRow(
                len(self.regs.rows) + 1, rid, body, (signer or self.passkey).approve(rid)
            )
        )

    def run(self, sid: str) -> AgentRun | str:
        s = self.db.by_id[sid]
        assert s.approved_hash is not None
        return prepare(
            s.approved_hash,
            s.subaccount,
            SupervisorReads(self.db),
            lambda slot: self.secrets.has_read_key(sid, slot),
        )


@pytest.fixture
def w() -> Iterator[World]:
    db, regs, p = MainDb(), Registrations(), SoftPasskey()
    items = ItemStore(regs)
    secrets = SecretStore(db.secrets, "22" * 32)
    book = StrategyBook(
        db, regs, Used(), lambda sid: "aa" * 32, p.config, lambda: NOW, SupervisorReads(db)
    )
    journal = MemoryJournal()
    drafts = DraftService(db)
    service = ApprovalService(items, None, drafts, OrderQueue(drafts, journal))
    server = serve(service, TOKEN, "127.0.0.1", 0)
    base = f"http://127.0.0.1:{server.server_address[1]}"
    yield World(base, db, regs, items, book, p, secrets, journal)
    server.shutdown()


def put_read_key(w: World, sid: str, slot: str) -> None:
    from arb.supervisor.envelope import ApiKey

    w.secrets.put_read_key(sid, ApiKey("k", "s", "p"), "rid", slot)


def test_hosted_code_runs_only_at_the_hash_a_human_approved(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    # Submitted and asked for: nothing runs, and nothing at all happens without a passkey.
    assert w.book.tick() == {}
    status, requests = w.call("/v1/enable-requests")
    assert status == 200 and requests[0] | {"pos": 0} == {
        "pos": 0,
        "strategy": "Agent-001",
        "manifest": h,
        "requestedBy": "agent-a",
        "requestedAt": "t",
        "live": False,
    }
    assert w.sign(w.registration("enable", m))[0] == 204
    live = w.book.tick()
    assert list(live) == ["Agent-001"] and live["Agent-001"].approved_hash == h
    # Approved, but its read slot has no key yet: it does not start.
    assert w.run("Agent-001") == "waits for read keys: main-read"
    put_read_key(w, "Agent-001", "main-read")
    run = w.run("Agent-001")
    assert isinstance(run, AgentRun)
    assert run.bundle is not None and body_hash(run.bundle) == m["code"]["hash"]
    assert run.settings == SETTINGS


def test_a_changed_row_in_the_database_stops_the_code_from_loading(w: World) -> None:
    m = manifest()
    w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    put_read_key(w, "Agent-001", "main-read")
    w.db.contents[("code_bundle", m["code"]["hash"])]["files"]["strategy.py"] += "import os\n"
    assert w.run("Agent-001") == f"code {m['code']['hash'][:12]} is not stored"


@pytest.mark.parametrize(
    "change",
    [
        "other passkey",
        "manifest never stored",
        "stored row changed",
        "previous names nothing approved",
        "risk file changed since",
        "version 1 for an agent strategy",
        "expired",
    ],
)
def test_the_supervisor_refuses_a_registration_it_cannot_verify(w: World, change: str) -> None:
    m = manifest()
    w.propose(m)
    signer = SoftPasskey() if change == "other passkey" else None
    body = w.registration("enable", m)
    if change == "manifest never stored":
        body = w.registration("enable", manifest(title="Never submitted"))
    if change == "stored row changed":
        w.db.manifests[body_hash(m)].body["limits"]["max_size"] = "100"
    if change == "previous names nothing approved":
        other = manifest(previous="ab" * 32)
        w.db.insert_manifest(body_hash(other), "Agent-001", other, "agent-a")
        body = w.registration("enable", other)
    if change == "risk file changed since":
        other = manifest(risk={"name": "risk.yaml", "hash": "00" * 32})
        w.db.insert_manifest(body_hash(other), "Agent-001", other, "agent-a")
        body = w.registration("enable", other)
    if change == "version 1 for an agent strategy":
        body = {
            "version": 1,
            "type": "strategy_registration",
            "action": "enable",
            "strategy": "Agent-001",
            "subaccount": "sub-agent",
            "item_public_key": "aa" * 32,
            "config_hash": w.db.by_id["Agent-001"].config_hash(),
            "nonce": "0f" * 16,
            "expires_at": "2026-12-08T09:10:00Z",
        }
    if change == "expired":
        body["expires_at"] = "2026-12-08T08:59:00Z"
    w.sneak(body, signer)
    assert w.book.tick() == {}
    assert not w.db.by_id["Agent-001"].enabled


def test_a_new_version_waits_for_approval_while_the_approved_one_keeps_running(w: World) -> None:
    v1 = manifest()
    h1 = w.propose(v1)
    w.sign(w.registration("enable", v1))
    running = {"Agent-001": w.book.tick()["Agent-001"].run_hash()}
    assert running == {"Agent-001": h1}
    # The agent edits its limits: a new version with a new hash, naming the approved one.
    v2 = manifest(limits={**LIMITS, "max_size": "2"}, previous=h1)
    h2 = w.propose(v2)
    assert h2 != h1
    assert plan(w.book.tick(), running) == ([], [])
    status, detail = w.call("/v1/agent/strategies/Agent-001", agent="agent-a")
    assert status == 200 and detail["approvedManifest"] == h1
    assert [(v["hash"], v["approved"]) for v in detail["versions"]] == [(h1, True), (h2, False)]
    # A third version that does not replace the approved one is refused when submitted.
    stray = manifest(title="Another branch", previous="cd" * 32)
    status, out = w.call(
        "/v1/agent/manifests", {"manifest": stray, "settings": SETTINGS}, "agent-a"
    )
    assert status == 400 and "previous" in out["error"]
    # Once the human approves the new version, the child restarts with it.
    assert w.sign(w.registration("enable", v2))[0] == 204
    stops, starts = plan(w.book.tick(), running)
    assert stops == ["Agent-001"] and [s.approved_hash for s in starts] == [h2]


def test_after_a_disable_only_a_version_replacing_the_last_approved_comes_back(
    w: World,
) -> None:
    v1 = manifest(mode="remote")
    h1 = w.propose(v1)
    w.sign(w.registration("enable", v1))
    w.book.tick()
    # A disable must name the live manifest.
    assert w.sign(w.registration("disable", v1, manifest_hash="ab" * 32))[0] == 400
    w.sneak(w.registration("disable", v1, manifest_hash="ab" * 32))
    assert list(w.book.tick()) == ["Agent-001"]
    assert w.sign(w.registration("disable", v1))[0] == 204
    assert w.book.tick() == {}
    assert w.db.by_id["Agent-001"].approved_hash == h1
    # Bringing back the same manifest is fine; a fresh first version is not.
    fresh = manifest(mode="remote", title="Start over")
    status, out = w.call("/v1/agent/manifests", {"manifest": fresh}, "agent-a")
    assert status == 400 and "previous" in out["error"]
    w.sneak(w.registration("enable", fresh))
    assert w.book.tick() == {}
    assert w.sign(w.registration("enable", v1, nonce="12" * 16))[0] == 204
    assert list(w.book.tick()) == ["Agent-001"]


def test_an_agent_sees_and_names_only_its_own_strategies_and_code(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    code = m["code"]["hash"]
    assert w.call("/v1/agent/strategies", agent="agent-b") == (200, [])
    for path in (
        "/v1/agent/strategies/Agent-001",
        f"/v1/agent/manifests/{h}",
        f"/v1/agent/code-bundles/{code}",
        f"/v1/agent/settings/{m['settings_hash']}",
    ):
        assert w.call(path, agent="agent-b")[0] == 404
        assert w.call(path, agent="agent-a")[0] == 200
    # Taking over the strategy's name, or naming code another agent submitted, is refused.
    status, _ = w.call(
        "/v1/agent/manifests",
        {"manifest": manifest(title="Mine now"), "settings": SETTINGS},
        "agent-b",
    )
    assert status == 403
    status, out = w.call(
        "/v1/agent/manifests",
        {"manifest": manifest(id="Agent-002", subaccount="sub-b"), "settings": SETTINGS},
        "agent-b",
    )
    assert status == 400 and "code" in out["error"]
    assert (
        w.call("/v1/agent/enable-requests", {"strategy": "Agent-001", "manifest": h}, "agent-b")[0]
        == 404
    )
    [mine] = w.call("/v1/agent/strategies", agent="agent-a")[1]
    assert mine["id"] == "Agent-001" and mine["agent"] == "agent-a"


def test_agents_and_humans_each_reach_only_their_own_paths(w: World) -> None:
    m = manifest()
    w.propose(m)
    body = w.registration("enable", m)
    rid = body_hash(body)
    payload = {"registration": {"id": rid, "body": body}, "assertion": w.passkey.approve(rid)}
    # An agent cannot relay a decision, a key or an approval, even one a human signed.
    for path in ("/v1/registrations", "/v1/keys", "/v1/approvals", "/v1/strategies"):
        assert w.call(path, payload, agent="agent-a")[0] == 403
    for path in ("/v1/enable-requests", "/v1/items/pending", "/v1/strategies"):
        assert w.call(path, agent="agent-a")[0] == 403
    assert w.call("/v1/agent/strategies")[0] == 400
    assert w.call("/v1/agent/strategies", agent="bad id!")[0] == 400
    assert w.call("/v1/agent/strategies", agent="agent-a", token="x" * 40)[0] == 401
    assert w.regs.rows == []


def test_a_built_in_strategy_name_cannot_be_taken_by_an_agent(w: World) -> None:
    w.db.by_id["SmaStrike-001"] = Strategy(
        "SmaStrike-001", "sma", "arb.runtime.host:OptionSellerHost", "x", {}, None, False, None
    )
    status, _ = w.call(
        "/v1/agent/manifests", {"manifest": manifest(mode="remote", id="SmaStrike-001")}, "agent-a"
    )
    assert status == 403


def test_two_strategies_never_share_a_subaccount(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    w.db.by_id["SmaStrike-001"] = Strategy(
        "SmaStrike-001", "sma", "arb.runtime.host:OptionSellerHost", "x", {}, None, False, None
    )
    aimed = manifest(mode="remote", id="Agent-009", subaccount="sma")
    status, out = w.call("/v1/agent/manifests", {"manifest": aimed}, "agent-a")
    assert status == 400 and "another strategy's" in out["error"]
    m = manifest(mode="remote")
    w.propose(m)
    assert w.sign(w.registration("enable", m))[0] == 204
    w.book.tick()
    other = manifest(mode="remote", id="Agent-002")
    status, out = w.call("/v1/agent/manifests", {"manifest": other}, "agent-b")
    # Refused without naming the strategy: it is another agent's.
    assert status == 400 and "Agent-001" not in out["error"]
    assert "Agent-002" not in w.db.by_id
    # Rows written past the control API: the supervisor refuses from what it holds itself.
    w.db.create_agent_strategy("Agent-002", "sub-agent", "agent-b")
    w.db.insert_manifest(manifest_hash(other), "Agent-002", other, "agent-b")
    w.book.tick()
    w.sneak(w.registration("enable", other))
    live = w.book.tick()
    assert "Agent-002" not in live and w.db.by_id["Agent-002"].approved_hash is None
    assert "subaccount sub-agent belongs to Agent-001" in caplog.text


def test_one_agent_cannot_take_every_name_or_fill_the_database() -> None:
    db = MainDb()
    drafts = DraftService(db, max_strategies=2, max_stored=4)
    server = serve(ApprovalService(FakeTables(), None, drafts), TOKEN, "127.0.0.1", 0)
    w = World(f"http://127.0.0.1:{server.server_address[1]}", db, *[None] * 5)  # type: ignore[arg-type]
    try:
        for n in (1, 2):
            m = manifest(mode="remote", id=f"Agent-00{n}", subaccount=f"sub-{n}")
            assert w.call("/v1/agent/manifests", {"manifest": m}, "agent-a")[0] == 200
        third = manifest(mode="remote", id="Agent-003", subaccount="sub-3")
        status, out = w.call("/v1/agent/manifests", {"manifest": third}, "agent-a")
        assert status == 403 and "AGENT_MAX_STRATEGIES" in out["error"]
        # Another agent is not held back by this one.
        assert w.call("/v1/agent/manifests", {"manifest": third}, "agent-b")[0] == 200
        for title in ("two", "three"):
            again = manifest(mode="remote", id="Agent-001", subaccount="sub-1", title=title)
            assert w.call("/v1/agent/manifests", {"manifest": again}, "agent-a")[0] == 200
        full = manifest(mode="remote", id="Agent-001", subaccount="sub-1", title="four")
        status, out = w.call("/v1/agent/manifests", {"manifest": full}, "agent-a")
        assert status == 403 and "AGENT_MAX_STORED" in out["error"]
        status, out = w.call("/v1/agent/code-bundles", {"bundle": BUNDLE}, "agent-a")
        assert status == 403 and "AGENT_MAX_STORED" in out["error"]
        # Sending what is already stored again costs nothing.
        first = manifest(mode="remote", id="Agent-001", subaccount="sub-1")
        assert w.call("/v1/agent/manifests", {"manifest": first}, "agent-a")[0] == 200
        assert len(db.manifests) == 5
    finally:
        server.shutdown()


@pytest.mark.parametrize(
    ("change", "fragment"),
    [
        ("risk file outside the release", "not in the release"),
        ("risk file with another hash", "another hash"),
        ("settings that do not hash", "settings_hash"),
        ("settings for a remote strategy", "remote"),
        ("hosted without its code", "code"),
        ("not a manifest", "not a manifest"),
    ],
)
def test_a_manifest_the_supervisor_would_refuse_is_refused_when_submitted(
    w: World, change: str, fragment: str
) -> None:
    m, extra = manifest(), {"settings": SETTINGS}
    status, _ = w.call("/v1/agent/code-bundles", {"bundle": BUNDLE}, "agent-a")
    assert status == 200
    if change == "risk file outside the release":
        m["risk"] = {"name": "risk.missing.yaml", "hash": "00" * 32}
    if change == "risk file with another hash":
        m["risk"] = {"name": "risk.pm_updown.yaml", "hash": RISK["hash"]}
    if change == "settings that do not hash":
        extra = {"settings": {"other": 1}}
    if change == "settings for a remote strategy":
        m = manifest(mode="remote")
    if change == "hosted without its code":
        m["code"] = {"hash": "ef" * 32, "entry": "strategy:Strategy"}
    if change == "not a manifest":
        m["limits"] = {}
    status, out = w.call("/v1/agent/manifests", {"manifest": m, **extra}, "agent-a")
    assert status == 400 and fragment in out["error"]
    assert w.db.manifests == {}


def test_keys_go_only_to_the_slots_of_the_approved_manifest(w: World) -> None:
    vector = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["request"]
    m = manifest(id="SmaStrike-002", subaccount="sub-btc-01")
    w.propose(m)
    payload = {"request": vector, "assertion": w.passkey.approve(vector["id"])}
    # The vector's request names the vector's manifest; this strategy has none approved yet.
    assert w.call("/v1/keys", payload)[0] == 400
    w.db.by_id["SmaStrike-002"] = dataclasses.replace(
        w.db.by_id["SmaStrike-002"], approved_hash="ef" * 32
    )
    assert w.call("/v1/keys", payload)[0] == 400
    vector_manifest = json.loads((CONTRACTS / "manifest.json").read_text())["valid"][0]
    stored = vector_manifest["manifest"]
    w.db.insert_manifest(vector_manifest["hash"], "SmaStrike-002", stored, "agent-a")
    w.db.by_id["SmaStrike-002"] = dataclasses.replace(
        w.db.by_id["SmaStrike-002"], approved_hash=vector_manifest["hash"]
    )
    assert w.call("/v1/keys", payload)[0] == 204
    assert sorted((slot, to) for slot, to, _ in w.items.key_rows) == [
        ("main-read", "supervisor"),
        ("main-trade", "signer"),
    ]
    swapped = copy.deepcopy(vector)
    swapped["envelopes"]["main-read"], swapped["envelopes"]["main-trade"] = (
        vector["envelopes"]["main-trade"],
        vector["envelopes"]["main-read"],
    )
    swapped["body"]["envelopes"] = {
        "main-read": vector["body"]["envelopes"]["main-trade"],
        "main-trade": vector["body"]["envelopes"]["main-read"],
    }
    swapped["id"] = body_hash(swapped["body"])
    bad = {"request": swapped, "assertion": w.passkey.approve(swapped["id"])}
    status, out = w.call("/v1/keys", bad)
    assert status == 400 and "wrong recipient" in out["error"]


def test_the_console_shows_which_read_slots_still_wait_for_a_key(w: World) -> None:
    m = manifest()
    w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    assert w.call("/v1/strategies/Agent-001")[1]["readKeys"] == {"main-read": None}
    assert w.call("/v1/agent/strategies/Agent-001", agent="agent-a")[1]["readKeys"] == {
        "main-read": False
    }
    put_read_key(w, "Agent-001", "main-read")
    fingerprint = w.call("/v1/strategies/Agent-001")[1]["readKeys"]["main-read"]
    assert isinstance(fingerprint, str) and len(fingerprint) == 12
    # An agent learns only that the slot is filled, nothing derived from the key.
    assert w.call("/v1/agent/strategies/Agent-001", agent="agent-a")[1]["readKeys"] == {
        "main-read": True
    }


def test_a_human_reads_the_risk_file_a_manifest_names_and_nothing_else(w: World) -> None:
    status, out = w.call("/v1/risk-files/risk.yaml")
    assert status == 200
    data = (CONFIG_DIR / "risk.yaml").read_bytes()
    # The text is the file's own bytes, so the console can hash it against the manifest.
    assert out == {"name": "risk.yaml", "hash": RISK["hash"], "text": data.decode()}
    assert hashlib.sha256(out["text"].encode()).hexdigest() == manifest()["risk"]["hash"]
    for name in ("risk.none.yaml", "strategy.collar.yaml", "..%2Frisk.yaml", "risk.yaml%2F.."):
        assert w.call(f"/v1/risk-files/{name}")[0] == 404
    assert w.call("/v1/risk-files/risk.yaml", agent="agent-a")[0] == 403
    assert w.call("/v1/agent/risk-files/risk.yaml", agent="agent-a")[0] == 404
    assert (CONFIG_DIR / "risk.yaml").read_bytes() == data


# The supervisor's key intake for version 2 requests --------------------------------------

V2 = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["request"]
V1_KEYS = json.loads((CONTRACTS / "key_intake.json").read_text())["private_keys_pkcs8"]
VECTOR_MANIFEST = json.loads((CONTRACTS / "manifest.json").read_text())["valid"][0]["manifest"]
INTAKE_NOW = datetime(2026, 12, 9, 9, 0, tzinfo=UTC)


def intake(manifest_of: Any) -> tuple[ReadKeyIntake, MemoryRequests, SecretStore, SoftPasskey]:
    p, tables, requests = SoftPasskey(), MemorySecrets(), MemoryRequests()
    store = SecretStore(tables, "22" * 32)
    reader = ReadKeyIntake(
        requests,
        store,
        tables,
        intake_key(V1_KEYS["supervisor"]),
        p.config,
        lambda _: None,
        lambda: INTAKE_NOW,
        manifest_of,
    )
    return reader, requests, store, p


def v2_row(p: SoftPasskey, slot: str = "main-read", pos: int = 1) -> KeyRequestRow:
    return KeyRequestRow(
        pos, V2["id"], slot, V2["body"], V2["envelopes"][slot], p.approve(V2["id"])
    )


def test_the_supervisor_stores_a_read_key_for_a_read_slot_of_the_approved_manifest() -> None:
    reader, requests, store, p = intake({"SmaStrike-002": VECTOR_MANIFEST}.get)
    requests.items.append(v2_row(p))
    assert reader.tick() == ["SmaStrike-002"]
    key = store.read_key("SmaStrike-002", "main-read")
    assert key is not None and key.secret == "test-secret"
    # Not under the version 1 name: a version 1 child would never be handed it.
    assert store.read_key("SmaStrike-002") is None
    requests.items.append(v2_row(p, pos=2))
    assert reader.tick() == []


@pytest.mark.parametrize(
    "change", ["no approved manifest", "another manifest", "trade slot", "unsigned"]
)
def test_the_supervisor_refuses_a_read_key_outside_the_approved_manifest(change: str) -> None:
    approved: dict[str, Any] = {"SmaStrike-002": VECTOR_MANIFEST}
    if change == "no approved manifest":
        approved = {}
    if change == "another manifest":
        approved = {"SmaStrike-002": {**VECTOR_MANIFEST, "title": "Changed"}}
    reader, requests, store, p = intake(approved.get)
    row = v2_row(p, "main-trade" if change == "trade slot" else "main-read")
    if change == "unsigned":
        row = dataclasses.replace(row, assertion=p.approve("cd" * 32))
    requests.items.append(row)
    assert reader.tick() == []
    assert requests.items == []
    assert store.read_key("SmaStrike-002", "main-read") is None


# Remote strategies: order requests ------------------------------------------------------------

PUT = contract(utc(2026, 11, 13), 90000, OptionKind.PUT)
SYMBOL = PUT.instrument_id.removesuffix(".OKX")


def order_request(request_id: str, price: str = "0.0155", sid: str = "Agent-001") -> dict[str, Any]:
    return {
        "version": 1,
        "type": "order_request",
        "strategy": sid,
        "request_id": request_id,
        "action": {
            "kind": "open",
            "order": {"instrument": SYMBOL, "side": "sell", "size": "1", "price": price},
        },
    }


# The fake risk file allows one open a day; two let the price rule show.
OPEN_TWICE = dataclasses.replace(FAKE_LIMITS, max_open_cycles_per_day=2)


def remote_host(w: World, m: dict[str, Any]) -> tuple[OrderDesk, FakeWorld]:
    """What `arb.hosted.remote` builds: the strategy's gate and router over the venue."""
    venue = FakeWorld(now=NOW)
    venue.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    venue.touch(NOW)
    store = MemoryStore()
    router = OrderRouter(
        RiskGate(OPEN_TWICE, venue, store, lambda: True), venue, store, RecordingEvents(), False
    )

    def lookup(symbol: str):  # type: ignore[no-untyped-def]
        found = venue.contract(f"{symbol}.OKX")
        return None if found is None else dataclasses.replace(found, instrument_id=symbol)

    desk = OrderDesk(m, router, lookup, "OKX", lambda: NOW, w.journal, "remote", NoItems())
    return desk, venue


def test_an_agent_queues_orders_for_its_remote_strategy_and_reads_what_became_of_them(
    w: World,
) -> None:
    m = manifest(mode="remote")
    w.propose(m)
    queue = "/v1/agent/order-requests"
    status, out = w.call(queue, {"request": order_request("open-0001")}, "agent-a")
    assert status == 403 and "not live" in out["error"]
    assert w.sign(w.registration("enable", m))[0] == 204
    w.book.tick()
    status, out = w.call(queue, {"request": order_request("open-0001")}, "agent-a")
    assert status == 200 and out["status"] == "queued"
    # Sent again it is queued once; another agent learns nothing of the strategy.
    assert w.call(queue, {"request": order_request("open-0001")}, "agent-a")[1] == out
    assert w.call(queue, {"request": order_request("open-0001")}, "agent-b")[0] == 404
    assert (
        w.call(queue, {"request": order_request("open-0002", price="0.005")}, "agent-a")[0] == 200
    )
    desk, venue = remote_host(w, m)
    assert take_queued(desk, "Agent-001") == 2
    assert take_queued(desk, "Agent-001") == 0
    [(order_id, intent)] = venue.submitted
    assert intent.limit_price == Decimal("0.0155")
    # The human undid the approval during the hold; the signer's receipts say so.
    desk.follow({order_id: ItemState("voided", statuses=["accepted", "voided"])})
    status, placed = w.call("/v1/agent/order-requests/Agent-001/open-0001", agent="agent-a")
    assert status == 200 and placed["status"] == "voided"
    assert [e["status"] for e in placed["events"]] == [
        "placing",
        "submitted",
        "accepted",
        "voided",
    ]
    status, refused = w.call("/v1/agent/order-requests/Agent-001/open-0002", agent="agent-a")
    assert refused["status"] == "refused"
    assert refused["events"][-1]["detail"].startswith("risk gate: price")
    status, seen = w.call("/v1/order-requests/Agent-001")
    assert status == 200 and [r["request_id"] for r in seen] == ["open-0002", "open-0001"]
    assert w.call("/v1/agent/order-requests/Agent-001", agent="agent-b")[0] == 404


def test_only_an_approved_remote_strategy_takes_order_requests(w: World) -> None:
    hosted = manifest()
    w.propose(hosted)
    assert w.sign(w.registration("enable", hosted))[0] == 204
    w.book.tick()
    status, out = w.call(
        "/v1/agent/order-requests", {"request": order_request("open-0003")}, "agent-a"
    )
    assert status == 403 and "hosted" in out["error"]
    bad = {**order_request("open-0004"), "slot": "main-read"}
    remote = manifest(mode="remote", id="Agent-002", subaccount="sub-2")
    w.propose(remote)
    assert w.sign(w.registration("enable", remote))[0] == 204
    w.book.tick()
    bad["strategy"] = "Agent-002"
    status, out = w.call("/v1/agent/order-requests", {"request": bad}, "agent-a")
    assert status == 400 and "not a trade slot" in out["error"]
    status, out = w.call("/v1/agent/order-requests", {"request": {"request": 1}}, "agent-a")
    assert status == 400
    assert w.journal.requests == {}
