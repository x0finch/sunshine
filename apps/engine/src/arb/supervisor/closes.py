"""A human's passkey-signed request to close one strategy now (#72, close_request.schema.json).

The console stores the request in the item store's `close_requests`; the signer and the
supervisor each verify it themselves and hold it (`arb.supervisor.held`). Once the hold ends, the
supervisor pauses the strategy's new positions (`strategy_pause`) and asks its warden to close
(`strategy_close_requests`, naming the request, so that the signer lets those closes through
without an approval each). The pause stays until a human resumes. The console has no write grant
on either table: only the supervisor writes them, after its own check.

The positions in the request are what the human saw; the signer checks them against its own
books, and the warden closes what the venue holds.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Protocol

import psycopg

from arb.items.contracts import close_request_problems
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


class Closing(Protocol):
    def close(self, strategy: str, by: str, close_request: str) -> None:
        """Pauses the strategy's new positions and asks its warden to close, in one transaction."""
        ...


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


class EngineCloses(HeldRequests):
    """Holds each signed close request once, then pauses and closes its strategy."""

    what = "close request"
    words = "平仓"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        closing: Closing,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        known: Callable[[str], bool],
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
    ) -> None:
        super().__init__(rows, undos, used, config, hold, now, alert, outcomes)
        self._closing = closing
        self._known = known

    def problems(self, row: SignedRow) -> list[str]:
        return close_request_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        strategy = strategy_of(row.body)
        return None if self._known(strategy) else f"{strategy} is not a running strategy"

    def release_refusal(self, row: SignedRow) -> str | None:
        strategy = strategy_of(row.body)
        return None if self._known(strategy) else f"{strategy} is no longer a running strategy"

    def act(self, row: SignedRow) -> str | None:
        self._closing.close(strategy_of(row.body), f"passkey (request {row.id[:12]})", row.id)
        return None

    def held_text(self, row: SignedRow, seconds: int) -> str:
        return zh.close_held(strategy_of(row.body), row.id[:12], seconds)

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.close_refused(strategy_of(row.body), refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.close_undone(strategy_of(row.body), row.id[:12])

    def done_text(self, row: SignedRow) -> str:
        return zh.closing(strategy_of(row.body), row.id[:12])
