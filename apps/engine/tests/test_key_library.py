"""The supervisor's key library: read-only keys a human adds and removes with the passkey.

These drive the supervisor's key intake as its loop does, over the item store's
`key_requests` rows the console writes, with a fake venue. What an outsider sees is the
status the console reads, whether a key is held, and the alerts.
"""

from __future__ import annotations

import base64
import copy
import dataclasses
import json
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import rfc8785
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from arb.items.codec import body_hash
from arb.items.contracts import key_id, library_status_problems
from arb.runtime.okx_rest import DeadKey
from arb.supervisor.envelope import ApiKey, envelope_hash, intake_key
from arb.supervisor.intake import KeyRequestRow, ReadKeyIntake
from arb.supervisor.library import Binding, LibraryIntake, LibraryTables, Status
from arb.supervisor.secrets import SecretStore
from tests.test_supervisor import MemoryRequests, MemorySecrets, SoftPasskey

VECTORS = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "library_key.json").read_text()
)
INTAKE_KEYS = VECTORS["private_keys_pkcs8"]
VALID = {case["name"]: case for case in VECTORS["valid"]}
READ_ADD = VALID["add a read-only key, sealed to the supervisor"]
TRADE_ADD = VALID["add a trade key, sealed to the signer"]
READ_KEY_ID = READ_ADD["request"]["body"]["key_id"]
NOW = datetime(2026, 12, 9, 9, 0, tzinfo=UTC)
MASTER = "22" * 32


class Venue:
    """What OKX says of a key (`/api/v5/account/config`); None when it does not answer, and
    `dead` when it answers with an error code saying the key cannot be used."""

    def __init__(self, perm: str | None = "read_only", uid: str = "448811") -> None:
        self.perm = perm
        self.uid = uid
        self.dead: DeadKey | None = None
        self.asked: list[str] = []

    def config(self, key: ApiKey) -> dict[str, str] | DeadKey | None:
        self.asked.append(key.fingerprint())
        if self.dead is not None:
            return self.dead
        if self.perm is None:
            return None
        return {
            "perm": self.perm,
            "ip": "198.51.100.4",
            "uid": self.uid,
            "mainUid": "448800",
            "label": "sun-read",
            "type": "0" if self.uid == "448800" else "1",
            "acctLv": "2",
        }


class MemoryLibrary:
    """The main database's library tables; one instance outlives a supervisor restart."""

    def __init__(self) -> None:
        self.keys: dict[str, str] = {}
        self.status: dict[str, Status] = {}
        self.used_ids: set[str] = set()
        self.applied_ids: set[str] = set()
        self.slots: dict[tuple[str, str], Binding] = {}

    def used(self, request_id: str) -> bool:
        return request_id in self.used_ids

    def mark_used(self, request_id: str, expires_at: datetime) -> None:
        self.used_ids.add(request_id)

    def bindings(self) -> list[Binding]:
        return [self.slots[k] for k in sorted(self.slots)]

    def bind(
        self, rows: list[Binding], statuses: list[Status], request_id: str, expires_at: datetime
    ) -> None:
        for st in statuses:
            self.status[st.key_id] = st
        for b in rows:
            self.slots[(b.strategy, b.slot)] = b
        if rows:
            self.applied_ids.add(request_id)
        self.used_ids.add(request_id)

    def applied(self, request_id: str) -> bool:
        return request_id in self.applied_ids

    def _end(self, b: Binding) -> None:
        now = self.slots.get((b.strategy, b.slot))
        if now is not None and now.request == b.request and now.ended_at is None:
            self.slots[(b.strategy, b.slot)] = b

    def update(self, statuses: list[Status], ended: list[Binding]) -> None:
        for b in ended:
            self._end(b)
        for st in statuses:
            self.status[st.key_id] = st

    def sealed(self) -> dict[str, str]:
        return dict(self.keys)

    def statuses(self) -> list[Status]:
        return [self.status[k] for k in sorted(self.status)]

    def store(self, sealed: str, status: Status, expires_at: datetime) -> None:
        self.status[status.key_id] = status
        self.keys[status.key_id] = sealed
        self.used_ids.add(status.request)

    def remove(self, status: Status, expires_at: datetime, ended: Binding | None = None) -> None:
        if ended is not None:
            self._end(ended)
        self.keys.pop(status.key_id, None)
        self.status[status.key_id] = status
        self.used_ids.add(status.request)

    def report(self, status: Status) -> None:
        if status.key_id not in self.keys:
            self.status[status.key_id] = status


