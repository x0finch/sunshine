"""An agent proposes a strategy through the console; only a human's passkey makes it real.

The console checks what an agent submits and writes it to the databases itself (its checks
are tested in `apps/web`). These drive the supervisor's strategy book as its loop does, over
the rows the console writes, and a remote strategy's host as it takes the console's order
requests up from the item store.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.hosted.desk import OrderDesk
from arb.hosted.requests import Waiting, take_up
from arb.hosted.router import OrderRouter
from arb.hosted.warden import VenueIds
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient
from arb.items.codec import GENESIS, body_hash, seal
from arb.store.memory import MemoryStore
from arb.supervisor.agents import AgentRun, prepare
from arb.supervisor.library import NO_ANSWER
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import Decisions, RegistrationRow, Strategy, StrategyBook
from tests.fakes import (
    RECEIPT_KEY,
    FakeWorld,
    MemoryItemTables,
    OptionKind,
    RecordingEvents,
    contract,
    quote,
    utc,
)
from tests.test_strategies import Registrations, Used
from tests.test_supervisor import NOW, MemorySecrets, SoftPasskey

SETTINGS = {"watch_strikes_per_side": 3}
BUNDLE = {
    "version": 1,
    "type": "code_bundle",
    "files": {
        "strategy.py": "class Strategy:\n    pass\n",
        "settings.json": json.dumps(SETTINGS),
    },
}
TRADE_KEY, READ_KEY = "ab" * 32, "cd" * 32
UID = "448821"


def manifest(hosted: bool = True, **over: Any) -> dict[str, Any]:
    m: dict[str, Any] = {
        "version": 2,
        "type": "strategy_manifest",
        "id": "Agent-001",
        "title": "Sell a two-week call",
        "description": "Sells one call near the 30-day average.",
    }
    if hosted:
        m["code"] = {"hash": body_hash(BUNDLE), "entry": "strategy:Strategy"}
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
    def create_agent_strategy(self, strategy: str, agent: str) -> None:
        self.by_id.setdefault(strategy, Strategy(strategy, None, False, None, "agent", agent))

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

    def enable(self, sid: str, approved_hash: str, registration: str, body: Any) -> None:
        self.by_id[sid] = dataclasses.replace(
            self.by_id[sid],
            enabled=True,
            approved_hash=approved_hash,
            approved_registration=registration,
            env=body["env"],
            read_key=body["keys"]["read"],
            subaccount_uid=body["subaccount_uid"],
        )

    def enable_source(
        self,
        sid: str,
        approved_hash: str,
        enable: str,
        env: str,
        read_key: str | None,
        subaccount_uid: str | None,
    ) -> None:
        self.by_id[sid] = dataclasses.replace(
            self.by_id[sid],
            enabled=True,
            approved_hash=approved_hash,
            approved_registration=enable,
            env=env,
            read_key=read_key,
            subaccount_uid=subaccount_uid,
        )

    def disable(self, sid: str) -> None:
        self.by_id[sid] = dataclasses.replace(self.by_id[sid], enabled=False)


class SupervisorReads:
    """What the supervisor's account may read of the agent tables (ManifestStore)."""

    def __init__(self, db: MainDb) -> None:
        self._db = db

    def manifest(self, hash_: str) -> Any:
        m = self._db.manifests.get(hash_)
        return None if m is None else m.body

    def bundle(self, hash_: str) -> Any:
        return self._db.contents.get(("code_bundle", hash_))

    def versions(self, strategy: str) -> list[str]:
        return [h for h, m in self._db.manifests.items() if m.strategy == strategy]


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


class KeyLibrary:
    """What the key library answers about an enable's read key (`ReadKeys.enable_refusal`)."""

    def __init__(self) -> None:
        self.refusals: dict[str, str] = {}
        self.asked: list[tuple[str, str, str, str]] = []

    def refusal(self, strategy: str, key_id: str, uid: str, env: str) -> str | None:
        self.asked.append((strategy, key_id, uid, env))
        return self.refusals.get(key_id)


