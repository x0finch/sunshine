"""Strategies an agent proposes: their manifests and code, and what must hold first.

The supervisor trusts no row here. A registration carries the manifest itself; the human's
passkey covers it. The stored manifest and code bundle are read only to find the content of a
hash, and each is hashed again before it is used, so a changed row is the same as a missing one.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Protocol

import psycopg

from arb.config import CONFIG_DIR
from arb.items.contracts import (
    bundle_hash,
    bundle_problems,
    is_hosted,
    manifest_hash,
    manifest_problems,
    registration_problems,
    subaccount_uid_problem,
)
from arb.supervisor import passkey

RISK_FILE = re.compile(r"^risk(\.[a-z0-9_-]{1,48})?\.yaml$")
# The settings a hosted strategy reads, a file of its code bundle.
SETTINGS_FILE = "settings.json"


class ManifestStore(Protocol):
    """Rows by hash, as stored; None when there is no row."""

    def manifest(self, hash_: str) -> Any: ...
    def bundle(self, hash_: str) -> Any: ...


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


def bundle_settings(bundle: Mapping[str, Any]) -> dict[str, Any] | None:
    """The bundle's settings file as an object; {} without one, None when it is not one."""
    text = bundle["files"].get(SETTINGS_FILE)
    if text is None:
        return {}
    try:
        settings = json.loads(text)
    except ValueError:
        return None
    return settings if isinstance(settings, dict) else None


# As the main database's check on builtin_files.name allows.
BUILTIN_FILE = re.compile(r"^(arb/[a-z0-9_/]{1,120}\.py|config/strategy\.[a-z0-9_-]{1,48}\.yaml)$")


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


def builtin_files() -> dict[str, tuple[str, str]]:
    """The engine's own modules and strategy settings files in this release, by the name a
    strategy's code refers to them with, as their hash and text."""
    import arb

    package = Path(arb.__file__).parent
    paths = {f"arb/{p.relative_to(package).as_posix()}": p for p in package.rglob("*.py")}
    paths |= {f"config/{p.name}": p for p in CONFIG_DIR.glob("strategy.*.yaml")}
    found = {}
    for name, path in sorted(paths.items()):
        if not BUILTIN_FILE.match(name):
            continue
        data = path.read_bytes()
        try:
            found[name] = (hashlib.sha256(data).hexdigest(), data.decode("utf-8"))
        except UnicodeDecodeError:
            continue
    return found


def publish_builtin_files(dsn: str) -> int:
    """Write this release's built-in files to the main database, for the console to show next
    to a version that refers to them. Files no longer in the release are removed. Returns how
    many were written."""
    found = builtin_files()
    with psycopg.connect(dsn) as conn:
        conn.execute("DELETE FROM builtin_files WHERE NOT (name = ANY(%s))", (list(found),))
        for name, (hash_, text) in found.items():
            conn.execute(
                "INSERT INTO builtin_files (name, text, hash) VALUES (%s, %s, %s) "
                "ON CONFLICT (name) DO UPDATE SET text = EXCLUDED.text, hash = EXCLUDED.hash, "
                "written_at = now() WHERE builtin_files.hash <> EXCLUDED.hash",
                (name, text, hash_),
            )
    return len(found)


def publish_approval_passkey(dsn: str, credential_id: str | None) -> None:
    """Write which approval passkey this supervisor was deployed with, for the console to show."""
    with psycopg.connect(dsn) as conn:
        conn.execute(
            "INSERT INTO approval_passkey (credential_id) VALUES (%s) "
            "ON CONFLICT (one) DO UPDATE SET credential_id = EXCLUDED.credential_id, "
            "written_at = now()",
            (credential_id,),
        )


@dataclass(frozen=True)
class Candidate:
    """What the registration's checks need to know of the strategy it names."""

    kind: str
    item_public_key: str | None
    # The manifest it runs now, by hash; None while it is taken off.
    live_hash: str | None = None
    # The environment it is enabled for now; None while it is taken off.
    live_env: str | None = None
    # The venue uid of each strategy enabled now, this one included.
    held_uids: Mapping[str, str] = field(default_factory=dict)


# Why the strategy's read key may not serve it, or None: asked of the key library, which asks
# the venue (`arb.supervisor.readkeys`).
ReadKeyCheck = Callable[[str, str, str, str], str | None]


def check_registration(
    rid: str,
    body: Mapping[str, Any],
    assertion: Mapping[str, str],
    strategy: Candidate | None,
    store: ManifestStore,
    passkey_config: passkey.PasskeyConfig | None,
    now: datetime,
    max_lifetime: timedelta,
    read_key_refusal: ReadKeyCheck,
) -> str | None:
    """Why this registration may not be acted on, or None."""
    problems = registration_problems({"id": rid, "body": dict(body)})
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
        if is_hosted(manifest) and stored_bundle(store, manifest["code"]["hash"]) is None:
            return f"code {manifest['code']['hash'][:12]} is not stored"
        reason = subaccount_uid_problem(body, strategy.held_uids)
        if reason is not None:
            return reason
        if not passkey.verify(rid, assertion, passkey_config):
            return "passkey did not verify"
        # The venue last: it is asked only about a key a human signed for.
        return read_key_refusal(
            body["strategy"], body["keys"]["read"], body["subaccount_uid"], body["env"]
        )
    if body["manifest_hash"] != strategy.live_hash:
        return "names a manifest that is not the live one"
    if not passkey.verify(rid, assertion, passkey_config):
        return "passkey did not verify"
    return None


@dataclass(frozen=True)
class AgentRun:
    """Everything an approved agent strategy starts with, each read by its approved hash."""

    manifest: dict[str, Any]
    bundle: dict[str, Any] | None
    settings: dict[str, Any] | None


def prepare(approved_hash: str, store: ManifestStore) -> AgentRun | str:
    """The run of an approved manifest, or why it cannot start."""
    manifest = stored_manifest(store, approved_hash)
    if manifest is None:
        return f"approved manifest {approved_hash[:12]} is not stored"
    if not is_hosted(manifest):
        return AgentRun(manifest, None, None)
    bundle = stored_bundle(store, manifest["code"]["hash"])
    if bundle is None:
        return f"code {manifest['code']['hash'][:12]} is not stored"
    settings = bundle_settings(bundle)
    if settings is None:
        return f"{SETTINGS_FILE} of code {manifest['code']['hash'][:12]} is not a JSON object"
    return AgentRun(manifest, bundle, settings)