@dataclasses.dataclass
class Supervisor:
    """The supervisor's key intake over the databases it reaches."""

    intake: ReadKeyIntake
    library: LibraryIntake
    requests: MemoryRequests
    tables: LibraryTables
    store: SecretStore
    passkey: SoftPasskey
    venue: Venue
    alerts: list[str]
    refusals: list[tuple[str, str, str, str]]

    def ask(self, request: Mapping[str, Any], assertion: dict[str, str] | None = None) -> None:
        pos = len(self.requests.items) + 100
        self.requests.items.append(
            KeyRequestRow(
                pos,
                request["id"],
                "library",
                copy.deepcopy(dict(request["body"])),
                copy.deepcopy(request.get("envelope")),
                assertion or self.passkey.approve(request["id"]),
            )
        )

    def status(self, kid: str = READ_KEY_ID) -> dict[str, Any] | None:
        found = [s.record() for s in self.tables.statuses() if s.key_id == kid]
        return found[0] if found else None

    def held_key(self, kid: str = READ_KEY_ID) -> ApiKey | None:
        sealed = self.tables.sealed().get(kid)
        return None if sealed is None else self.store.open_library_key(kid, sealed)


class Refusals:
    def __init__(self, rows: list[tuple[str, str, str, str]]) -> None:
        self.rows = rows

    def add(self, strategy: str, slot: str, request_id: str, reason: str) -> None:
        self.rows.append((strategy, slot, request_id, reason))


def supervisor(
    venue: Venue | None = None,
    now: datetime = NOW,
    tables: LibraryTables | None = None,
    p: SoftPasskey | None = None,
) -> Supervisor:
    venue = venue or Venue()
    tables = tables or MemoryLibrary()
    p = p or SoftPasskey()
    store = SecretStore(MemorySecrets(), MASTER)
    alerts: list[str] = []
    refusals: list[tuple[str, str, str, str]] = []
    requests = MemoryRequests()
    key = intake_key(INTAKE_KEYS["supervisor"])
    library = LibraryIntake(tables, store, key, p.config, lambda: now, venue.config, alerts.append)
    intake = ReadKeyIntake(
        requests,
        store,
        MemorySecrets(),
        key,
        p.config,
        lambda strategy: None,
        lambda: now,
        venue.config,
        Refusals(refusals),
        alerts.append,
        library,
    )
    return Supervisor(intake, library, requests, tables, store, p, venue, alerts, refusals)


def seal(plain: Mapping[str, str], recipient: str = "supervisor") -> dict[str, str]:
    """What the browser does (`apps/web/src/lib/key-intake.ts`), for a key of our choosing."""
    own = intake_key(INTAKE_KEYS[recipient])
    ephemeral = ec.generate_private_key(ec.SECP256R1())
    epk = ephemeral.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    wrap = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=epk,
        info=f"sunshine/key-intake/v1/{recipient}".encode(),
    ).derive(ephemeral.exchange(ec.ECDH(), own.public_key()))
    iv = b"\x07" * 12
    ct = AESGCM(wrap).encrypt(iv, rfc8785.dumps(dict(plain)), recipient.encode())
    return {
        "recipient": recipient,
        "epk": base64.b64encode(epk).decode(),
        "iv": base64.b64encode(iv).decode(),
        "ct": base64.b64encode(ct).decode(),
    }


def add_request(api_key: str, named_id: str | None = None, nonce: str = "1" * 32) -> dict[str, Any]:
    """A read-only add for `api_key`, whose body names `named_id` (its own id by default)."""
    envelope = seal({"apiKey": api_key, "secret": f"{api_key}-secret", "passphrase": "pass"})
    body = {
        "version": 1,
        "type": "library_key",
        "action": "add",
        "venue": "okx",
        "key_id": named_id or key_id(api_key),
        "recipient": "supervisor",
        "envelope": envelope_hash(envelope),
        "nonce": nonce,
        "expires_at": "2026-12-09T09:10:00Z",
    }
    return {"id": body_hash(body), "body": body, "envelope": envelope}


def remove_request(kid: str = READ_KEY_ID, nonce: str = "f" * 32) -> dict[str, Any]:
    body = {
        "version": 1,
        "type": "library_key",
        "action": "remove",
        "key_id": kid,
        "recipient": "supervisor",
        "nonce": nonce,
        # Within the holders' 15 minutes, as the console's 10.
        "expires_at": "2026-12-09T09:10:00Z",
    }
    return {"id": body_hash(body), "body": body}