def book_of(
    db: MainDb,
    regs: Registrations,
    p: SoftPasskey,
    receipts: SignerReceipts,
    alerts: list[str] | None = None,
    library: KeyLibrary | None = None,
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
        (library or KeyLibrary()).refusal,
    )


@dataclasses.dataclass
class World:
    db: MainDb
    regs: Registrations
    book: StrategyBook
    passkey: SoftPasskey
    secrets: SecretStore
    receipts: SignerReceipts
    library: KeyLibrary

    def propose(self, m: dict[str, Any], agent: str = "agent-a") -> str:
        """The rows the console writes for an agent's code and manifest."""
        if "code" in m:
            self.db.insert_content("code_bundle", body_hash(BUNDLE), BUNDLE)
        h = body_hash(m)
        self.db.create_agent_strategy(m["id"], agent)
        self.db.insert_manifest(h, m["id"], m, agent)
        # The supervisor's loop makes the strategy's item key the human's approval names.
        self.book.tick()
        return h

    def registration(self, action: str, m: dict[str, Any], **over: Any) -> dict[str, Any]:
        s = self.db.by_id[m["id"]]
        body: dict[str, Any] = {
            "version": 3,
            "type": "strategy_registration",
            "action": action,
            "strategy": m["id"],
            "nonce": hashlib.sha256(json.dumps([action, m, over]).encode()).hexdigest()[:32],
            "expires_at": (NOW + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
        }
        if action == "enable":
            body["env"] = "demo"
            body["manifest"] = m
            body["keys"] = {"trade": TRADE_KEY, "read": READ_KEY}
            body["subaccount_uid"] = UID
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
        return prepare(s.approved_hash, SupervisorReads(self.db))


@pytest.fixture
def w() -> World:
    db, regs, p, receipts = MainDb(), Registrations(), SoftPasskey(), SignerReceipts()
    secrets = SecretStore(db.secrets, "22" * 32)
    library = KeyLibrary()
    book = book_of(db, regs, p, receipts, library=library)
    return World(db, regs, book, p, secrets, receipts, library)


def test_hosted_code_runs_only_at_the_hash_a_human_approved(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    # Submitted and asked for: nothing runs, and nothing at all happens without a passkey.
    assert w.book.tick() == {}
    w.sign(w.registration("enable", m))
    live = w.book.tick()
    assert list(live) == ["Agent-001"] and live["Agent-001"].approved_hash == h
    # The enable chose its environment and its keys; the read key was checked at the venue.
    s = w.db.by_id["Agent-001"]
    assert (s.env, s.read_key, s.subaccount_uid) == ("demo", READ_KEY, UID)
    assert w.library.asked == [("Agent-001", READ_KEY, UID, "demo")]
    run = w.run("Agent-001")
    assert isinstance(run, AgentRun)
    assert run.bundle is not None and body_hash(run.bundle) == m["code"]["hash"]
    # Its settings are a file of its code.
    assert run.settings == SETTINGS


def test_a_manifest_without_code_runs_as_a_remote_strategy(w: World) -> None:
    m = manifest(hosted=False)
    w.propose(m)
    w.sign(w.registration("enable", m))
    assert list(w.book.tick()) == ["Agent-001"]
    run = w.run("Agent-001")
    assert isinstance(run, AgentRun) and run.bundle is None and run.manifest == m


def test_a_changed_row_in_the_database_stops_the_code_from_loading(w: World) -> None:
    m = manifest()
    w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    w.db.contents[("code_bundle", m["code"]["hash"])]["files"]["strategy.py"] += "import os\n"
    assert w.run("Agent-001") == f"code {m['code']['hash'][:12]} is not stored"


def test_settings_that_are_not_an_object_stop_the_code_from_loading(w: World) -> None:
    bundle = {**BUNDLE, "files": {**BUNDLE["files"], "settings.json": "[1, 2]"}}
    m = manifest(code={"hash": body_hash(bundle), "entry": "strategy:Strategy"})
    w.db.insert_content("code_bundle", body_hash(bundle), bundle)
    w.propose(m)
    w.sign(w.registration("enable", m))
    w.book.tick()
    assert (
        w.run("Agent-001") == f"settings.json of code {body_hash(bundle)[:12]} is not a JSON object"
    )


@pytest.mark.parametrize(
    "change",
    [
        "other passkey",
        "manifest never stored",
        "stored row changed",
        "code never stored",
        "version 2",
        "expired",
        "read key refused",
        "one key as both",
    ],
)
def test_the_supervisor_refuses_a_registration_it_cannot_verify(
    w: World, change: str, caplog: pytest.LogCaptureFixture
) -> None:
    m = manifest()
    w.propose(m)
    signer = SoftPasskey() if change == "other passkey" else None
    body = w.registration("enable", m)
    if change == "manifest never stored":
        body = w.registration("enable", manifest(title="Never submitted"))
    if change == "stored row changed":
        w.db.manifests[body_hash(m)].body["title"] = "Changed"
    if change == "code never stored":
        other = manifest(code={"hash": "ef" * 32, "entry": "strategy:Strategy"})
        w.db.insert_manifest(body_hash(other), "Agent-001", other, "agent-a")
        body = w.registration("enable", other)
    if change == "version 2":
        body["version"] = 2
    if change == "expired":
        body["expires_at"] = "2026-12-08T08:59:00Z"
    if change == "read key refused":
        w.library.refusals[READ_KEY] = "read key cdcdcdcdcdcd refused: the key can trade"
    if change == "one key as both":
        body["keys"] = {"trade": READ_KEY, "read": READ_KEY}
    w.sign(body, signer)
    assert w.book.tick() == {}
    assert not w.db.by_id["Agent-001"].enabled
    if change == "read key refused":
        assert "the key can trade" in caplog.text
    else:
        # The venue is asked only about a key in an enable that passed every other check.
        assert w.library.asked == []


def test_a_new_version_waits_for_approval_while_the_approved_one_keeps_running(w: World) -> None:
    v1 = manifest()
    h1 = w.propose(v1)
    w.sign(w.registration("enable", v1))
    assert w.book.tick()["Agent-001"].approved_hash == h1
    # The agent submits a new version: a new hash, and nothing changes until it is approved.
    v2 = manifest(description="Sells one call, now two weeks out.")
    h2 = w.propose(v2)
    assert h2 != h1
    assert w.book.tick()["Agent-001"].approved_hash == h1
    # Once the human approves the new version, it is the one that runs (test_lifecycle.py).
    rid = w.sign(w.registration("enable", v2))
    live = w.book.tick()["Agent-001"]
    assert (live.approved_hash, live.approved_registration) == (h2, rid)


def test_a_passkey_signed_enable_of_a_version_a_newer_one_overtook_is_refused(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    v1 = manifest()
    w.propose(v1)
    v2 = manifest(title="Sell a two-week call, smaller")
    h2 = w.propose(v2)
    # The human signed v1 with a valid passkey, but v2 was submitted since: v1 is closed.
    w.sign(w.registration("enable", v1))
    assert w.book.tick() == {}
    assert not w.db.by_id["Agent-001"].enabled
    assert "is v1 of Agent-001, overtaken by v2" in caplog.text
    w.sign(w.registration("enable", v2))
    live = w.book.tick()
    assert live["Agent-001"].approved_hash == h2


def test_a_disable_names_the_live_manifest_and_an_approved_version_can_come_back(
    w: World,
) -> None:
    v1 = manifest(hosted=False)
    h1 = w.propose(v1)
    w.sign(w.registration("enable", v1))
    w.book.tick()
    # A disable must name the live manifest.
    w.sign(w.registration("disable", v1, manifest_hash="ab" * 32))
    assert list(w.book.tick()) == ["Agent-001"]
    w.sign(w.registration("disable", v1))
    assert w.book.tick() == {}
    assert w.db.by_id["Agent-001"].approved_hash == h1
    w.sign(w.registration("enable", v1, nonce="12" * 16))
    assert list(w.book.tick()) == ["Agent-001"]


@pytest.mark.parametrize("decision", ["undone", "refused"])
def test_an_enable_the_signer_undid_or_refused_stops_the_strategy_and_its_read_key(
    w: World, decision: str
) -> None:
    m = manifest()
    w.propose(m)
    rid = w.sign(w.registration("enable", m), decision="held")
    # In its hold the strategy runs, with its read key.
    assert list(w.book.tick()) == ["Agent-001"]
    w.receipts.decide(rid, "Agent-001", decision, detail="undone in Telegram")
    assert w.book.tick() == {}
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
    # The console's database account can write any registration row; only
    # one the supervisor itself applies may change whether the strategy runs.
    m = manifest()
    w.propose(m)
    rid = w.sign(w.registration("enable", m), decision="undone")
    assert w.book.tick() == {}
    newest = m
    if later.startswith("an enable"):
        other = newest = manifest(title="Another version")
        w.propose(other)
        w.sign(w.registration("enable", other), signer=SoftPasskey(), decision="refused")
    elif later.startswith("a disable"):
        w.sign(w.registration("disable", m, manifest_hash="ab" * 32), decision=None)
    else:
        w.sign(w.registration("disable", m, expires_at="2026-12-08T08:00:00Z"), decision=None)
    assert w.book.tick() == {}
    assert book_of(w.db, w.regs, w.passkey, w.receipts).tick() == {}
    assert w.db.by_id["Agent-001"].approved_registration == rid
    # A human's new enable of the newest version, applied by the supervisor, runs it again.
    w.sign(w.registration("enable", newest, nonce="34" * 16), decision="applied")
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
    said = f"回执 {body['seq']} 验签不通过，或接不上前一条"
    assert len(alerts) == 1 and "回执链" in alerts[0] and said in alerts[0]


def test_two_enabled_strategies_never_share_a_subaccount_uid(
    w: World, caplog: pytest.LogCaptureFixture
) -> None:
    first = manifest(hosted=False)
    w.propose(first)
    w.sign(w.registration("enable", first))
    assert "Agent-001" in w.book.tick()
    # Another strategy on the same account is refused while the first is enabled.
    other = manifest(hosted=False, id="Agent-002")
    w.propose(other, "agent-b")
    w.sign(w.registration("enable", other, keys={"trade": "12" * 32, "read": "34" * 32}))
    assert "Agent-002" not in w.book.tick()
    assert "refused: subaccount uid 448821 belongs to Agent-001" in caplog.text
    # On an account of its own it is taken.
    w.sign(
        w.registration(
            "enable", other, keys={"trade": "12" * 32, "read": "34" * 32}, subaccount_uid="448831"
        )
    )
    assert "Agent-002" in w.book.tick()
    # Once the first is taken off, its account is free.
    third = manifest(hosted=False, id="Agent-003")
    w.propose(third, "agent-b")
    w.sign(w.registration("disable", first, manifest_hash=body_hash(first)))
    w.book.tick()
    w.sign(w.registration("enable", third, keys={"trade": "56" * 32, "read": "78" * 32}))
    assert "Agent-003" in w.book.tick()


# Remote strategies: order requests ------------------------------------------------------------
# What `arb.hosted.remote` runs as it takes the console's requests up from the item store: its
# gate, router and item key over a fake venue and item store.

PUT = contract(utc(2026, 11, 13), 90000, OptionKind.PUT)
SYMBOL = PUT.instrument_id.removesuffix(".OKX")


def order_request(request_id: str, price: str = "0.0155", sid: str = "Agent-001") -> dict[str, Any]:
    return {
        "version": 2,
        "type": "order_request",
        "strategy": sid,
        "request_id": request_id,
        "action": {
            "kind": "open",
            "order": {"instrument": SYMBOL, "side": "sell", "size": "1", "price": price},
        },
    }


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

    def __init__(
        self, m: dict[str, Any], tables: MemoryItemTables, venue: FakeWorld, dry_run: bool = False
    ) -> None:
        client = ItemClient(
            tables, m["id"], HOST_ITEM_KEY, RECEIPT_KEY.public_key(), "demo", now=lambda: NOW
        )
        self.broker = SignerBroker(client)
        self.store = MemoryStore()
        self.judged = 0
        router = OrderRouter(VenueIds(self.broker, "OKX"), self.store, RecordingEvents(), dry_run)

        def lookup(symbol: str):  # type: ignore[no-untyped-def]
            found = venue.instrument(f"{symbol}.OKX")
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


REMOTE = manifest(hosted=False)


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


def test_a_request_in_a_dry_run_is_answered_once_as_placing_nothing(venue: FakeWorld) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue, dry_run=True)
    rows.ask(order_request("open-0001"))
    assert host.round(rows) == [("open-0001", "submitted")]
    assert (rows.rows["open-0001"].outcome, rows.rows["open-0001"].detail) == (
        "refused",
        "dry run: nothing was placed",
    )
    assert host.round(rows) == [] and tables.items == []


def test_a_request_the_host_cannot_turn_into_an_order_is_refused_once_and_becomes_no_item(
    venue: FakeWorld,
) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    unlisted = order_request("open-0002")
    unlisted["action"]["order"]["instrument"] = "BTC-USD-261218-1000-P"
    rows.ask(unlisted)
    assert host.round(rows) == [("open-0002", "refused")]
    refused = rows.rows["open-0002"]
    assert refused.outcome == "refused" and refused.detail == "交易所没有挂牌 BTC-USD-261218-1000-P"
    assert tables.items == []
    # Decided once: it is not judged again.
    assert host.round(rows) == [] and host.judged == 1


def test_a_price_far_from_the_market_goes_to_the_signer_for_the_human_to_judge(
    venue: FakeWorld,
) -> None:
    # No engine limit judges a price: the human approving it at the signer does.
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0002", price="0.005"))
    assert host.round(rows) == [("open-0002", "submitted")]
    [(item, _, _)] = tables.items
    assert item["body"]["action"]["order"]["price"] == "0.005"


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


def test_a_host_refuses_a_request_for_another_strategy(venue: FakeWorld) -> None:
    tables = MemoryItemTables()
    rows = RequestRows(tables)
    host = RemoteHost(REMOTE, tables, venue)
    rows.ask(order_request("open-0003", sid="Agent-002"))
    assert host.round(rows) == [("open-0003", "refused")]
    assert "Agent-001" in (rows.rows["open-0003"].detail or "")
    assert tables.items == []


def test_an_enable_the_venue_did_not_answer_for_is_asked_again_not_dropped(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    w.library.refusals[READ_KEY] = f"read key {READ_KEY[:12]} refused: {NO_ANSWER}"
    w.sign(w.registration("enable", m))
    assert w.book.tick() == {}
    del w.library.refusals[READ_KEY]
    assert list(w.book.tick()) == ["Agent-001"]
    assert w.db.by_id["Agent-001"].approved_hash == h


def test_an_enable_a_failure_cut_short_is_applied_on_the_next_round(w: World) -> None:
    m = manifest()
    h = w.propose(m)
    w.sign(w.registration("enable", m))
    enable = w.db.enable

    def down(*args: Any) -> None:
        raise ConnectionError("main database is down")

    w.db.enable = down  # type: ignore[method-assign]
    with pytest.raises(ConnectionError):
        w.book.tick()
    w.db.enable = enable  # type: ignore[method-assign]
    assert list(w.book.tick()) == ["Agent-001"]
    assert w.db.by_id["Agent-001"].approved_hash == h
