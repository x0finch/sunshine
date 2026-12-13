"""A passkey-approved resume of the engine's trading state (contracts/schemas/resume.schema.json).

The trading state only tightens by itself. A human moves it back with a resume request made in
the console and stored in the item store; the supervisor verifies the passkey over the request
itself, checks that the state is still the one the human was shown, holds the request for the
approval hold, during which a human can undo it (#72, `arb.supervisor.held`), then writes ACTIVE
if the state is still the same and restarts the strategy's warden, which reads the state when it
starts; the strategy's code, stopped while HALTED, then resumes (`arb.hosted.lifecycle`).
Each request acts once.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from datetime import datetime, timedelta
from typing import Protocol

import psycopg

from arb.items.contracts import resume_problems
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.held import (
    HeldRequests,
    Outcomes,
    SignedRow,
    SignedRows,
    Undos,
    Used,
    strategy_of,
)

log = logging.getLogger(__name__)


class TradingStates(Protocol):
    def get(self, strategy: str) -> tuple[str, str] | None: ...
    def resume(self, strategy: str, was: str, seen: str, reason: str) -> bool:
        """ACTIVE, only if the state is still `was` for `seen`; whether it was."""
        ...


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


class EngineResumes(HeldRequests):
    """Holds each resume request for the engine once, then writes ACTIVE if nothing changed."""

    what = "resume"
    words = "恢复交易"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        states: TradingStates,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
    ) -> None:
        super().__init__(rows, undos, used, config, hold, now, alert, outcomes)
        self._states = states

    def problems(self, row: SignedRow) -> list[str]:
        return resume_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        body = row.body
        if body["target"] != "engine":
            return "is not for the engine"
        current = self._states.get(body["strategy"])
        if current is None:
            return f"{body['strategy']} has no trading state"
        state, reason = current
        if state != body["from"] or reason != body["seen"]:
            return f"the state is {state} ({reason}), not what was approved"
        return None

    def act(self, row: SignedRow) -> str | None:
        body = row.body
        if self._states.resume(
            body["strategy"],
            body["from"],
            body["seen"],
            f"resumed with passkey (request {row.id[:12]})",
        ):
            log.warning(f"resume {row.id[:12]}: {body['strategy']} ACTIVE")
            return None
        return "the state changed after it was checked"

    def held_text(self, row: SignedRow, seconds: int) -> str:
        return zh.resume_held(strategy_of(row.body), row.id[:12], seconds)

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.resume_refused(strategy_of(row.body), refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.resume_undone(strategy_of(row.body), row.id[:12])

    def done_text(self, row: SignedRow) -> str:
        return zh.resumed(strategy_of(row.body), row.body["from"], row.body["seen"])


def to_restart(resumed: list[str], running: Mapping[str, str]) -> list[str]:
    """The running strategies a resume restarts: the one named, or every one for `*`."""
    names: set[str] = set()
    for row in resumed:
        names |= set(running) if row == "*" else {row} & set(running)
    return sorted(names)
