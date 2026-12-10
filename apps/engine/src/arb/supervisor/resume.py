"""A passkey-approved resume of the engine's trading state (contracts/schemas/resume.schema.json).

The trading state only tightens by itself. A human moves it back with a resume request made in
the console and stored in the item store; the supervisor verifies the passkey over the request
itself, checks that the state is still the one the human was shown, writes ACTIVE and restarts
the strategy's processes, which read the state when they start. Each request acts once.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg

from arb.items.contracts import resume_problems
from arb.obs import zh
from arb.supervisor import passkey

log = logging.getLogger(__name__)

# The longest a request may stay usable, as for registrations.
MAX_LIFETIME = timedelta(minutes=15)


@dataclass(frozen=True)
class ResumeRow:
    pos: int
    id: str
    body: dict[str, Any]
    assertion: dict[str, str]


class ResumeTables(Protocol):
    def after(self, pos: int) -> list[ResumeRow]: ...


class TradingStates(Protocol):
    def get(self, strategy: str) -> tuple[str, str] | None: ...
    def resume(self, strategy: str, was: str, seen: str, reason: str) -> bool:
        """ACTIVE, only if the state is still `was` for `seen`; whether it was."""
        ...


class Used(Protocol):
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...


class PgResumeTables:
    """The item store as `item_supervisor`: row-level security shows only the engine's."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def after(self, pos: int) -> list[ResumeRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, id, body, credential_id, authenticator_data, client_data_json, "
                "signature FROM resumes WHERE pos > %s ORDER BY pos",
                (pos,),
            ).fetchall()
        return [
            ResumeRow(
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


class PgTradingStates:
    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def get(self, strategy: str) -> tuple[str, str] | None:
        with psycopg.connect(self._dsn) as conn:
            row = conn.execute(
                "SELECT state, reason FROM trading_state WHERE strategy = %s", (strategy,)
            ).fetchone()
        return None if row is None else (row[0], row[1])

    def resume(self, strategy: str, was: str, seen: str, reason: str) -> bool:
        # One statement: a warden that tightens after the check is never overwritten.
        with psycopg.connect(self._dsn) as conn:
            cur = conn.execute(
                "UPDATE trading_state SET state = 'ACTIVE', reason = %s, updated_at = now() "
                "WHERE strategy = %s AND state = %s AND reason = %s",
                (reason, strategy, was, seen),
            )
            return cur.rowcount == 1


def resume_refusal(
    row: ResumeRow,
    states: TradingStates,
    used: Used,
    config: passkey.PasskeyConfig | None,
    now: datetime,
) -> str | None:
    """Why this request may not resume anything, or None."""
    problems = resume_problems({"id": row.id, "body": row.body})
    if problems:
        return f"does not match the contract ({problems[0]})"
    body = row.body
    if body["target"] != "engine":
        return "is not for the engine"
    expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
    if expires <= now:
        return "expired"
    if expires - now > MAX_LIFETIME:
        return "expires too late"
    if used.used(row.id):
        return "already used"
    current = states.get(body["strategy"])
    if current is None:
        return f"{body['strategy']} has no trading state"
    state, reason = current
    if state != body["from"] or reason != body["seen"]:
        return f"the state is {state} ({reason}), not what was approved"
    if not passkey.verify(row.id, row.assertion, config):
        return "passkey did not verify"
    return None


class EngineResumes:
    """Acts on each resume request for the engine once, after checking it in full."""

    def __init__(
        self,
        rows: ResumeTables,
        states: TradingStates,
        used: Used,
        config: passkey.PasskeyConfig | None,
        now: Callable[[], datetime],
        alert: Callable[[str], None],
    ) -> None:
        self._rows = rows
        self._states = states
        self._used = used
        self._config = config
        self._now = now
        self._alert = alert
        self._pos = 0

    def tick(self) -> list[str]:
        """Resume what was approved; returns the trading_state rows resumed."""
        resumed: list[str] = []
        for row in self._rows.after(self._pos):
            self._pos = row.pos
            if self._used.used(row.id):
                continue
            if _expired(row.body, self._now()):
                # Old rows read again after a restart, once their used marks were pruned:
                # nobody is waiting on them, so they are not alerted again.
                log.info(f"resume {row.id[:12]}: expired before it was looked at")
                continue
            refusal = resume_refusal(row, self._states, self._used, self._config, self._now())
            strategy = _strategy(row.body)
            body = row.body
            if refusal is None and not self._states.resume(
                strategy,
                body["from"],
                body["seen"],
                f"resumed with passkey (request {row.id[:12]})",
            ):
                refusal = "the state changed after it was checked"
            if refusal is not None:
                log.warning(f"resume {row.id[:12]}: refused: {refusal}")
                self._alert(zh.resume_refused(strategy, refusal))
                continue
            expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
            self._used.mark_used(row.id, expires)
            log.warning(f"resume {row.id[:12]}: {strategy} ACTIVE")
            self._alert(zh.resumed(strategy, body["from"], body["seen"]))
            resumed.append(strategy)
        return resumed


def _expired(body: Any, now: datetime) -> bool:
    at = body.get("expires_at") if isinstance(body, Mapping) else None
    try:
        return isinstance(at, str) and datetime.fromisoformat(at.replace("Z", "+00:00")) <= now
    except ValueError:
        return False


def _strategy(body: Mapping[str, Any]) -> str:
    value = body.get("strategy") if isinstance(body, Mapping) else None
    return value if isinstance(value, str) else "?"


def to_restart(resumed: list[str], running: Mapping[str, str]) -> list[str]:
    """The running strategies a resume restarts: the one named, or every one for `*`."""
    names: set[str] = set()
    for row in resumed:
        names |= set(running) if row == "*" else {row} & set(running)
    return sorted(names)
