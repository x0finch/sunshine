"""A human's passkey-signed request to pause, resume or close one strategy (#72, #77).

The console stores the request (pause_request.schema.json) in the item store's
`pause_requests`; the supervisor verifies it itself, holds it (`arb.supervisor.held`), and when
the hold ends adds or removes the strategy's row in `strategy_pause`, which its warden reads.
A close (立刻平仓) also asks the strategy to close what it holds (`strategy_close_requests`):
each close it sends is an ordinary order the human approves at the signer, one by one.
The console has no write grant on either table. A pause is refused when the strategy is
paused already, and a resume when it is not, at either check: the request says what the human saw.
A pause or close only tightens, so it is taken for any strategy put live, running or not
(crashed, backing off): its warden reads both when it starts. A resume needs it running.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Protocol

import psycopg

from arb.items.contracts import pause_request_problems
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


class Pausing(Protocol):
    def paused(self, strategy: str) -> bool: ...
    def set_paused(self, strategy: str, paused: bool) -> bool:
        """Adds or removes the row; whether it changed anything."""
        ...

    def close(self, strategy: str, by: str) -> None:
        """Pauses the strategy's new positions and asks it to close, in one transaction."""
        ...


class PgPausing:
    """`strategy_pause` in the main database, as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def paused(self, strategy: str) -> bool:
        with psycopg.connect(self._dsn) as conn:
            row = conn.execute(
                "SELECT 1 FROM strategy_pause WHERE strategy = %s", (strategy,)
            ).fetchone()
        return row is not None

    def set_paused(self, strategy: str, paused: bool) -> bool:
        with psycopg.connect(self._dsn) as conn:
            cur = (
                conn.execute(
                    "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                    (strategy,),
                )
                if paused
                else conn.execute("DELETE FROM strategy_pause WHERE strategy = %s", (strategy,))
            )
            return cur.rowcount == 1

    def close(self, strategy: str, by: str) -> None:
        with psycopg.connect(self._dsn) as conn, conn.transaction():
            conn.execute(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (strategy,),
            )
            conn.execute(
                "INSERT INTO strategy_close_requests (strategy, requested_by) VALUES (%s, %s)",
                (strategy, by),
            )


class EnginePauses(HeldRequests):
    """Holds each signed pause, resume or close once, then carries it out."""

    what = "pause request"
    words = "暂停、恢复开仓或平仓"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        pausing: Pausing,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        known: Callable[[str], bool],
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
        put_live: Callable[[str], bool] | None = None,
    ) -> None:
        super().__init__(rows, undos, used, config, hold, now, alert, outcomes)
        self._pausing = pausing
        self._known = known
        # Put live, whether running or not; without it, only the running ones.
        self._put_live = put_live or known

    def problems(self, row: SignedRow) -> list[str]:
        return pause_request_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        strategy = strategy_of(row.body)
        if row.body["action"] in ("pause", "close"):
            if not self._put_live(strategy):
                return f"{strategy} is not a strategy put live"
            if row.body["action"] == "close":
                return None
        elif not self._known(strategy):
            return f"{strategy} is not a running strategy"
        paused = self._pausing.paused(strategy)
        if row.body["action"] == "pause" and paused:
            return f"{strategy} is paused already"
        if row.body["action"] == "resume" and not paused:
            return f"{strategy} is not paused"
        return None

    def act(self, row: SignedRow) -> str | None:
        strategy = strategy_of(row.body)
        if row.body["action"] == "close":
            self._pausing.close(strategy, f"passkey (request {row.id[:12]})")
            return None
        if self._pausing.set_paused(strategy, row.body["action"] == "pause"):
            return None
        return "the pause changed after it was checked"

    def held_text(self, row: SignedRow, seconds: int) -> str:
        return zh.pause_held(strategy_of(row.body), row.body["action"], row.id[:12], seconds)

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.pause_refused(strategy_of(row.body), _action(row), refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.pause_undone(strategy_of(row.body), row.body["action"], row.id[:12])

    def done_text(self, row: SignedRow) -> str:
        return zh.pause_done(strategy_of(row.body), row.body["action"], row.id[:12])


def _action(row: SignedRow) -> str:
    action = row.body.get("action") if isinstance(row.body, dict) else None
    return action if action in ("pause", "resume", "close") else "pause"
