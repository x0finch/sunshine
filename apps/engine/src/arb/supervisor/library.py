"""The supervisor's key library: read-only keys a human adds and removes with the passkey.

A library key serves no strategy until a human's enable names it as the strategy's read-only
key (`arb.supervisor.readkeys`). Each add or remove is a `library_key` record (contracts/README.md,
"Key library") in the item store's `key_requests`, and every outcome is a status row the
console reads.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, Protocol

import psycopg
from cryptography.hazmat.primitives.asymmetric import ec

from arb.items.contracts import library_key_problems, library_status_problems, opened_key_problem
from arb.obs import zh
from arb.runtime.okx_rest import answered_env
from arb.supervisor import passkey
from arb.supervisor.envelope import open_envelope
from arb.supervisor.intake import KeyAnswer, KeyCheck, KeyRequestRow, library_read_key_refusal
from arb.supervisor.secrets import SecretStore

if TYPE_CHECKING:
    from arb.supervisor.readkeys import ReadKeys

log = logging.getLogger(__name__)

# The longest a library add or remove may stay usable, as for registrations and
# resumes (strategies.py, resume.py): one the console held back is not acted on much later.
MAX_LIFETIME = timedelta(minutes=15)
NO_ANSWER = "OKX did not answer the key check"

STATUS_COLUMNS = (
    "key_id, state, reason, checked_at, request, uid, is_main, perm, ip, okx_label, acct_type, "
    "bound_strategy, env"
)


@dataclass(frozen=True)
class Reported:
    """What the venue said of a key, as the console shows it (never typed by a human)."""

    uid: str
    is_main: bool
    perm: tuple[str, ...]
    ip: tuple[str, ...]
    okx_label: str
    acct_type: str
    # The OKX environment whose endpoint answered; None in a status written before it was asked.
    env: str | None = None


@dataclass(frozen=True)
class Status:
    key_id: str
    state: str
    reason: str | None
    checked_at: datetime
    request: str
    reported: Reported | None
    # The strategy the key serves as its read-only key; only a stored key serves one.
    bound: str | None = None

    def record(self) -> dict[str, Any]:
        """The status as contracts/schemas/library_status.schema.json writes it."""
        r = self.reported
        return {
            "version": 1,
            "type": "library_status",
            "key_id": self.key_id,
            "holder": "supervisor",
            "venue": "okx",
            "state": self.state,
            "reason": self.reason,
            "checked_at": self.checked_at.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "request": self.request,
            "reported": None
            if r is None
            else {
                "uid": r.uid,
                "is_main": r.is_main,
                "perm": list(r.perm),
                "ip": list(r.ip),
                "okx_label": r.okx_label,
                "acct_type": r.acct_type,
                **({} if r.env is None else {"env": r.env}),
            },
            "bound": None
            if self.bound is None or self.state != "stored"
            else {"strategy": self.bound},
        }


def _split(value: Any) -> tuple[str, ...]:
    return tuple(dict.fromkeys(p.strip() for p in str(value or "").split(",") if p.strip()))


def reported(config: KeyAnswer) -> Reported | None:
    """The venue's answer as labels; None when it did not answer, said the key cannot be used,
    or its answer does not fit the status contract."""
    if not isinstance(config, Mapping):
        return None
    uid = str(config.get("uid", ""))
    labels = Reported(
        uid=uid,
        is_main=uid == "" or uid == str(config.get("mainUid", "")),
        perm=_split(config.get("perm")),
        ip=_split(config.get("ip")),
        # The status contract keeps 100 characters of the note: a longer one is cut, not refused.
        okx_label=str(config.get("label", ""))[:100],
        acct_type=str(config.get("type", "")),
        env=answered_env(config),
    )
    probe = Status("0" * 64, "refused", "probe", datetime(2000, 1, 1), "0" * 64, labels)
    return labels if not library_status_problems(probe.record()) else None


class LibraryTables(Protocol):
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...
    def sealed(self) -> dict[str, str]: ...
    def statuses(self) -> list[Status]: ...

    def store(self, sealed: str, status: Status, expires_at: datetime) -> None:
        """Hold the sealed key, mark the request used and write its status, all or nothing."""
        ...

    def remove(self, status: Status, expires_at: datetime) -> None:
        """Drop the sealed key, mark the request used and write its status, all or nothing."""
        ...

    def report(self, status: Status) -> None:
        """Write a status for a key that is not held; a held key's row stays as it is."""
        ...

    def update(self, statuses: list[Status]) -> None:
        """Write held keys' statuses, all or nothing."""
        ...


