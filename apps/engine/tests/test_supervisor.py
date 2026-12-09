from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from arb.supervisor import passkey
from arb.supervisor.envelope import (
    check_request,
    envelope_hash,
    intake_key,
    open_envelope,
    request_id,
)
from arb.supervisor.intake import KeyRequestRow, ReadKeyIntake
from arb.supervisor.procs import CRASH_LIMIT, PRIVATE_ENV, Supervisor, child_env
from arb.supervisor.secrets import Row, SecretStore

VECTOR = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "key_intake.json").read_text()
)
NOW = datetime(2026, 12, 8, 9, 0, tzinfo=UTC)
RP, ORIGIN = "console.example", "https://console.example"


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class SoftPasskey:
    """Builds the assertion a phone would return, as the signer's tests do."""

    def __init__(self) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        spki = self.key.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        self.config = passkey.PasskeyConfig(b64url(b"\x01\x02\x03\x04"), b64url(spki), RP, ORIGIN)

    def approve(self, rid: str, flags: int = 0x05) -> dict[str, str]:
        auth = hashlib.sha256(RP.encode()).digest() + bytes([flags, 0, 0, 0, 0])
        client = json.dumps(
            {"type": "webauthn.get", "challenge": b64url(bytes.fromhex(rid)), "origin": ORIGIN}
        ).encode()
        sig = self.key.sign(auth + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return {
            "credentialId": self.config.credential_id,
            "authenticatorData": b64url(auth),
            "clientDataJson": b64url(client),
            "signature": b64url(sig),
        }


def test_shared_vector_hashes_and_opens_like_the_signer() -> None:
    req = VECTOR["request"]
    assert request_id(req["body"]) == req["id"]
    for role, recipient in (("trade", "signer"), ("read", "supervisor")):
        env = req["envelopes"][role]
        assert envelope_hash(env) == req["body"]["envelopes"][role]
        assert check_request(req["id"], req["body"], role, env, NOW) is None
        key = open_envelope(env, intake_key(VECTOR["private_keys_pkcs8"][recipient]), recipient)
        assert (key.api_key, key.secret, key.passphrase) == (
            "test-key",
            "test-secret",
            "test-pass",
        )
    with pytest.raises(ValueError):
        open_envelope(
            req["envelopes"]["trade"],
            intake_key(VECTOR["private_keys_pkcs8"]["supervisor"]),
            "supervisor",
        )


def test_passkey_verifies_only_the_right_id_with_user_verification() -> None:
    p = SoftPasskey()
    rid = "ab" * 32
    assert passkey.verify(rid, p.approve(rid), p.config)
    assert not passkey.verify("cd" * 32, p.approve(rid), p.config)
    assert not passkey.verify(rid, p.approve(rid, flags=0x01), p.config)
    other = SoftPasskey()
    assert not passkey.verify(rid, other.approve(rid), p.config)


class MemorySecrets:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], Row] = {}
        self.used_ids: set[str] = set()

    def get(self, strategy: str, kind: str) -> Row | None:
        return self.rows.get((strategy, kind))

    def put(self, strategy: str, kind: str, row: Row, request_id: str | None) -> None:
        self.rows[(strategy, kind)] = row

    def used(self, request_id: str) -> bool:
        return request_id in self.used_ids

    def mark_used(self, request_id: str, expires_at: datetime) -> None:
        self.used_ids.add(request_id)

    def public_infos(self, kind: str) -> dict[str, str]:
        return {s: r.public_info for (s, k), r in self.rows.items() if k == kind}


class MemoryRequests:
    def __init__(self) -> None:
        self.items: list[KeyRequestRow] = []

    def rows(self) -> list[KeyRequestRow]:
        return list(self.items)

    def delete(self, pos: int) -> None:
        self.items = [r for r in self.items if r.pos != pos]


def intake_setup(
    subaccount: str = "sma",
) -> tuple[ReadKeyIntake, MemoryRequests, SecretStore, SoftPasskey]:
    p = SoftPasskey()
    tables = MemorySecrets()
    store = SecretStore(tables, "22" * 32)
    requests = MemoryRequests()
    intake = ReadKeyIntake(
        requests,
        store,
        tables,
        intake_key(VECTOR["private_keys_pkcs8"]["supervisor"]),
        p.config,
        {"SmaStrike-001": subaccount}.get,
        lambda: NOW,
    )
    return intake, requests, store, p


def vector_row(p: SoftPasskey, pos: int = 1) -> KeyRequestRow:
    req = VECTOR["request"]
    return KeyRequestRow(
        pos, req["id"], "read", req["body"], req["envelopes"]["read"], p.approve(req["id"])
    )


