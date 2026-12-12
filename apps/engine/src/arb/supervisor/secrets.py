"""Read-only keys and item signing keys at rest, sealed under the supervisor's master key."""

from __future__ import annotations

import base64
import json
import os
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

import psycopg
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from arb.supervisor.envelope import ApiKey


@dataclass(frozen=True)
class Row:
    sealed: str
    public_info: str
    # A read key's OKX environment, as its check found it; None for an item key, and for a
    # read key stored before the environment was asked.
    env: str | None = None


class SecretTables(Protocol):
    def get(self, strategy: str, kind: str) -> Row | None: ...
    def put(self, strategy: str, kind: str, row: Row, request_id: str | None) -> None: ...
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...
    def public_infos(self, kind: str) -> dict[str, str]: ...


class PgSecretTables:
    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def get(self, strategy: str, kind: str) -> Row | None:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT sealed, public_info, env FROM strategy_secrets "
                "WHERE strategy=%s AND kind=%s",
                (strategy, kind),
            ).fetchone()
        return None if r is None else Row(r[0], r[1], r[2])

    def put(self, strategy: str, kind: str, row: Row, request_id: str | None) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO strategy_secrets "
                "(strategy, kind, sealed, public_info, request_id, env) "
                "VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (strategy, kind) DO UPDATE SET "
                "sealed=EXCLUDED.sealed, public_info=EXCLUDED.public_info, "
                "request_id=EXCLUDED.request_id, env=EXCLUDED.env, updated_at=now()",
                (strategy, kind, row.sealed, row.public_info, request_id, row.env),
            )

    def used(self, request_id: str) -> bool:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute("SELECT 1 FROM key_requests_used WHERE id=%s", (request_id,))
            return r.fetchone() is not None

    def mark_used(self, request_id: str, expires_at: datetime) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute("DELETE FROM key_requests_used WHERE expires_at < now()")
            conn.execute(
                "INSERT INTO key_requests_used (id, expires_at) VALUES (%s,%s)",
                (request_id, expires_at),
            )

    def public_infos(self, kind: str) -> dict[str, str]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT strategy, public_info FROM strategy_secrets WHERE kind=%s ORDER BY 1",
                (kind,),
            ).fetchall()
        return {r[0]: r[1] for r in rows}


def _plain(key: ApiKey) -> bytes:
    return json.dumps(
        {"apiKey": key.api_key, "secret": key.secret, "passphrase": key.passphrase}
    ).encode()


def read_kind(slot: str) -> str:
    return f"okx_read:{slot}"


class SecretStore:
    def __init__(self, tables: SecretTables, master_hex: str) -> None:
        master = bytes.fromhex(master_hex)
        if len(master) != 32:
            raise ValueError("the master key must be 32 bytes of hex")
        self._aead = AESGCM(master)
        self._tables = tables

    def _seal(self, plain: bytes, aad: str) -> str:
        nonce = os.urandom(12)
        return base64.b64encode(nonce + self._aead.encrypt(nonce, plain, aad.encode())).decode()

    def _open(self, sealed: str, aad: str) -> bytes:
        raw = base64.b64decode(sealed)
        # Strategy and kind are bound in, so rows cannot be swapped between strategies.
        return self._aead.decrypt(raw[:12], raw[12:], aad.encode())

    def read_key(self, strategy: str, slot: str) -> ApiKey | None:
        """The key in a read slot of the strategy's manifest."""
        kind = read_kind(slot)
        row = self._tables.get(strategy, kind)
        if row is None:
            return None
        d = json.loads(self._open(row.sealed, f"{strategy}/{kind}"))
        return ApiKey(d["apiKey"], d["secret"], d["passphrase"])

    def has_read_key(self, strategy: str, slot: str) -> bool:
        return self._tables.get(strategy, read_kind(slot)) is not None

    def read_key_env(self, strategy: str, slot: str) -> str | None:
        """The OKX environment the slot's key was found in when it was stored, or None."""
        row = self._tables.get(strategy, read_kind(slot))
        return None if row is None else row.env

    def put_read_key(
        self, strategy: str, key: ApiKey, request_id: str, slot: str, env: str | None = None
    ) -> None:
        kind = read_kind(slot)
        row = Row(self._seal(_plain(key), f"{strategy}/{kind}"), key.fingerprint(), env)
        self._tables.put(strategy, kind, row, request_id)

    def seal_library_key(self, key_id: str, key: ApiKey) -> str:
        """A library key sealed under its id: a sealed copy moved to another id does not open."""
        return self._seal(_plain(key), f"library/{key_id}")

    def open_library_key(self, key_id: str, sealed: str) -> ApiKey:
        d = json.loads(self._open(sealed, f"library/{key_id}"))
        return ApiKey(d["apiKey"], d["secret"], d["passphrase"])

    def item_key_seed(self, strategy: str) -> tuple[str, bool]:
        """The strategy's item signing seed, made on first use; True when just made."""
        row = self._tables.get(strategy, "item_key")
        if row is not None:
            return self._open(row.sealed, f"{strategy}/item_key").hex(), False
        key = Ed25519PrivateKey.generate()
        seed = key.private_bytes(
            serialization.Encoding.Raw,
            serialization.PrivateFormat.Raw,
            serialization.NoEncryption(),
        )
        public = key.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        self._tables.put(
            strategy, "item_key", Row(self._seal(seed, f"{strategy}/item_key"), public.hex()), None
        )
        return seed.hex(), True