def test_an_added_read_only_key_is_held_and_reported_with_the_venues_labels() -> None:
    s = supervisor()
    s.ask(READ_ADD["request"])
    # No strategy changes: nothing hands a library key to a strategy process.
    assert s.intake.tick() == []
    assert s.requests.items == []
    held = s.held_key()
    assert held is not None and held.secret == READ_ADD["opened"]["secret"]
    status = s.status()
    assert status is not None and library_status_problems(status) == []
    assert status["state"] == "stored" and status["reason"] is None
    assert status["request"] == READ_ADD["request"]["id"]
    assert status["reported"] == {
        "uid": "448811",
        "is_main": False,
        "perm": ["read_only"],
        "ip": ["198.51.100.4"],
        "okx_label": "sun-read",
        "acct_type": "1",
    }
    assert status["bound"] is None
    assert s.alerts == [] and s.refusals == []
    # The sealed copy is not the key, and the console's status holds nothing of it.
    assert READ_ADD["opened"]["secret"] not in s.tables.sealed()[READ_KEY_ID]
    assert READ_ADD["opened"]["apiKey"] not in json.dumps(status)


REFUSALS = {
    "a main account's key": ("448800", "read_only", "the key is a main account's key"),
    "a key that can trade": ("448811", "read_only,trade", "the key can trade"),
    "a key that can withdraw": ("448811", "read_only,withdraw", "the key can withdraw"),
    "a key that is not read-only": ("448811", "", "the key is not read-only"),
    "a venue that does not answer": ("448811", None, "OKX did not answer the key check"),
}


@pytest.mark.parametrize("case", sorted(REFUSALS))
def test_a_key_the_venue_does_not_call_a_subaccounts_read_only_key_is_not_held(case: str) -> None:
    uid, perm, reason = REFUSALS[case]
    s = supervisor(Venue(perm, uid))
    s.ask(READ_ADD["request"])
    assert s.intake.tick() == []
    assert s.venue.asked, "the venue was asked about the key"
    assert s.held_key() is None
    status = s.status()
    assert status is not None and library_status_problems(status) == []
    assert (status["state"], status["reason"]) == ("refused", reason)
    if perm is None:
        assert status["reported"] is None
    else:
        # What the venue said is shown, so the human sees which account the key is of.
        assert status["reported"]["uid"] == uid
        assert status["reported"]["is_main"] is (uid == "448800")
    assert len(s.alerts) == 1 and reason in s.alerts[0]
    assert READ_ADD["opened"]["secret"] not in s.alerts[0] + json.dumps(status)
    # Not a key request for a strategy's slot: nothing for the key page's refusal list.
    assert s.refusals == []


def test_an_envelope_holding_another_key_than_the_signed_id_is_not_held() -> None:
    s = supervisor()
    request = add_request("test-library-swapped-key", named_id=READ_KEY_ID)
    s.ask(request)
    s.intake.tick()
    assert s.held_key() is None
    status = s.status()
    assert status is not None and status["state"] == "refused"
    assert status["reason"] == "key_id: not the hash of the API key in the envelope"
    assert status["request"] == request["id"]
    assert s.venue.asked == [], "the venue is not asked about a key the human did not sign for"


@pytest.mark.parametrize("change", ["unsigned", "another passkey", "expired"])
def test_an_add_the_passkey_did_not_approve_in_time_is_not_held(change: str) -> None:
    later = NOW + timedelta(minutes=10) if change == "expired" else NOW
    s = supervisor(now=later)
    request = READ_ADD["request"]
    assertion = s.passkey.approve(request["id"])
    if change == "unsigned":
        assertion = s.passkey.approve("cd" * 32)
    if change == "another passkey":
        assertion = SoftPasskey().approve(request["id"])
    s.ask(request, assertion)
    s.intake.tick()
    assert s.held_key() is None
    status = s.status()
    reason = "expired" if change == "expired" else "passkey did not verify"
    assert status is not None and (status["state"], status["reason"]) == ("refused", reason)
    assert s.venue.asked == []
    assert len(s.alerts) == 1


def test_a_remove_takes_the_key_away_and_a_replayed_add_does_not_bring_it_back() -> None:
    s = supervisor()
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is not None
    remove = remove_request()
    s.ask(remove)
    assert s.intake.tick() == []
    assert s.held_key() is None
    status = s.status()
    assert status is not None and library_status_problems(status) == []
    assert (status["state"], status["reason"], status["request"]) == (
        "removed",
        None,
        remove["id"],
    )
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is None
    status = s.status()
    assert status is not None
    assert (status["state"], status["reason"]) == ("refused", "request already used")
    # A replayed remove after a new add leaves the new add's key where it is.
    again = add_request(READ_ADD["opened"]["apiKey"])
    s.ask(again)
    s.intake.tick()
    s.ask(remove)
    s.intake.tick()
    assert s.held_key() is not None
    status = s.status()
    assert status is not None and (status["state"], status["request"]) == ("stored", again["id"])


def test_a_request_that_does_not_verify_changes_nothing_about_a_held_key() -> None:
    s = supervisor()
    s.ask(READ_ADD["request"])
    s.intake.tick()
    before = s.status()
    remove = remove_request()
    s.ask(remove, s.passkey.approve("cd" * 32))
    s.ask(add_request("test-library-swapped-key", named_id=READ_KEY_ID))
    s.intake.tick()
    assert s.held_key() is not None
    assert s.status() == before
    assert len(s.alerts) == 2


