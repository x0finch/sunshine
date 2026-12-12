"""An agent proposes a strategy through the console; only a human's passkey makes it real.

The console checks what an agent submits and writes it to the databases itself (its checks
are tested in `apps/web`). These drive the supervisor's strategy book and key intake as its
loop does, over the rows the console writes, and a remote strategy's host as it takes the
console's order requests up from the item store.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.config import CONFIG_DIR
from arb.core.types import OptionKind
from arb.hosted.desk import OrderDesk
from arb.hosted.requests import Waiting, take_up
from arb.hosted.warden import VenueIds
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient
from arb.items.codec import GENESIS, body_hash, seal
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from arb.supervisor.agents import AgentRun, prepare
from arb.supervisor.envelope import intake_key
from arb.supervisor.intake import KeyRequestRow, ReadKeyIntake
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import Decisions, RegistrationRow, Strategy, StrategyBook, plan
from tests.fakes import LIMITS as FAKE_LIMITS
from tests.fakes import (
    RECEIPT_KEY,
    FakeWorld,
    MemoryItemTables,
    RecordingEvents,
    contract,
    quote,
    utc,
)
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
        "subaccount_uid": "448821",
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


@dataclass
class StoredManifest:
    strategy: str
    body: dict[str, Any]
    submitted_by: str


class MainDb:
    """The main database: the strategy list and the append-only agent tables."""

    def __init__(self) -> None:
        self.by_id: dict[str, Strategy] = {}
        self.manifests: dict[str, StoredManifest] = {}
        self.contents: dict[tuple[str, str], dict[str, Any]] = {}
        self.secrets = MemorySecrets()

    # What the console writes, after its own checks
    def create_agent_strategy(self, strategy: str, subaccount: str, agent: str) -> None:
        self.by_id.setdefault(
            strategy,
            Strategy(strategy, subaccount, "agent", "agent", {}, None, False, None, "agent", agent),
        )

    def insert_manifest(
        self, hash_: str, strategy: str, body: Mapping[str, Any], agent: str
    ) -> None:
        self.manifests.setdefault(hash_, StoredManifest(strategy, copy.deepcopy(dict(body)), agent))

    def insert_content(self, kind: str, hash_: str, body: Mapping[str, Any]) -> None:
        self.contents.setdefault((kind, hash_), copy.deepcopy(dict(body)))

    # The supervisor's view (StrategyTables)
    def rows(self) -> list[Strategy]:
        return list(self.by_id.values())

    def set_public_key(self, sid: str, public_key: str) -> None:
        self.by_id[sid] = dataclasses.replace(self.by_id[sid], item_public_key=public_key)

    def set_enabled(
        self,
        sid: str,
        enabled: bool,
        approved_hash: str | None,
        registration: str | None,
        env: str | None = None,
    ) -> None:
        current = self.by_id[sid]
        self.by_id[sid] = dataclasses.replace(
            current,
            enabled=enabled,
            approved_hash=approved_hash,
            approved_registration=registration or current.approved_registration,
            env=env or current.env,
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


class SignerReceipts:
    """The signer's receipt chain in the item store, as the supervisor reads it."""

    def __init__(self) -> None:
        self.chain: list[dict[str, Any]] = []

    def decide(self, registration: str, strategy: str, status: str, **extra: str) -> None:
        body = {
            "version": 1,
            "type": "receipt",
            "seq": len(self.chain),
            "prev": self.chain[-1]["id"] if self.chain else GENESIS,
            "ts": "2026-12-08T09:00:00Z",
            "status": status,
            "registration": registration,
            "strategy": strategy,
            **extra,
        }
        self.chain.append(seal(body, RECEIPT_KEY))

    def after(self, seq: int) -> list[dict[str, Any]]:
        return [copy.deepcopy(r) for r in self.chain if r["body"]["seq"] > seq]


