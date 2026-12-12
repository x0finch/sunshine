"""Strategies an agent proposes: their manifests, code and settings, and what must hold first.

The supervisor trusts no row here. A registration names a manifest by its hash and carries
the manifest itself; the human's passkey covers that hash. The stored manifest, code bundle
and settings are read only to find the content of a hash, and each is hashed again before it
is used, so a changed row is the same as a missing one.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg
import rfc8785

from arb.config import CONFIG_DIR
from arb.items.codec import body_hash
from arb.items.contracts import (
    bundle_hash,
    bundle_problems,
    manifest_hash,
    manifest_problems,
    read_slots,
    registration_v2_problems,
    subaccount_uid_problem,
)
from arb.supervisor import passkey
from arb.supervisor.state import Facts, derive

# The settings a hosted strategy receives; far larger is not configuration.
MAX_SETTINGS_BYTES = 64 * 1024
RISK_FILE = re.compile(r"^risk(\.[a-z0-9_-]{1,48})?\.yaml$")


class ManifestStore(Protocol):
    """Rows by hash, as stored; None when there is no row."""

    def manifest(self, hash_: str) -> Any: ...
    def bundle(self, hash_: str) -> Any: ...
    def settings(self, hash_: str) -> Any: ...


class PgManifestStore:
    """The main database through an account that may read these tables and nothing else."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def _one(self, table: str, hash_: str) -> Any:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(f"SELECT body FROM {table} WHERE hash=%s", (hash_,)).fetchone()
        return None if r is None else r[0]

    def manifest(self, hash_: str) -> Any:
        return self._one("manifests", hash_)

    def bundle(self, hash_: str) -> Any:
        return self._one("code_bundles", hash_)

    def settings(self, hash_: str) -> Any:
        return self._one("strategy_settings", hash_)


def stored_manifest(store: ManifestStore, hash_: str) -> dict[str, Any] | None:
    body = store.manifest(hash_)
    if not isinstance(body, dict) or manifest_problems(body) or manifest_hash(body) != hash_:
        return None
    return body


def stored_bundle(store: ManifestStore, hash_: str) -> dict[str, Any] | None:
    body = store.bundle(hash_)
    if not isinstance(body, dict) or bundle_problems(body) or bundle_hash(body) != hash_:
        return None
    return body


def settings_problems(settings: Any) -> list[str]:
    if not isinstance(settings, dict):
        return ["settings: not an object"]
    size = len(rfc8785.dumps(settings))
    if size > MAX_SETTINGS_BYTES:
        return [f"settings: {size} bytes, more than {MAX_SETTINGS_BYTES}"]
    return []


def stored_settings(store: ManifestStore, hash_: str) -> dict[str, Any] | None:
    body = store.settings(hash_)
    if settings_problems(body) or body_hash(body) != hash_:
        return None
    assert isinstance(body, dict)
    return body


def risk_file_problem(risk: Mapping[str, str]) -> str | None:
    """Why the manifest's risk file is not the one in this release, or None."""
    name = risk["name"]
    if not RISK_FILE.match(name):
        return f"risk file {name} is not a risk file name"
    path = CONFIG_DIR / name
    if not path.is_file():
        return f"risk file {name} is not in the release"
    if hashlib.sha256(path.read_bytes()).hexdigest() != risk["hash"]:
        return f"risk file {name} in the release has another hash"
    return None


def risk_file_text(name: str) -> tuple[str, str] | None:
    """A risk file of this release as its hash and text, for a human to read; None when no
    risk file has that name. Read-only: nothing here writes a limit."""
    if not RISK_FILE.match(name):
        return None
    path = CONFIG_DIR / name
    if not path.is_file():
        return None
    data = path.read_bytes()
    try:
        return hashlib.sha256(data).hexdigest(), data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def publish_risk_files(dsn: str) -> list[str]:
    """Write this release's risk files to the main database, for the console: it checks a
    manifest's risk file against them and shows them to the human approving. Files no longer
    in the release are removed. Returns the names written."""
    found = {}
    for path in sorted(CONFIG_DIR.glob("risk*.yaml")):
        read = risk_file_text(path.name)
        if read is not None:
            found[path.name] = read
    with psycopg.connect(dsn) as conn:
        conn.execute("DELETE FROM risk_files WHERE NOT (name = ANY(%s))", (list(found),))
        for name, (hash_, text) in found.items():
            conn.execute(
                "INSERT INTO risk_files (name, text, hash) VALUES (%s, %s, %s) "
                "ON CONFLICT (name) DO UPDATE SET text = EXCLUDED.text, hash = EXCLUDED.hash, "
                "written_at = now()",
                (name, text, hash_),
            )
    return list(found)


def publish_approval_passkey(dsn: str, credential_id: str | None) -> None:
    """Write which approval passkey this supervisor was deployed with, for the console to show."""
    with psycopg.connect(dsn) as conn:
        conn.execute(
            "INSERT INTO approval_passkey (credential_id) VALUES (%s) "
            "ON CONFLICT (one) DO UPDATE SET credential_id = EXCLUDED.credential_id, "
            "written_at = now()",
            (credential_id,),
        )


def content_problem(manifest: Mapping[str, Any], store: ManifestStore) -> str | None:
    """Why what the manifest names cannot be found as approved, or None."""
    risk = risk_file_problem(manifest["risk"])
    if risk is not None:
        return risk
    if manifest["mode"] == "hosted":
        if stored_bundle(store, manifest["code"]["hash"]) is None:
            return f"code {manifest['code']['hash'][:12]} is not stored"
        if stored_settings(store, manifest["settings_hash"]) is None:
            return f"settings {manifest['settings_hash'][:12]} are not stored"
    return None