def test_a_remove_signed_by_the_passkey_needs_its_own_approval() -> None:
    s = supervisor()
    s.ask(READ_ADD["request"])
    s.intake.tick()
    s.ask(remove_request(), SoftPasskey().approve(remove_request()["id"]))
    s.intake.tick()
    assert s.held_key() is not None
    assert s.status() is not None and s.status()["state"] == "stored"  # type: ignore[index]


@pytest.mark.parametrize("change", ["trade key for the signer", "id not the body's hash"])
def test_a_record_not_addressed_to_the_supervisor_or_not_well_formed_leaves_no_trace(
    change: str,
) -> None:
    s = supervisor()
    request = copy.deepcopy(TRADE_ADD["request"])
    if change == "id not the body's hash":
        request = copy.deepcopy(READ_ADD["request"])
        request["body"]["nonce"] = "2" * 32
    s.ask(request)
    s.intake.tick()
    assert s.requests.items == []
    assert s.tables.sealed() == {} and s.tables.statuses() == []
    assert len(s.alerts) == 1
    assert s.venue.asked == []


def test_a_restart_reports_every_held_key_as_it_was_left() -> None:
    tables, p = MemoryLibrary(), SoftPasskey()
    first = supervisor(tables=tables, p=p)
    first.ask(READ_ADD["request"])
    other = add_request("test-library-second-read-key")
    first.ask(other)
    first.intake.tick()
    first.ask(remove_request(key_id("test-library-second-read-key")))
    first.intake.tick()
    restarted = supervisor(tables=tables, p=p)
    report = {s.key_id: s.record() for s in restarted.library.start()}
    assert restarted.alerts == []
    assert report[READ_KEY_ID]["state"] == "stored"
    assert report[READ_KEY_ID]["reported"]["uid"] == "448811"
    assert report[key_id("test-library-second-read-key")]["state"] == "removed"
    held = restarted.held_key()
    assert held is not None and held.api_key == READ_ADD["opened"]["apiKey"]


def test_a_sealed_key_moved_under_another_id_is_reported_at_start() -> None:
    tables = MemoryLibrary()
    s = supervisor(tables=tables)
    s.ask(READ_ADD["request"])
    s.ask(add_request("test-library-second-read-key"))
    s.intake.tick()
    other = key_id("test-library-second-read-key")
    tables.keys[other] = tables.keys[READ_KEY_ID]
    restarted = supervisor(tables=tables)
    restarted.library.start()
    assert len(restarted.alerts) == 1 and other[:12] in restarted.alerts[0]
    # Reported, not dropped: a human decides.
    assert other in tables.keys


def test_a_venue_answer_the_status_cannot_show_is_refused() -> None:
    s = supervisor(Venue("read_only", uid="44881x"))
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is None
    status = s.status()
    assert status is not None and library_status_problems(status) == []
    assert status["reason"] == "OKX's answer about the key does not fit the status contract"
    assert status["reported"] is None


def test_a_key_okx_says_cannot_be_used_is_refused_and_the_add_is_used_up() -> None:
    s = supervisor()
    s.venue.dead = DeadKey("OKX does not know the key")
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is None
    assert s.status()["reason"] == "OKX does not know the key"  # type: ignore[index]
    # Answered again with the key fixed, the same signed add does not pass.
    s.venue.dead = None
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is None
    assert s.status()["reason"] == "request already used"  # type: ignore[index]


def test_an_add_okx_did_not_answer_for_is_not_used_up() -> None:
    s = supervisor(Venue(None))
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is None
    s.venue.perm = "read_only"
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.status()["state"] == "stored"  # type: ignore[index]


def test_an_add_or_remove_that_expires_more_than_15_minutes_ahead_is_refused() -> None:
    s = supervisor()
    far = add_request(READ_ADD["opened"]["apiKey"], nonce="3" * 32)
    far["body"]["expires_at"] = "2026-12-09T09:15:01Z"
    far["id"] = body_hash(far["body"])
    s.ask(far)
    s.intake.tick()
    assert s.held_key() is None
    assert s.status()["reason"] == "expires too late"  # type: ignore[index]
    assert s.venue.asked == []
    s.ask(READ_ADD["request"])
    s.intake.tick()
    assert s.held_key() is not None
    late = remove_request(nonce="4" * 32)
    late["body"]["expires_at"] = "2026-12-09T09:15:01Z"
    late["id"] = body_hash(late["body"])
    s.ask(late)
    s.intake.tick()
    assert s.held_key() is not None
    assert "expires too late" in s.alerts[-1]
