"""Passkey-signed requests the supervisor carries out after the approval hold (#72 phase 3).

Every operator action from the console follows one pattern: the console stores a request signed
with the passkey in the item store; the supervisor checks it in full and verifies the passkey
itself, holds it for the approval hold, during which a human may undo it without a signature
(`request_undos`), and only then acts. Each request acts once, whether it was carried out,
refused or undone; a human asks again with a new one.

Holds are kept in memory: after a restart a request still unused and unexpired is held again in
full. One request per strategy is held at a time for each kind of request.
"""

from __future__ import annotations

import logging
from abc import ABC, abstractmethod
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

import psycopg
from psycopg import sql

from arb.obs import zh
from arb.supervisor import passkey

log = logging.getLogger(__name__)

# The longest a request may stay usable, as for registrations.
MAX_LIFETIME = timedelta(minutes=15)
_NEVER = datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC)
_LONG_AGO = datetime.min.replace(tzinfo=UTC)


@dataclass(frozen=True)
class SignedRow:
    pos: int
    id: str
    body: dict[str, Any]
    assertion: dict[str, str]


class SignedRows(Protocol):
    def after(self, pos: int) -> list[SignedRow]: ...


class Undos(Protocol):
    def undone(self, ids: list[str]) -> set[str]:
        """Which of these requests a human undid."""
        ...


class Used(Protocol):
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...


class PgSignedRows:
    """One table of signed requests in the item store, read as `item_supervisor`."""

    def __init__(self, dsn: str, table: str) -> None:
        self._dsn = dsn
        self._query = sql.SQL(
            "SELECT pos, id, body, credential_id, authenticator_data, client_data_json, "
            "signature FROM {} WHERE pos > %s ORDER BY pos"
        ).format(sql.Identifier(table))

    def after(self, pos: int) -> list[SignedRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(self._query, (pos,)).fetchall()
        return [
            SignedRow(
                r[0],
                r[1],
                r[2],
                {
                    "credentialId": r[3],
                    "authenticatorData": r[4],
                    "clientDataJson": r[5],
                    "signature": r[6],
                },
            )
            for r in rows
        ]


class Outcomes(Protocol):
    def record(self, request_id: str, strategy: str, outcome: str, reason: str | None) -> None:
        """Appends what became of a request, for the console to show; the first record stays."""
        ...


class PgOutcomes:
    """`request_outcomes` in the item store, appended as `item_supervisor` (#72).

    Display only: the console shows the human what became of a request; nothing reads it to
    decide anything.
    """

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def record(self, request_id: str, strategy: str, outcome: str, reason: str | None) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) "
                "VALUES (%s, %s, 'supervisor', %s, %s) ON CONFLICT DO NOTHING",
                (request_id, strategy, outcome, None if reason is None else reason[:500]),
            )