def book_of(
    db: MainDb,
    regs: Registrations,
    p: SoftPasskey,
    receipts: SignerReceipts,
    alerts: list[str] | None = None,
) -> StrategyBook:
    """The supervisor's strategy list, as a fresh start of the supervisor builds it."""
    return StrategyBook(
        db,
        regs,
        Used(),
        lambda sid: "aa" * 32,
        p.config,
        lambda: NOW,
        SupervisorReads(db),
        Decisions(
            receipts, RECEIPT_KEY.public_key(), (alerts if alerts is not None else []).append
        ),
    )


@dataclasses.dataclass
class World:
    db: MainDb
    regs: Registrations
    book: StrategyBook
    passkey: SoftPasskey
    secrets: SecretStore
    receipts: SignerReceipts

    def propose(self, m: dict[str, Any], agent: str = "agent-a") -> str:
        """The rows the console writes for an agent's code, settings and manifest."""
        if m["mode"] == "hosted":
            self.db.insert_content("code_bundle", body_hash(BUNDLE), BUNDLE)
            self.db.insert_content("settings", body_hash(SETTINGS), SETTINGS)
        h = body_hash(m)
        self.db.create_agent_strategy(m["id"], m["subaccount"], agent)
        self.db.insert_manifest(h, m["id"], m, agent)
        # The supervisor's loop makes the strategy's item key the human's approval names.
        self.book.tick()
        return h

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
            body["env"] = "demo"
            body["manifest"] = m
            body["item_public_key"] = s.item_public_key
        else:
            body["manifest_hash"] = s.approved_hash
        body.update(over)
        return body

    def sign(
        self,
        body: dict[str, Any],
        signer: SoftPasskey | None = None,
        decision: str | None = "applied",
    ) -> str:
        """A human's decision, as the console writes it to the item store, and the signer's
        receipt on it (`decision`; None while it has decided nothing). The console's own
        checks are not here: the supervisor verifies every row by itself."""
        rid = body_hash(body)
        self.regs.rows.append(
            RegistrationRow(
                len(self.regs.rows) + 1, rid, body, (signer or self.passkey).approve(rid)
            )
        )
        if decision is not None:
            self.receipts.decide(rid, body["strategy"], decision)
        return rid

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
def w() -> World:
    db, regs, p, receipts = MainDb(), Registrations(), SoftPasskey(), SignerReceipts()
    secrets = SecretStore(db.secrets, "22" * 32)
    return World(db, regs, book_of(db, regs, p, receipts), p, secrets, receipts)


def put_read_key(w: World, sid: str, slot: str) -> None:
    from arb.supervisor.envelope import ApiKey

    w.secrets.put_read_key(sid, ApiKey("k", "s", "p"), "rid", slot, "demo")


def test_hosted_code_runs_only_at_the_hash_a_human_approved(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    # Submitted and asked for: nothing runs, and nothing at all happens without a passkey.
    assert w.book.tick() == {}
    w.sign(w.registration("enable", m))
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
            "config_hash": "ab" * 32,
            "nonce": "0f" * 16,
            "expires_at": "2026-12-08T09:10:00Z",
        }
    if change == "expired":
        body["expires_at"] = "2026-12-08T08:59:00Z"
    w.sign(body, signer)
    assert w.book.tick() == {}
    assert not w.db.by_id["Agent-001"].enabled


