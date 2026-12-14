from __future__ import annotations

import base64
import hashlib
import json
import subprocess
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from arb.supervisor import passkey
from arb.supervisor.intake import KeyRequestRow
from arb.supervisor.procs import CHILD_HOME, PRIVATE_ENV, Supervisor, child_env
from arb.supervisor.secrets import Row, SecretStore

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

    def kill(self) -> None:
        self.code = -9

    def wait(self, timeout: float | None = None) -> int:
        return self.code or 0


def test_a_child_waits_for_its_key_and_an_exit_is_reported_not_restarted() -> None:
    # Whether a strategy restarts is its lifecycle's to decide (test_lifecycle.py).
    procs: list[FakeProcess] = []

    def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> Any:
        procs.append(FakeProcess())
        return procs[-1]

    key: list[dict[str, str] | None] = [None]
    sup = Supervisor(spawn)
    sup.add("S/warden", ["run"], lambda: key[0], "S")
    sup.add("Other", ["run"], lambda: {})
    sup.tick()
    assert len(procs) == 1
    key[0] = {"OKX_API_KEY": "k"}
    sup.tick()
    assert len(procs) == 2
    assert sup.exited("S") is None
    procs[1].code = 1
    for _ in range(3):
        sup.tick()
    assert len(procs) == 2
    assert (sup.exited("S"), sup.exited("Other")) == ("S/warden exited with 1", None)
    sup.remove("S/warden")
    assert sup.exited("S") is None


def test_a_child_that_ignores_the_request_to_stop_is_killed_not_left_running() -> None:
    class Stubborn(FakeProcess):
        def terminate(self) -> None:
            pass

        def wait(self, timeout: float | None = None) -> int:
            if self.code is None:
                raise subprocess.TimeoutExpired("run", timeout or 0)
            return self.code

    stubborn = Stubborn()
    sup = Supervisor(lambda cmd, env: stubborn)
    sup.add("S/warden", ["run"], lambda: {}, "S")
    sup.tick()
    sup.remove("S/warden")
    assert stubborn.code == -9


def test_children_never_inherit_the_supervisors_secrets() -> None:
    base = {name: "secret" for name in PRIVATE_ENV} | {"DATABASE_URL": "db"}
    env = child_env(base, {"OKX_API_KEY": "k"})
    assert env == {"DATABASE_URL": "db", "OKX_API_KEY": "k", "HOME": CHILD_HOME}


def test_a_child_looks_for_no_files_in_the_supervisors_home() -> None:
    # The supervisor runs as root; a child cannot read /root, and libpq then refuses every TLS
    # connection while it looks for a client certificate there (found by the CF CPU test, #54).
    env = child_env({"HOME": "/root", "PATH": "/usr/bin"}, {})
    assert env["HOME"] != "/root"
    assert not Path(env["HOME"]).exists()


def test_taking_a_hosted_strategy_off_stops_its_code_before_its_warden(tmp_path: Path) -> None:
    # #48 C: the warden stopped first left the node's order socket closed mid-call.
    from arb.supervisor.hosted import HostedLauncher

    stopped: list[str] = []

    class Named(FakeProcess):
        def __init__(self, name: str) -> None:
            super().__init__()
            self.name = name

        def terminate(self) -> None:
            stopped.append(self.name)
            super().terminate()

    sup = Supervisor(lambda cmd, env: Named(cmd[0]))
    # Started in the order the launcher starts them: proxy, warden, then the code.
    for name in ("Agent-001/egress", "Agent-001/warden", "Agent-001"):
        sup.add(name, [name], lambda: {}, "Agent-001")
    sup.add("Other-001/warden", ["Other-001/warden"], lambda: {}, "Other-001")
    sup.tick()
    launcher = HostedLauncher(
        sup,
        None,
        None,
        {},
        "",
        None,
        None,
        base=tmp_path,  # type: ignore[arg-type]
    )
    launcher.stop("Agent-001")
    assert stopped == ["Agent-001", "Agent-001/warden", "Agent-001/egress"]
    assert list(sup.children) == ["Other-001/warden"]