class PgUndos:
    """`request_undos` in the item store, read as `item_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def undone(self, ids: list[str]) -> set[str]:
        if not ids:
            return set()
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT request FROM request_undos WHERE request = ANY(%s)", (ids,)
            ).fetchall()
        return {r[0] for r in rows}


@dataclass
class _Held:
    row: SignedRow
    until: datetime
    # Why carrying it out failed last, while it is tried again each tick.
    failed: str | None = None


class HeldRequests(ABC):
    """Takes signed requests into the hold, drops undone ones and acts on the rest once."""

    # How the log names one request, such as "close request".
    what = "request"
    # How the notices name what it does, such as "平仓".
    words = "请求"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
    ) -> None:
        self._rows = rows
        self._outcomes = outcomes
        self._undos = undos
        self._used = used
        self._config = config
        self._hold = hold
        self._now = now
        self._alert = alert
        self._pos = 0
        # Rows that could not be taken, alerted once each.
        self._failing: set[str] = set()
        self._held: dict[str, _Held] = {}

    # What each kind of request adds.

    @abstractmethod
    def problems(self, row: SignedRow) -> list[str]:
        """The contract's problems with the request, its id as its body's hash included."""

    @abstractmethod
    def refusal(self, row: SignedRow) -> str | None:
        """Why the request may not be held, beyond the contract, expiry, use and passkey."""

    def release_refusal(self, row: SignedRow) -> str | None:
        """Why the request may not act now that its hold ended; by default the same checks."""
        return self.refusal(row)

    @abstractmethod
    def act(self, row: SignedRow) -> str | None:
        """Carries the request out; why it could not, or None."""

    @abstractmethod
    def held_text(self, row: SignedRow, seconds: int) -> str: ...
    @abstractmethod
    def refused_text(self, row: SignedRow, refusal: str) -> str: ...
    @abstractmethod
    def undone_text(self, row: SignedRow) -> str: ...
    @abstractmethod
    def done_text(self, row: SignedRow) -> str: ...

    # The pattern.

    def holds(self, request_id: str) -> bool:
        return request_id in self._held

    def tick(self) -> list[SignedRow]:
        """Takes new requests into the hold, drops the undone ones and carries out those whose
        hold ended; returns the requests carried out."""
        for row in self._rows.after(self._pos):
            try:
                self._take(row)
            except Exception as error:
                # The position stays before the row, so it is read again next tick: a request
                # skipped here would leave the human waiting on something nobody holds.
                log.exception(f"{self.what} {row.id[:12]}: could not be taken")
                if row.id not in self._failing:
                    self._failing.add(row.id)
                    self._alert(zh.request_failing(self.words, strategy_of(row.body), error))
                break
            self._failing.discard(row.id)
            self._pos = row.pos
        if self._held:
            for request_id in sorted(self._undos.undone(list(self._held))):
                held = self._held.pop(request_id, None)
                if held is not None:
                    self._done(held.row)
                    log.warning(f"{self.what} {request_id[:12]}: undone")
                    self._alert(self.undone_text(held.row))
                    self._record(held.row, "undone")
        done: list[SignedRow] = []
        now = self._now()
        for request_id, held in list(self._held.items()):
            if held.until > now:
                continue
            try:
                carried = self._release(held, now)
            except Exception as error:
                # Kept in the hold and tried again each tick until it expires: a request lost
                # here would leave the human believing it acts while nothing happens.
                log.exception(f"{self.what} {request_id[:12]}: could not be carried out")
                if held.failed is None:
                    self._alert(zh.request_failing(self.words, strategy_of(held.row.body), error))
                held.failed = str(error) or type(error).__name__
                continue
            del self._held[request_id]
            if carried:
                done.append(held.row)
        return done

    def _take(self, row: SignedRow) -> None:
        if row.id in self._held or self._used.used(row.id):
            return
        if expires_at(row.body, never=True) <= self._now():
            # Old rows read again after a restart, once their used marks were pruned:
            # nobody is waiting on them, so they are not alerted again.
            log.info(f"{self.what} {row.id[:12]}: expired before it was looked at")
            return
        refusal = self._refusal(row)
        if refusal is not None:
            self._refuse(row, refusal)
            return
        self._held[row.id] = _Held(row, self._now() + self._hold)
        log.warning(f"{self.what} {row.id[:12]}: held")
        self._alert(self.held_text(row, int(self._hold.total_seconds())))

    def _refusal(self, row: SignedRow) -> str | None:
        problems = self.problems(row)
        if problems:
            return f"does not match the contract ({problems[0]})"
        now = self._now()
        expires = expires_at(row.body)
        if expires <= now:
            return "expired"
        if expires - now > MAX_LIFETIME:
            return "expires too late"
        strategy = strategy_of(row.body)
        if any(strategy_of(h.row.body) == strategy for h in self._held.values()):
            return f"another {self.what} for {strategy} is in its hold"
        refusal = self.refusal(row)
        if refusal is not None:
            return refusal
        if not passkey.verify(row.id, row.assertion, self._config):
            return "passkey did not verify"
        return None

    def _release(self, held: _Held, now: datetime) -> bool:
        row = held.row
        if expires_at(row.body) <= now:
            if held.failed is None:
                self._refuse(row, "expired in its hold", outcome="expired")
                return False
            refusal: str | None = f"could not be carried out before it expired: {held.failed}"
        else:
            refusal = self.release_refusal(row)
        refusal = refusal or self.act(row)
        if refusal is not None:
            self._refuse(row, refusal)
            return False
        self._done(row)
        log.warning(f"{self.what} {row.id[:12]}: carried out")
        self._alert(self.done_text(row))
        self._record(row, "applied")
        return True

    def _refuse(self, row: SignedRow, refusal: str, outcome: str = "refused") -> None:
        # A refused request is never retried: the human asks again with a new one.
        self._done(row)
        log.warning(f"{self.what} {row.id[:12]}: refused: {refusal}")
        self._alert(self.refused_text(row, refusal))
        self._record(row, outcome, refusal if outcome == "refused" else None)

    def _record(self, row: SignedRow, outcome: str, reason: str | None = None) -> None:
        """Display only: a record that cannot be written is logged and changes nothing here."""
        if self._outcomes is None:
            return
        try:
            self._outcomes.record(row.id, strategy_of(row.body), outcome, reason)
        except Exception:
            log.exception(f"{self.what} {row.id[:12]}: outcome not recorded")

    def _done(self, row: SignedRow) -> None:
        self._used.mark_used(row.id, expires_at(row.body, never=True))


def expires_at(body: Any, never: bool = False) -> datetime:
    """When the request expires; an unreadable expiry counts as past, or as never for its mark."""
    at = body.get("expires_at") if isinstance(body, Mapping) else None
    try:
        if isinstance(at, str):
            return datetime.fromisoformat(at.replace("Z", "+00:00"))
    except ValueError:
        pass
    return _NEVER if never else _LONG_AGO


def strategy_of(body: Any) -> str:
    value = body.get("strategy") if isinstance(body, Mapping) else None
    return value if isinstance(value, str) else "?"