def previous_problem(manifest: Mapping[str, Any], last_approved: str | None) -> str | None:
    """The contract's rule for `previous`: no two versions replace the same one."""
    if manifest_hash(manifest) == last_approved:
        return None
    if manifest["previous"] != last_approved:
        if last_approved is None:
            return "names a previous manifest, but none was approved for this strategy"
        return "does not replace the manifest last approved"
    return None


@dataclass(frozen=True)
class Candidate:
    """What the registration's checks need to know of the strategy it names."""

    kind: str
    subaccount: str
    item_public_key: str | None
    last_approved: str | None
    # Another strategy that holds this subaccount, by what the supervisor itself holds.
    subaccount_owner: str | None = None
    # The manifest last approved for each strategy, this one included, by what the supervisor
    # itself holds; None where the stored manifest of that hash cannot be read.
    held: Mapping[str, Mapping[str, Any] | None] = field(default_factory=dict)
    # The environment it is enabled for now; None while it is taken off.
    live_env: str | None = None


def check_registration_v2(
    rid: str,
    body: Mapping[str, Any],
    assertion: Mapping[str, str],
    strategy: Candidate | None,
    store: ManifestStore,
    passkey_config: passkey.PasskeyConfig | None,
    now: datetime,
    max_lifetime: timedelta,
) -> str | None:
    """Why this version 2 registration may not be acted on, or None."""
    problems = registration_v2_problems({"id": rid, "body": dict(body)})
    if problems:
        return f"does not match the contract ({problems[0]})"
    expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
    if expires <= now:
        return "expired"
    if expires - now > max_lifetime:
        return "expires too late"
    if strategy is None:
        return f"{body['strategy']} is not in the strategy list"
    if strategy.kind != "agent":
        return f"{body['strategy']} is registered without a manifest (version 1)"
    if body["action"] == "enable":
        # One environment at a time, as at the signer: a move is a disable, then an enable.
        if strategy.live_env is not None and strategy.live_env != body["env"]:
            return (
                f"{body['strategy']} is live for {strategy.live_env}: take it off before "
                f"enabling it for {body['env']}"
            )
        if body["item_public_key"] != strategy.item_public_key:
            return "item key does not match the strategy's"
        manifest = body["manifest"]
        mh = manifest_hash(manifest)
        if stored_manifest(store, mh) != manifest:
            return f"manifest {mh[:12]} is not the one stored"
        if manifest["subaccount"] != strategy.subaccount:
            return "subaccount does not match the strategy's"
        if strategy.subaccount_owner is not None:
            return f"subaccount {strategy.subaccount} belongs to {strategy.subaccount_owner}"
        reason = uid_problem(manifest, strategy.held)
        if reason is not None:
            return reason
        reason = previous_problem(manifest, strategy.last_approved)
        if reason is not None:
            return reason
        reason = content_problem(manifest, store)
        if reason is not None:
            return reason
    elif body["manifest_hash"] != strategy.last_approved:
        return "names a manifest that is not the live one"
    if not passkey.verify(rid, assertion, passkey_config):
        return "passkey did not verify"
    return None


def uid_problem(
    manifest: Mapping[str, Any], held: Mapping[str, Mapping[str, Any] | None]
) -> str | None:
    """Why the manifest's `subaccount_uid` is not its strategy's to use, or None.

    A held manifest that cannot be read leaves its uid unknown, so nothing is approved on any
    uid until it can be.
    """
    readable: dict[str, Mapping[str, Any]] = {}
    for name, held_manifest in held.items():
        if held_manifest is None:
            return (
                f"the manifest approved for {name} cannot be read, so its subaccount uid is unknown"
            )
        readable[name] = held_manifest
    return subaccount_uid_problem(manifest, readable)


@dataclass(frozen=True)
class AgentRun:
    """Everything an approved agent strategy starts with, each read by its approved hash."""

    manifest: dict[str, Any]
    bundle: dict[str, Any] | None
    settings: dict[str, Any] | None


def prepare(
    approved_hash: str,
    subaccount: str,
    store: ManifestStore,
    read_key_held: Callable[[str], bool],
    read_binding: Callable[[str], bool | None] = lambda slot: None,
) -> AgentRun | str:
    """The run of an approved manifest, or why it cannot start yet.

    `read_key_held` says whether a read slot has a key request version 2 key, `read_binding`
    whether its library binding is in force (None for a slot never bound); `derive` decides.
    """
    manifest = stored_manifest(store, approved_hash)
    if manifest is None:
        return f"approved manifest {approved_hash[:12]} is not stored"
    if manifest["subaccount"] != subaccount:
        return "subaccount does not match the approved manifest's"
    slots = read_slots(manifest)
    # No trade slots: a process does not wait for its trade keys, its items do (at the signer).
    state = derive(
        Facts(
            enabled=True,
            approved=approved_hash,
            read_slots=slots,
            read_keys=frozenset(slot for slot in slots if read_key_held(slot)),
            read_bindings={
                slot: bound for slot in slots if (bound := read_binding(slot)) is not None
            },
        )
    )
    if state.state == "waiting_for_keys":
        return f"waits for read keys: {', '.join(state.slots)}"
    reason = content_problem(manifest, store)
    if reason is not None:
        return reason
    if manifest["mode"] != "hosted":
        return AgentRun(manifest, None, None)
    return AgentRun(
        manifest,
        stored_bundle(store, manifest["code"]["hash"]),
        stored_settings(store, manifest["settings_hash"]),
    )