def _status_row(s: Status) -> tuple[Any, ...]:
    r = s.reported
    labels: tuple[Any, ...] = (
        (None,) * 6
        if r is None
        else (r.uid, r.is_main, list(r.perm), list(r.ip), r.okx_label, r.acct_type)
    )
    bound = None if s.state != "stored" else s.bound
    env = None if r is None else r.env
    return (s.key_id, s.state, s.reason, s.checked_at, s.request, *labels, bound, env)


_UPSERT_STATUS = (
    f"INSERT INTO library_status ({STATUS_COLUMNS}) "
    "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (key_id) DO UPDATE SET "
    + ", ".join(f"{c}=EXCLUDED.{c}" for c in STATUS_COLUMNS.split(", ")[1:])
)


class PgLibraryTables:
    """The main database as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def used(self, request_id: str) -> bool:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute("SELECT 1 FROM key_requests_used WHERE id=%s", (request_id,))
            return r.fetchone() is not None

    def sealed(self) -> dict[str, str]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute("SELECT key_id, sealed FROM library_keys ORDER BY 1").fetchall()
        return {r[0]: r[1] for r in rows}

    def statuses(self) -> list[Status]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(f"SELECT {STATUS_COLUMNS} FROM library_status ORDER BY 1")
            return [
                Status(
                    r[0],
                    r[1],
                    r[2],
                    r[3],
                    r[4],
                    None
                    if r[5] is None
                    else Reported(r[5], r[6], tuple(r[7]), tuple(r[8]), r[9], r[10], r[12]),
                    r[11],
                )
                for r in rows.fetchall()
            ]

    def mark_used(self, request_id: str, expires_at: datetime) -> None:
        with psycopg.connect(self._dsn) as conn:
            self._mark_used(conn, request_id, expires_at)

    @staticmethod
    def _mark_used(conn: psycopg.Connection[Any], request_id: str, expires_at: datetime) -> None:
        conn.execute("DELETE FROM key_requests_used WHERE expires_at < now()")
        conn.execute(
            "INSERT INTO key_requests_used (id, expires_at) VALUES (%s,%s)",
            (request_id, expires_at),
        )

    def store(self, sealed: str, status: Status, expires_at: datetime) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(_UPSERT_STATUS, _status_row(status))
            conn.execute(
                "INSERT INTO library_keys (key_id, sealed, request) VALUES (%s,%s,%s) "
                "ON CONFLICT (key_id) DO UPDATE SET sealed=EXCLUDED.sealed, "
                "request=EXCLUDED.request, stored_at=now()",
                (status.key_id, sealed, status.request),
            )
            self._mark_used(conn, status.request, expires_at)

    def remove(self, status: Status, expires_at: datetime) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute("DELETE FROM library_keys WHERE key_id=%s", (status.key_id,))
            conn.execute(_UPSERT_STATUS, _status_row(status))
            self._mark_used(conn, status.request, expires_at)

    def report(self, status: Status) -> None:
        with psycopg.connect(self._dsn) as conn:
            # Locks the key's row, if held, until this commits: a refusal never lands on a
            # key stored at the same moment.
            held = conn.execute(
                "SELECT 1 FROM library_keys WHERE key_id=%s FOR UPDATE", (status.key_id,)
            ).fetchone()
            if held is None:
                conn.execute(_UPSERT_STATUS, _status_row(status))

    def update(self, statuses: list[Status]) -> None:
        with psycopg.connect(self._dsn) as conn:
            for s in statuses:
                conn.execute(_UPSERT_STATUS, _status_row(s))


class LibraryIntake:
    """Adds and removes read-only keys addressed to the supervisor, each signed by the human."""

    def __init__(
        self,
        tables: LibraryTables,
        secrets: SecretStore,
        intake_key: ec.EllipticCurvePrivateKey,
        passkey_config: passkey.PasskeyConfig | None,
        now: Callable[[], datetime],
        check_key: KeyCheck,
        alert: Callable[[str], None],
        read_keys: ReadKeys | None = None,
    ) -> None:
        self._tables = tables
        self._secrets = secrets
        self._key = intake_key
        self._passkey = passkey_config
        self._now = now
        # The venue's own word on a key, asked before it is stored.
        self._check_key = check_key
        self._alert = alert
        # Which strategy each key serves; None before it is wired in.
        self.read_keys = read_keys

    @staticmethod
    def is_library(row: KeyRequestRow) -> bool:
        return isinstance(row.body, dict) and row.body.get("type") == "library_key"

    def start(self) -> list[Status]:
        """The held keys' status, once each sealed copy is shown to open under its own id.

        One that does not open is reported, never dropped: a human decides what to do with it.
        """
        for key_id, sealed in self._tables.sealed().items():
            try:
                opened = self._secrets.open_library_key(key_id, sealed)
                problem = opened_key_problem({"key_id": key_id}, opened.api_key)
            except Exception:
                problem = "the sealed copy does not open"
            if problem is not None:
                log.error(f"library key {key_id[:12]}: {problem}")
                self._alert(zh.library_key_unusable(key_id[:12], problem))
        return self._tables.statuses()

    def handle(self, row: KeyRequestRow) -> str:
        """Decide one request; the outcome is logged by the caller and the row deleted."""
        record: dict[str, Any] = {"id": row.id, "body": row.body}
        if row.envelope is not None:
            record["envelope"] = row.envelope
        if library_key_problems(record):
            return self._refused(row, None, "does not match the contract")
        body = row.body
        if body["recipient"] != "supervisor":
            return self._refused(row, None, f"addressed to the {body['recipient']}")
        key_id = body["key_id"]
        expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
        if expires <= self._now():
            return self._refused(row, key_id, "expired")
        if expires - self._now() > MAX_LIFETIME:
            return self._refused(row, key_id, "expires too late")
        if self._tables.used(row.id):
            return self._refused(row, key_id, "request already used")
        if not passkey.verify(row.id, row.assertion, self._passkey):
            return self._refused(row, key_id, "passkey did not verify")
        # The human signed it: from here a refusal uses the request up, unless OKX did not
        # answer, as at the signer.
        if body["action"] == "remove":
            return self._remove(row, key_id, expires)
        if row.envelope is None:
            return self._refused(row, key_id, "does not match the contract")
        return self._add(row, row.envelope, key_id, expires)

    def _add(
        self, row: KeyRequestRow, envelope: Mapping[str, Any], key_id: str, expires: datetime
    ) -> str:
        try:
            key = open_envelope(envelope, self._key, "supervisor")
        except Exception:
            return self._refused(row, key_id, "envelope did not open", used=expires)
        problem = opened_key_problem(row.body, key.api_key)
        if problem is not None:
            return self._refused(row, key_id, problem, used=expires)
        config = self._check_key(key)
        if config is None:
            # Not used up: the venue not answering may pass on a later attempt.
            return self._refused(row, key_id, NO_ANSWER)
        labels = reported(config)
        refusal = library_read_key_refusal(config)
        if refusal is None and labels is None:
            refusal = "OKX's answer about the key does not fit the status contract"
        if refusal is not None:
            return self._refused(row, key_id, refusal, labels, used=expires)
        bound = None if self.read_keys is None else self.read_keys.serving(key_id)
        status = Status(key_id, "stored", None, self._now(), row.id, labels, bound)
        self._tables.store(self._secrets.seal_library_key(key_id, key), status, expires)
        return f"library key {key.fingerprint()} stored"

    def _bound_refusal(self, key_id: str) -> str | None:
        """Why the key may not be removed, or None: a key serving an enabled strategy stays
        until the human takes the strategy off."""
        return None if self.read_keys is None else self.read_keys.removal_refusal(key_id)

    def _remove(self, row: KeyRequestRow, key_id: str, expires: datetime) -> str:
        refusal = self._bound_refusal(key_id)
        if refusal is not None:
            # Used up: replayed after the strategy is taken off, it would remove the key
            # without a fresh signature.
            return self._refused(row, key_id, refusal, used=expires)
        held = key_id in self._tables.sealed()
        reason = None if held else "the key was not in the library"
        self._tables.remove(Status(key_id, "removed", reason, self._now(), row.id, None), expires)
        return f"library key {key_id[:12]} " + ("removed" if held else f"not removed: {reason}")

    def _refused(
        self,
        row: KeyRequestRow,
        key_id: str | None,
        reason: str,
        labels: Reported | None = None,
        used: datetime | None = None,
    ) -> str:
        """A refusal stores nothing. It is a status row only for a well-formed request to the
        supervisor about a key it does not hold: an unchecked record never changes what a held
        key's row says. `used`, the request's expiry, uses the request up: given once the
        passkey verified, it never passes later."""
        if used is not None:
            self._tables.mark_used(row.id, used)
        if key_id is not None:
            status = Status(key_id, "refused", reason, self._now(), row.id, labels)
            # Off the key's path: the request is refused whether or not this is recorded.
            try:
                self._tables.report(status)
            except Exception:
                log.exception("a library key refusal could not be recorded")
        self._alert(zh.library_key_refused((key_id or "")[:12], reason))
        return f"refused: {reason}"
