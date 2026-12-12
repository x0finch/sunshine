"""The supervisor's share of key intake: read-only keys, approved by the human's passkey."""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Protocol

import jsonschema
import psycopg
from cryptography.hazmat.primitives.asymmetric import ec
from referencing import Registry, Resource

from arb.items.contracts import manifest_hash, read_slots
from arb.obs import zh
from arb.runtime.okx_rest import DeadKey, answered_env
from arb.supervisor import passkey
from arb.supervisor.envelope import ApiKey, check_request, open_envelope
from arb.supervisor.secrets import SecretStore, SecretTables

if TYPE_CHECKING:
    from arb.supervisor.bindings import KeyBindings
    from arb.supervisor.library import LibraryIntake

log = logging.getLogger(__name__)

# What a key binding's outcome starts with when it is left for a later pass
# (`arb.supervisor.bindings.Waits`).
WAITS = "waits"

# In the repository the contracts sit beside apps/; the image copies them to CONTRACTS_DIR.
SCHEMAS = (
    Path(os.environ.get("CONTRACTS_DIR") or Path(__file__).resolve().parents[5] / "contracts")
    / "schemas"
)


@dataclass(frozen=True)
class KeyRequestRow:
    pos: int
    id: str
    role: str
    body: dict[str, Any]
    # None for a library key remove, which carries no envelope.
    envelope: dict[str, Any] | None
    assertion: dict[str, str]


class KeyRequestTables(Protocol):
    def rows(self) -> list[KeyRequestRow]: ...
    def delete(self, pos: int) -> None: ...


class PgKeyRequestTables:
    """The item store as `item_supervisor`: row-level security shows only its own rows."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def rows(self) -> list[KeyRequestRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, id, role, body, envelope, credential_id, authenticator_data, "
                "client_data_json, signature FROM key_requests ORDER BY pos"
            ).fetchall()
        return [
            KeyRequestRow(
                r[0],
                r[1],
                r[2],
                r[3],
                r[4],
                {
                    "credentialId": r[5],
                    "authenticatorData": r[6],
                    "clientDataJson": r[7],
                    "signature": r[8],
                },
            )
            for r in rows
        ]

    def delete(self, pos: int) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute("DELETE FROM key_requests WHERE pos=%s", (pos,))


class Refusals(Protocol):
    def add(self, strategy: str, slot: str, request_id: str, reason: str) -> None: ...


class PgRefusals:
    """The main database as `arb_supervisor`: what the console shows on the key page."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def add(self, strategy: str, slot: str, request_id: str, reason: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO read_key_refusals (request_id, strategy, slot, reason) "
                "VALUES (%s, %s, %s, %s) ON CONFLICT (request_id) DO NOTHING",
                (request_id, strategy, slot, reason),
            )


# The venue's answer about a key: its account, a definite "cannot be used", or None.
KeyAnswer = Mapping[str, Any] | DeadKey | None
KeyCheck = Callable[[ApiKey], KeyAnswer]


def read_key_refusal(config: KeyAnswer, subaccount_uid: str) -> str | None:
    """Why the venue's answer about a key rules it out of a read slot (docs/findings.md).

    `uid` is the account the key belongs to and `mainUid` its main account; the reason names
    which check failed and nothing the venue reported.
    """
    refusal = library_read_key_refusal(config)
    if refusal is not None or not isinstance(config, Mapping):
        return refusal
    if str(config.get("uid", "")) != subaccount_uid:
        return "the key is not of the manifest's subaccount (uid)"
    return None


def env_refusal(config: KeyAnswer, strategy_env: str | None) -> str | None:
    """Why a key the venue answered about may not fill a slot of a strategy enabled for
    `strategy_env`, or None. OKX keeps demo and live keys apart, so a demo key would read
    another account's positions than the one a live strategy trades, and the other way round.
    """
    if strategy_env is None or not isinstance(config, Mapping):
        return None
    key_env = answered_env(config)
    if key_env is None:
        return "OKX's answer does not say which environment the key is for"
    if key_env != strategy_env:
        return f"the key is a {key_env} key and the strategy is enabled for {strategy_env}"
    return None


def library_read_key_refusal(config: KeyAnswer) -> str | None:
    """Why the venue's answer rules a key out of the supervisor's library, before any binding.

    A key sealed to the supervisor is read-only and a subaccount's; which subaccount is
    checked when a slot is bound to it.
    """
    if config is None:
        return "OKX did not answer the key check"
    if isinstance(config, DeadKey):
        return config.reason
    perms = {p.strip() for p in str(config.get("perm", "")).split(",")}
    if "withdraw" in perms:
        return "the key can withdraw"
    if "trade" in perms:
        return "the key can trade"
    if "read_only" not in perms:
        return "the key is not read-only"
    uid = str(config.get("uid", ""))
    if uid == "" or uid == str(config.get("mainUid", "")):
        return "the key is a main account's key"
    return None


def contract_validator(name: str) -> jsonschema.Draft202012Validator:
    schemas = {
        s["$id"]: s for s in (json.loads(p.read_text()) for p in SCHEMAS.glob("*.schema.json"))
    }
    registry: Registry[Any] = Registry().with_resources(
        (i, Resource.from_contents(s)) for i, s in schemas.items()
    )
    root = schemas[f"https://sunshine.local/contracts/{name}.schema.json"]
    return jsonschema.Draft202012Validator(root, registry=registry)


def is_binding(row: KeyRequestRow) -> bool:
    """A key binding (key_binding.schema.json): one row per slot it names, sharing its id."""
    return isinstance(row.body, dict) and row.body.get("type") == "key_binding"