def test_stores_an_approved_read_key_sealed_and_refuses_a_replay() -> None:
    intake, requests, store, p = intake_setup()
    requests.items.append(vector_row(p))
    assert intake.tick() == ["SmaStrike-001"]
    assert requests.items == []
    key = store.read_key("SmaStrike-001")
    assert key is not None and key.secret == "test-secret"
    requests.items.append(vector_row(p, 2))
    assert intake.tick() == []


@pytest.mark.parametrize("change", ["unsigned", "subaccount", "expired", "role"])
def test_refuses_a_bad_read_key_request(change: str) -> None:
    intake, requests, store, p = intake_setup("other" if change == "subaccount" else "sma")
    row = vector_row(p)
    if change == "unsigned":
        row = KeyRequestRow(1, row.id, "read", row.body, row.envelope, p.approve("cd" * 32))
    if change == "role":
        row = KeyRequestRow(1, row.id, "trade", row.body, row.envelope, row.assertion)
    if change == "expired":
        intake._now = lambda: NOW + timedelta(days=1)  # type: ignore[method-assign]
    requests.items.append(row)
    assert intake.tick() == []
    assert requests.items == []
    assert store.read_key("SmaStrike-001") is None


def test_item_keys_are_made_once_and_sealed_per_strategy() -> None:
    tables = MemorySecrets()
    store = SecretStore(tables, "22" * 32)
    seed, made = store.item_key_seed("A")
    assert made and store.item_key_seed("A") == (seed, False)
    assert seed not in tables.rows[("A", "item_key")].sealed
    tables.rows[("B", "item_key")] = tables.rows[("A", "item_key")]
    with pytest.raises(InvalidTag):
        store.item_key_seed("B")


class FakeProcess:
    def __init__(self) -> None:
        self.code: int | None = None

    def poll(self) -> int | None:
        return self.code

    def terminate(self) -> None:
        self.code = -15

    def wait(self, timeout: float | None = None) -> int:
        return self.code or 0


class Halts:
    def __init__(self) -> None:
        self.states: dict[str, str] = {}

    def halted(self, strategy: str) -> bool:
        return self.states.get(strategy) == "HALTED"

    def halt(self, strategy: str, reason: str) -> None:
        self.states[strategy] = "HALTED"


def test_restarts_with_backoff_then_halts_until_a_human_resumes() -> None:
    now = [NOW]
    started: list[tuple[Sequence[str], Mapping[str, str]]] = []
    procs: list[FakeProcess] = []

    def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Any:
        started.append((cmd, env))
        procs.append(FakeProcess())
        return procs[-1]

    halts, said = Halts(), []
    sup = Supervisor(halts, lambda: now[0], spawn, said.append)
    sup.add("S", ["run"], lambda: {"K": "v"})
    sup.tick()
    assert len(started) == 1
    procs[-1].code = 1
    sup.tick()
    assert len(started) == 1
    now[0] += timedelta(seconds=5)
    sup.tick()
    assert len(started) == 2
    for _ in range(CRASH_LIMIT - 1):
        assert not halts.halted("S")
        procs[-1].code = 1
        sup.tick()
        now[0] += timedelta(minutes=5)
        sup.tick()
    assert halts.halted("S")
    # The operator hears of every exit, and of the halt.
    assert said[0] == "⚠️ <b>S</b> 进程退出（代码 1），5 秒后重启"
    assert said[-1] == f"🛑 <b>S</b> 进程 {CRASH_LIMIT} 次退出，已停机（S），需在服务器上人工恢复"
    assert len(said) == CRASH_LIMIT
    count = len(started)
    now[0] += timedelta(hours=1)
    sup.tick()
    assert len(started) == count
    halts.states["S"] = "ACTIVE"
    sup.tick()
    assert len(started) == count + 1


def test_waits_for_a_key_and_restarts_on_a_key_change() -> None:
    procs: list[FakeProcess] = []

    def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Any:
        procs.append(FakeProcess())
        return procs[-1]

    key: list[dict[str, str] | None] = [None]
    sup = Supervisor(Halts(), lambda: NOW, spawn)
    sup.add("S", ["run"], lambda: key[0])
    sup.tick()
    assert procs == []
    key[0] = {"OKX_API_KEY": "k"}
    sup.tick()
    assert len(procs) == 1
    sup.restart("S")
    assert procs[0].code == -15
    sup.tick()
    assert len(procs) == 2


def test_children_never_inherit_the_supervisors_secrets() -> None:
    base = {name: "secret" for name in PRIVATE_ENV} | {"DATABASE_URL": "db"}
    env = child_env(base, {"OKX_API_KEY": "k"})
    assert env == {"DATABASE_URL": "db", "OKX_API_KEY": "k"}
