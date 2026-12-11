"""A human's passkey-signed request to close one strategy now (#72, close_request.schema.json).

The console stores the request in the item store; the signer and the supervisor each verify it
themselves and hold it for the approval hold, during which a human can undo it without a
signature (`request_undos`). Once the hold ends, the supervisor pauses the strategy's new
positions (`strategy_pause`) and asks its warden to close (`strategy_close_requests`, naming the
request, so that the signer lets those closes through without an approval each). The pause stays
until a human resumes. The console has no write grant on either table: only the supervisor writes
them, after its own check. Each request acts once.

Holds are kept in memory: after a restart a request still unused and unexpired is held again in
full. The positions in the request are what the human saw; the signer checks them against its
own books, and the warden closes what the venue holds.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg

from arb.items.contracts import close_request_problems
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.resume import MAX_LIFETIME, Used

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class CloseRow:
    pos: int
    id: str
    body: dict[str, Any]
    assertion: dict[str, str]


class CloseTables(Protocol):
    def after(self, pos: int) -> list[CloseRow]: ...
    def undone(self, ids: list[str]) -> set[str]:
        """Which of these requests a human undid."""
        ...


class Closing(Protocol):
    def close(self, strategy: str, by: str, close_request: str) -> None:
        """Pauses the strategy's new positions and asks its warden to close, in one transaction."""
        ...


class PgCloseTables:
    """The item store as `item_supervisor`: close requests and their undos."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def after(self, pos: int) -> list[CloseRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, id, body, credential_id, authenticator_data, client_data_json, "
                "signature FROM close_requests WHERE pos > %s ORDER BY pos",
                (pos,),
            ).fetchall()
        return [
            CloseRow(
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

    def undone(self, ids: list[str]) -> set[str]:
        if not ids:
            return set()
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT request FROM request_undos WHERE request = ANY(%s)", (ids,)
            ).fetchall()
        return {r[0] for r in rows}


class PgClosing:
    """The main database as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def close(self, strategy: str, by: str, close_request: str) -> None:
        with psycopg.connect(self._dsn) as conn, conn.transaction():
            conn.execute(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (strategy,),
            )
            conn.execute(
                "INSERT INTO strategy_close_requests (strategy, requested_by, close_request) "
                "VALUES (%s, %s, %s)",
                (strategy, by, close_request),
            )


def close_refusal(
    row: CloseRow,
    used: Used,
    config: passkey.PasskeyConfig | None,
    now: datetime,
    known: Callable[[str], bool],
) -> str | None:
    """Why this request may not be held, or None."""
    problems = close_request_problems({"id": row.id, "body": row.body})
    if problems:
        return f"does not match the contract ({problems[0]})"
    expires = _expires(row.body)
    if expires <= now:
        return "expired"
    if expires - now > MAX_LIFETIME:
        return "expires too late"
    if used.used(row.id):
        return "already used"
    if not known(row.body["strategy"]):
        return f"{row.body['strategy']} is not a running strategy"
    if not passkey.verify(row.id, row.assertion, config):
        return "passkey did not verify"
    return None


@dataclass
class _Held:
    row: CloseRow
    until: datetime


class EngineCloses:
    """Holds each signed close request once, then pauses and closes its strategy."""

    def __init__(
        self,
        rows: CloseTables,
        closing: Closing,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        known: Callable[[str], bool],
        now: Callable[[], datetime],
        alert: Callable[[str], None],
    ) -> None:
        self._rows = rows
        self._closing = closing
        self._used = used
        self._config = config
        self._hold = hold
        self._known = known
        self._now = now
        self._alert = alert
        self._pos = 0
        self._held: dict[str, _Held] = {}

    def holds(self, request_id: str) -> bool:
        return request_id in self._held

    def tick(self) -> list[str]:
        """Takes new requests into the hold and releases those whose hold ended; returns the
        strategies paused and asked to close."""
        for row in self._rows.after(self._pos):
            self._pos = row.pos
            self._take(row)
        if self._held:
            for request_id in sorted(self._rows.undone(list(self._held))):
                held = self._held.pop(request_id, None)
                if held is not None:
                    self._done(held.row)
                    log.warning(f"close request {request_id[:12]}: undone")
                    self._alert(zh.close_undone(_strategy(held.row.body), request_id[:12]))
        closed: list[str] = []
        now = self._now()
        for request_id, held in list(self._held.items()):
            if held.until > now:
                continue
            del self._held[request_id]
            if strategy := self._release(held.row, now):
                closed.append(strategy)
        return closed

    def _take(self, row: CloseRow) -> None:
        if row.id in self._held or self._used.used(row.id):
            return
        if _expires(row.body, never=True) <= self._now():
            # Old rows read again after a restart, once their used marks were pruned.
            log.info(f"close request {row.id[:12]}: expired before it was looked at")
            return
        strategy = _strategy(row.body)
        refusal = close_refusal(row, self._used, self._config, self._now(), self._known)
        if refusal is None and any(_strategy(h.row.body) == strategy for h in self._held.values()):
            refusal = f"another close request for {strategy} is in its hold"
        if refusal is not None:
            # A refused request is never retried: the human asks again with a new one.
            self._done(row)
            log.warning(f"close request {row.id[:12]}: refused: {refusal}")
            self._alert(zh.close_refused(strategy, refusal))
            return
        self._held[row.id] = _Held(row, self._now() + self._hold)
        log.warning(f"close request {row.id[:12]}: {strategy} held")
        self._alert(zh.close_held(strategy, row.id[:12], int(self._hold.total_seconds())))

    def _release(self, row: CloseRow, now: datetime) -> str | None:
        strategy = _strategy(row.body)
        refusal = None
        if _expires(row.body) <= now:
            refusal = "expired in its hold"
        elif not self._known(strategy):
            refusal = f"{strategy} is no longer a running strategy"
        if refusal is not None:
            self._done(row)
            log.warning(f"close request {row.id[:12]}: refused: {refusal}")
            self._alert(zh.close_refused(strategy, refusal))
            return None
        self._closing.close(strategy, f"passkey (request {row.id[:12]})", row.id)
        self._done(row)
        log.warning(f"close request {row.id[:12]}: {strategy} paused and asked to close")
        self._alert(zh.closing(strategy, row.id[:12]))
        return strategy

    def _done(self, row: CloseRow) -> None:
        self._used.mark_used(row.id, _expires(row.body, never=True))


_NEVER = datetime.fromisoformat("9999-12-31T23:59:59+00:00")


def _expires(body: Any, never: bool = False) -> datetime:
    """When the request expires; an unreadable one counts as expired, or as never for its mark."""
    at = body.get("expires_at") if isinstance(body, Mapping) else None
    try:
        if isinstance(at, str):
            return datetime.fromisoformat(at.replace("Z", "+00:00"))
    except ValueError:
        pass
    return _NEVER if never else datetime.min.replace(tzinfo=_NEVER.tzinfo)


def _strategy(body: Mapping[str, Any]) -> str:
    value = body.get("strategy") if isinstance(body, Mapping) else None
    return value if isinstance(value, str) else "?"