def test_a_new_version_waits_for_approval_while_the_approved_one_keeps_running(w: World) -> None:
    v1 = manifest()
    h1 = w.propose(v1)
    w.sign(w.registration("enable", v1))
    running = {"Agent-001": w.book.tick()["Agent-001"].run_hash()}
    assert running == {"Agent-001": f"{h1}@demo"}
    # The agent edits its limits: a new version with a new hash, naming the approved one.
    v2 = manifest(limits={**LIMITS, "max_size": "2"}, previous=h1)
    h2 = w.propose(v2)
    assert h2 != h1
    assert plan(w.book.tick(), running) == ([], [])
    assert w.db.by_id["Agent-001"].approved_hash == h1
    # A third version that does not replace the approved one is never put live.
    stray = manifest(title="Another branch", previous="cd" * 32)
    w.propose(stray)
    w.sign(w.registration("enable", stray))
    assert plan(w.book.tick(), running) == ([], [])
    # Once the human approves the new version, the child restarts with it.
    w.sign(w.registration("enable", v2))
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
    w.sign(w.registration("disable", v1, manifest_hash="ab" * 32))
    assert list(w.book.tick()) == ["Agent-001"]
    w.sign(w.registration("disable", v1))
    assert w.book.tick() == {}
    assert w.db.by_id["Agent-001"].approved_hash == h1
    # Bringing back the same manifest is fine; a fresh first version is not.
    fresh = manifest(mode="remote", title="Start over")
    w.propose(fresh)
    w.sign(w.registration("enable", fresh))
    assert w.book.tick() == {}
    w.sign(w.registration("enable", v1, nonce="12" * 16))
    assert list(w.book.tick()) == ["Agent-001"]


@pytest.mark.parametrize("decision", ["undone", "refused"])
def test_an_enable_the_signer_undid_or_refused_stops_the_strategy_and_its_read_key(
    w: World, decision: str
) -> None:
    m = manifest()
    h = w.propose(m)
    rid = w.sign(w.registration("enable", m), decision="held")
    running = {"Agent-001": f"{h}@demo"}
    # In its hold the strategy runs, with its read key.
    assert plan(w.book.tick(), running) == ([], [])
    w.receipts.decide(rid, "Agent-001", decision, detail="undone in Telegram")
    stops, starts = plan(w.book.tick(), running)
    assert (stops, starts) == (["Agent-001"], [])
    # A restarted supervisor reads the same answer from the same receipts.
    assert book_of(w.db, w.regs, w.passkey, w.receipts).tick() == {}


@pytest.mark.parametrize(
    "later",
    [
        "an enable of another version, signed by a passkey the supervisor does not know",
        "a disable that names a manifest that is not live",
        "an expired disable",
    ],
)
def test_an_undone_enable_stays_stopped_whatever_row_the_supervisor_refuses_after_it(
    w: World, later: str
) -> None:
    # Review of batch 1: the console's database account can write any registration row; only
    # one the supervisor itself applies may change whether the strategy runs.
    m = manifest()
    h = w.propose(m)
    rid = w.sign(w.registration("enable", m), decision="undone")
    assert w.book.tick() == {}
    if later.startswith("an enable"):
        other = manifest(title="Another version", previous=h)
        w.propose(other)
        w.sign(w.registration("enable", other), signer=SoftPasskey(), decision="refused")
    elif later.startswith("a disable"):
        w.sign(w.registration("disable", m, manifest_hash="ab" * 32), decision=None)
    else:
        w.sign(w.registration("disable", m, expires_at="2026-12-08T08:00:00Z"), decision=None)
    assert w.book.tick() == {}
    assert book_of(w.db, w.regs, w.passkey, w.receipts).tick() == {}
    assert w.db.by_id["Agent-001"].approved_registration == rid
    # A human's new enable of the same version, applied by the supervisor, runs it again.
    w.sign(w.registration("enable", m, nonce="34" * 16), decision="applied")
    assert list(w.book.tick()) == ["Agent-001"]