class ReadKeyIntake:
    def __init__(
        self,
        requests: KeyRequestTables,
        secrets: SecretStore,
        tables: SecretTables,
        intake_key: ec.EllipticCurvePrivateKey,
        passkey_config: passkey.PasskeyConfig | None,
        manifest_of: Callable[[str], Mapping[str, Any] | None],
        now: Callable[[], datetime],
        check_key: KeyCheck,
        refusals: Refusals,
        alert: Callable[[str], None],
        library: LibraryIntake | None = None,
        bindings: KeyBindings | None = None,
        strategy_env: Callable[[str], str | None] = lambda _: None,
    ) -> None:
        self._requests = requests
        # The environment each strategy is enabled for; None where it is not known.
        self._strategy_env = strategy_env
        self._secrets = secrets
        self._tables = tables
        self._key = intake_key
        self._passkey = passkey_config
        self._now = now
        # A strategy's manifest last approved; None when it has none.
        self._manifest_of = manifest_of
        self._schema_v2 = contract_validator("key_request.v2")
        # The venue's own word on a key, asked before it is stored.
        self._check_key = check_key
        self._refusals = refusals
        self._alert = alert
        # Library adds and removes come through the same table; they change no strategy.
        self._library = library
        # Key bindings too; the strategies they change are told by `KeyBindings.tick`.
        self._bindings = bindings

    def tick(self) -> list[str]:
        """Handle every waiting request; returns the strategies whose read key changed."""
        changed: list[str] = []
        rows = self._requests.rows()
        decided: set[str] = set()
        for row in rows:
            if self._bindings is not None and is_binding(row):
                if row.id in decided:
                    continue
                decided.add(row.id)
                # One binding, every row of it that reached the supervisor, decided at once.
                group = [r for r in rows if r.id == row.id and is_binding(r)]
                outcome = self._bindings.handle(group)
                if outcome.startswith(WAITS):
                    # Left in place: decided in a later pass, once its registration is.
                    continue
                for r in group:
                    self._requests.delete(r.pos)
                log.warning(f"key binding {row.id[:12]}: {outcome}")
                continue
            if self._library is not None and self._library.is_library(row):
                # Handled either way, like a key request: a refused request is not retried.
                outcome = self._library.handle(row)
                self._requests.delete(row.pos)
                log.warning(f"library request {row.id[:12]}: {outcome}")
                continue
            outcome, strategy = self._handle(row)
            # Handled either way: a refused request is not retried.
            self._requests.delete(row.pos)
            log.warning(f"key request {row.id[:12]}: {outcome}")
            if outcome.startswith("refused") and isinstance(row.body, dict):
                self._refused(row, outcome)
            if strategy is not None:
                changed.append(strategy)
        return changed

    def _refused(self, row: KeyRequestRow, outcome: str) -> None:
        strategy = str(row.body.get("strategy", ""))
        reason = outcome.removeprefix("refused: ")
        # Off the key's path: the key is refused whether or not this is recorded.
        try:
            self._refusals.add(strategy, row.role, row.id, reason)
        except Exception:
            log.exception("a read key refusal could not be recorded")
        self._alert(zh.read_key_refused(strategy, row.role, reason))

    def _handle(self, row: KeyRequestRow) -> tuple[str, str | None]:
        if not isinstance(row.body, dict) or row.body.get("version") != 2:
            return "refused: version 1 is retired: a key fills a slot of a manifest", None
        return self._handle_v2(row)

    def _handle_v2(self, row: KeyRequestRow) -> tuple[str, str | None]:
        """A key for one slot of an approved manifest; only a read slot comes here."""
        slot = row.role
        envelope = row.envelope
        record = {"id": row.id, "body": row.body, "envelopes": {slot: envelope}}
        if envelope is None or not self._schema_v2.is_valid(record):
            return "refused: does not match the contract", None
        body = row.body
        strategy = body["strategy"]
        manifest = self._manifest_of(strategy)
        if manifest is None:
            return f"refused: {strategy} has no approved manifest", None
        if manifest_hash(manifest) != body["manifest"]:
            return "refused: names a manifest that is not the one approved", None
        if body["subaccount"] != manifest["subaccount"]:
            return f"refused: {body['subaccount']} is not the manifest's subaccount", None
        if slot not in read_slots(manifest):
            return f"refused: slot {slot} is not a read slot of the approved manifest", None
        if self._bindings is not None and self._bindings.last(strategy, slot) is not None:
            return (
                f"refused: slot {slot} is bound to the key library: bind a library key to it "
                "instead"
            ), None
        reason = check_request(row.id, body, slot, envelope, self._now(), "supervisor")
        if reason is not None:
            return f"refused: {reason}", None
        return self._store(row, envelope, strategy, slot, str(manifest["subaccount_uid"]))

    def _store(
        self,
        row: KeyRequestRow,
        envelope: Mapping[str, Any],
        strategy: str,
        slot: str,
        subaccount_uid: str,
    ) -> tuple[str, str | None]:
        if self._tables.used(row.id):
            return "refused: request already used", None
        if not passkey.verify(row.id, row.assertion, self._passkey):
            return "refused: passkey did not verify", None
        try:
            key = open_envelope(envelope, self._key, "supervisor")
        except Exception:
            return "refused: envelope did not open", None
        config = self._check_key(key)
        refusal = read_key_refusal(config, subaccount_uid) or env_refusal(
            config, self._strategy_env(strategy)
        )
        if refusal is not None:
            # Not marked used: the venue not answering may pass on a later attempt.
            return f"refused: {refusal}", None
        expires = datetime.fromisoformat(row.body["expires_at"].replace("Z", "+00:00"))
        self._tables.mark_used(row.id, expires)
        self._secrets.put_read_key(strategy, key, row.id, slot, answered_env(config))
        return f"read key {key.fingerprint()} stored for {strategy} slot {slot}", strategy