def test_an_enable_the_signer_applied_runs_and_a_restart_reads_the_same(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    rid = w.sign(w.registration("enable", m), decision=None)
    # Applied by the supervisor, but nothing decided by the signer: nothing runs yet.
    assert w.book.tick() == {}
    assert w.db.by_id["Agent-001"].approved_hash == h
    w.receipts.decide(rid, "Agent-001", "held", hold_ends="2026-12-08T09:00:10Z")
    w.receipts.decide(rid, "Agent-001", "applied")
    assert list(w.book.tick()) == ["Agent-001"]
    assert list(book_of(w.db, w.regs, w.passkey, w.receipts).tick()) == ["Agent-001"]


def test_a_receipt_that_does_not_verify_runs_nothing_and_is_told_once(w: World) -> None:
    alerts: list[str] = []
    w.book = book_of(w.db, w.regs, w.passkey, w.receipts, alerts)
    m = manifest()
    w.propose(m)
    rid = w.sign(w.registration("enable", m))
    assert list(w.book.tick()) == ["Agent-001"]
    assert alerts == []
    forged = Ed25519PrivateKey.generate()
    body = {**w.receipts.chain[-1]["body"], "seq": len(w.receipts.chain), "status": "applied"}
    body["prev"] = w.receipts.chain[-1]["id"]
    w.receipts.chain.append(seal({**body, "registration": rid}, forged))
    assert w.book.tick() == {}
    assert w.book.tick() == {}
    assert len(alerts) == 1 and "回执链" in alerts[0] and f"receipt {body['seq']}" in alerts[0]


def test_two_strategies_never_share_a_subaccount(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    # A retired version 1 row can never run again, so it holds no subaccount.
    w.db.by_id["SmaStrike-001"] = Strategy(
        "SmaStrike-001", "sma", "arb.runtime.host:OptionSellerHost", "x", {}, None, False, None
    )
    seller = manifest(id="SmaStrike-002", subaccount="sma", subaccount_uid="448801")
    w.propose(seller, "human:u1")
    w.sign(w.registration("enable", seller))
    assert "SmaStrike-002" in w.book.tick()
    m = manifest(mode="remote")
    w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    # Rows the console would have refused: the supervisor refuses from what it holds itself.
    other = manifest(mode="remote", id="Agent-002")
    w.propose(other, "agent-b")
    w.sign(w.registration("enable", other))
    live = w.book.tick()
    assert "Agent-002" not in live and w.db.by_id["Agent-002"].approved_hash is None
    assert "subaccount sub-agent belongs to Agent-001" in caplog.text


def test_two_strategies_never_share_a_subaccount_uid_whatever_their_names(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    first = manifest(mode="remote")
    w.propose(first)
    w.sign(w.registration("enable", first))
    assert "Agent-001" in w.book.tick()
    # Another name on the same account: refused live, and refused once the first is off.
    other = manifest(mode="remote", id="Agent-002", subaccount="sub-other")
    w.propose(other, "agent-b")
    w.sign(w.registration("enable", other))
    assert "Agent-002" not in w.book.tick()
    w.sign(w.registration("disable", first, manifest_hash=body_hash(first)))
    w.book.tick()
    w.sign(w.registration("enable", other, nonce="56" * 16))
    assert w.book.tick() == {} and w.db.by_id["Agent-002"].approved_hash is None
    assert caplog.text.count("refused: subaccount uid 448821 belongs to Agent-001") == 2
    # On an account of its own it is taken.
    own = manifest(mode="remote", id="Agent-003", subaccount="sub-own", subaccount_uid="448831")
    w.propose(own, "agent-b")
    w.sign(w.registration("enable", own))
    assert "Agent-003" in w.book.tick()


def test_a_new_version_keeps_the_strategy_on_its_subaccount_uid(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    m = manifest(mode="remote")
    h = w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    moved = manifest(mode="remote", subaccount_uid="448899", previous=h)
    w.propose(moved)
    w.sign(w.registration("enable", moved))
    w.book.tick()
    assert w.db.by_id["Agent-001"].approved_hash == h
    assert "Agent-001 trades in subaccount uid 448821; a new subaccount is a new strategy" in (
        caplog.text
    )


def test_an_approved_manifest_that_cannot_be_read_holds_every_uid(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    first = manifest(mode="remote")
    h = w.propose(first)
    w.sign(w.registration("enable", first))
    w.book.tick()
    # The row under the approved hash no longer hashes to it: its uid is unknown.
    w.db.manifests[h].body = {**first, "subaccount_uid": "448899"}
    other = manifest(mode="remote", id="Agent-002", subaccount="sub-other", subaccount_uid="448831")
    w.propose(other, "agent-b")
    w.sign(w.registration("enable", other))
    assert "Agent-002" not in w.book.tick()
    assert "the manifest approved for Agent-001 cannot be read" in caplog.text


# The supervisor's key intake for version 2 requests --------------------------------------

V2 = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["request"]
INTAKE_KEYS = json.loads((CONTRACTS / "key_intake.v2.json").read_text())["private_keys_pkcs8"]
VECTOR_MANIFEST = json.loads((CONTRACTS / "manifest.json").read_text())["valid"][0]["manifest"]
INTAKE_NOW = datetime(2026, 12, 9, 9, 0, tzinfo=UTC)


class Venue:
    """What OKX says of a key (`/api/v5/account/config`); None when it does not answer."""

    def __init__(self, perm: str | None = "read_only", uid: str | None = None) -> None:
        self.perm = perm
        # The account the key belongs to: by default the vector manifest's subaccount.
        self.uid = VECTOR_MANIFEST["subaccount_uid"] if uid is None else uid
        self.asked: list[str] = []

    def config(self, key: Any) -> dict[str, str] | None:
        self.asked.append(key.fingerprint())
        if self.perm is None:
            return None
        return {"perm": self.perm, "ip": "", "uid": self.uid, "mainUid": "448800"}


class Refused:
    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str, str]] = []
        self.alerts: list[str] = []

    def add(self, strategy: str, slot: str, request_id: str, reason: str) -> None:
        self.rows.append((strategy, slot, request_id, reason))


def intake(
    manifest_of: Any,
    now: datetime = INTAKE_NOW,
    venue: Venue | None = None,
    refused: Refused | None = None,
) -> tuple[ReadKeyIntake, MemoryRequests, SecretStore, SoftPasskey]:
    p, tables, requests = SoftPasskey(), MemorySecrets(), MemoryRequests()
    store = SecretStore(tables, "22" * 32)
    refused = refused or Refused()
    reader = ReadKeyIntake(
        requests,
        store,
        tables,
        intake_key(INTAKE_KEYS["supervisor"]),
        p.config,
        manifest_of,
        lambda: now,
        (venue or Venue()).config,
        refused,
        refused.alerts.append,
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
    requests.items.append(v2_row(p, pos=2))
    assert reader.tick() == []


@pytest.mark.parametrize(
    "change",
    [
        "no approved manifest",
        "another manifest",
        "trade slot",
        "unsigned",
        "expired",
        "another subaccount",
        "version 1",
    ],
)
def test_the_supervisor_refuses_a_read_key_outside_the_approved_manifest(change: str) -> None:
    approved: dict[str, Any] = {"SmaStrike-002": VECTOR_MANIFEST}
    if change == "no approved manifest":
        approved = {}
    if change == "another manifest":
        approved = {"SmaStrike-002": {**VECTOR_MANIFEST, "title": "Changed"}}
    later = INTAKE_NOW + timedelta(days=1) if change == "expired" else INTAKE_NOW
    reader, requests, store, p = intake(approved.get, later)
    row = v2_row(p, "main-trade" if change == "trade slot" else "main-read")
    if change == "unsigned":
        row = dataclasses.replace(row, assertion=p.approve("cd" * 32))
    if change in ("another subaccount", "version 1"):
        # Signed by the passkey as it stands: only what it says is wrong.
        body = {**row.body, "subaccount": "other"}
        if change == "version 1":
            body = {**row.body, "version": 1}
        rid = body_hash(body)
        row = dataclasses.replace(row, id=rid, body=body, assertion=p.approve(rid))
    requests.items.append(row)
    assert reader.tick() == []
    assert requests.items == []
    assert store.read_key("SmaStrike-002", "main-read") is None


@pytest.mark.parametrize(
    ("perm", "reason"),
    [
        ("read_only,trade", "the key can trade"),
        ("read_only,withdraw", "the key can withdraw"),
        ("", "the key is not read-only"),
        (None, "OKX did not answer the key check"),
        ("uid:999999", "the key is not of the manifest's subaccount (uid)"),
        ("uid:448800", "the key is a main account's key"),
    ],
)
def test_a_read_key_the_venue_does_not_call_read_only_is_refused_and_the_human_told_why(
    perm: str | None, reason: str
) -> None:
    # "uid:<n>": a read-only key of the account the venue reports as <n>.
    venue = Venue("read_only", perm[4:]) if perm and perm.startswith("uid:") else Venue(perm)
    refused = Refused()
    reader, requests, store, p = intake(
        {"SmaStrike-002": VECTOR_MANIFEST}.get, venue=venue, refused=refused
    )
    requests.items.append(v2_row(p))
    assert reader.tick() == []
    assert store.read_key("SmaStrike-002", "main-read") is None
    assert venue.asked, "the venue was asked about the key"
    assert refused.rows == [("SmaStrike-002", "main-read", V2["id"], reason)]
    assert len(refused.alerts) == 1 and reason in refused.alerts[0]
    assert "test-secret" not in refused.alerts[0] and "test-secret" not in reason


def test_a_read_key_refused_while_the_venue_was_silent_is_stored_on_a_later_attempt() -> None:
    venue = Venue(None)
    reader, requests, store, p = intake({"SmaStrike-002": VECTOR_MANIFEST}.get, venue=venue)
    requests.items.append(v2_row(p))
    assert reader.tick() == []
    venue.perm = "read_only"
    requests.items.append(v2_row(p, pos=2))
    assert reader.tick() == ["SmaStrike-002"]
    assert store.read_key("SmaStrike-002", "main-read") is not None


# Remote strategies: order requests ------------------------------------------------------------
# What `arb.hosted.remote` runs as it takes the console's requests up from the item store: its
# gate, router and item key over a fake venue and item store.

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
HOST_ITEM_KEY = Ed25519PrivateKey.generate()


@dataclass
class Asked:
    body: dict[str, Any]
    age_secs: float = 0.0
    outcome: str | None = None
    detail: str | None = None


class RequestRows:
    """`order_requests` as the strategy's host sees it, beside the item store's items. The
    time a request may wait is the item store's `order_request_ttl()`."""

    TTL_SECS = 15.0

    def __init__(self, items: MemoryItemTables, strategy: str = "Agent-001") -> None:
        self.rows: dict[str, Asked] = {}
        self._items = items
        self._strategy = strategy
        self.down = False

    def ask(self, body: dict[str, Any], age_secs: float = 0.0) -> None:
        self.rows.setdefault(body["request_id"], Asked(body, age_secs))

    def waiting(self) -> list[Waiting]:
        if self.down:
            raise ConnectionError("item store is down")
        written = {i["body"].get("request_id") for i, s, _ in self._items.items}
        return [
            Waiting(rid, a.body, a.age_secs >= self.TTL_SECS)
            for rid, a in self.rows.items()
            if a.outcome is None and rid not in written
        ]

    def decide(self, request_id: str, outcome: str, detail: str | None) -> None:
        row = self.rows[request_id]
        assert row.outcome is None, "decided once"
        row.outcome, row.detail = outcome, detail


class RemoteHost:
    """One run of a remote strategy's host process; a restart is another over the same store."""

    def __init__(self, m: dict[str, Any], tables: MemoryItemTables, venue: FakeWorld) -> None:
        client = ItemClient(
            tables,
            m["id"],
            HOST_ITEM_KEY,
            RECEIPT_KEY.public_key(),
            "demo",
            m["subaccount"],
            now=lambda: NOW,
            slot="main-trade",
        )
        self.broker = SignerBroker(client)
        self.store = MemoryStore()
        self.judged = 0
        gate = RiskGate(OPEN_TWICE, venue, self.store, lambda: True)
        router = OrderRouter(
            gate, VenueIds(self.broker, "OKX"), self.store, RecordingEvents(), False
        )

        def lookup(symbol: str):  # type: ignore[no-untyped-def]
            found = venue.contract(f"{symbol}.OKX")
            return None if found is None else dataclasses.replace(found, instrument_id=symbol)

        self.desk = OrderDesk(m, router, lookup, "OKX", lambda: NOW, self.broker)

    def round(self, rows: RequestRows) -> list[tuple[str, str]]:
        def handle(body: Any):  # type: ignore[no-untyped-def]
            self.judged += 1
            return self.desk.handle(body)

        return [(o.request_id, o.status) for o in take_up(rows, handle)]


@pytest.fixture
def venue() -> FakeWorld:
    v = FakeWorld(now=NOW)
    v.add(quote(PUT, "-0.2", bid="0.0150", ask="0.0160"))
    v.touch(NOW)
    return v


REMOTE = manifest(mode="remote")


def test_a_request_the_console_wrote_becomes_the_item_its_host_signs_and_only_once(
    venue: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0001"))
    assert host.round(rows) == [("open-0001", "submitted")]
    [(item, _, _)] = tables.items
    assert (item["body"]["request_id"], item["body"]["action"]["order"]["price"]) == (
        "open-0001",
        "0.0155",
    )
    # The item answers for the request from now on: the host does not take it up again.
    assert host.round(rows) == []
    assert rows.rows["open-0001"].outcome is None and len(tables.items) == 1


def test_a_refused_request_carries_the_gates_reason_and_becomes_no_item(
    venue: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0002", price="0.005"))
    assert host.round(rows) == [("open-0002", "refused")]
    refused = rows.rows["open-0002"]
    assert refused.outcome == "refused" and (refused.detail or "").startswith("risk gate: price")
    assert tables.items == []
    assert [(rule, outcome) for _, rule, _, outcome in host.store.risk_events] == [
        ("price", "rejected")
    ]
    # Decided once: even when the market would allow the price now, it is not judged again.
    venue.add(quote(PUT, "-0.2", bid="0.0045", ask="0.0055"))
    venue.touch(NOW)
    assert host.round(rows) == [] and host.judged == 1


def test_a_request_its_host_did_not_take_up_in_time_expires_and_is_never_judged(
    venue: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    # The host was not running while the request waited.
    rows.ask(order_request("open-0001"), age_secs=RequestRows.TTL_SECS)
    rows.ask(order_request("open-0002"), age_secs=RequestRows.TTL_SECS - 1)
    host = RemoteHost(REMOTE, tables, venue)
    assert host.round(rows) == [("open-0001", "expired"), ("open-0002", "submitted")]
    assert rows.rows["open-0001"].outcome == "expired" and host.judged == 1
    assert [i["body"]["request_id"] for i, _, _ in tables.items] == ["open-0002"]


def test_while_the_item_store_is_away_nothing_is_decided_and_a_later_round_places_once(
    venue: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0001"))
    rows.down = True
    assert host.round(rows) == []
    rows.down = False
    tables.down = True
    assert host.round(rows) == [("open-0001", "retry")]
    assert rows.rows["open-0001"].outcome is None and tables.items == []
    tables.down = False
    # The write goes through but its reply is lost: the next round finds it, places nothing.
    tables.lose_reply = True
    assert host.round(rows) == [("open-0001", "retry")]
    restarted = RemoteHost(REMOTE, tables, venue)
    assert restarted.round(rows) == []
    assert [i["body"]["request_id"] for i, _, _ in tables.items] == ["open-0001"]
    assert rows.rows["open-0001"].outcome is None


def test_a_host_refuses_a_request_for_another_strategy_or_slot(venue: FakeWorld) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0003", sid="Agent-002"))
    rows.ask({**order_request("open-0004"), "slot": "main-read"})
    assert host.round(rows) == [("open-0003", "refused"), ("open-0004", "refused")]
    assert "Agent-001" in (rows.rows["open-0003"].detail or "")
    assert "slot main-trade" in (rows.rows["open-0004"].detail or "")
    assert tables.items == []
