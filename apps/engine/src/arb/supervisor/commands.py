"""A human's passkey-signed press of one of a strategy's commands.

The console stores the press (command_request.schema.json) in the item store's
`command_requests`; the supervisor verifies it itself, holds it (`arb.supervisor.held`), and
when the hold ends adds it to `strategy_commands`, which the strategy's warden hands to the
code. The strategy's callback decides what the press means and answers; the platform judges
no command's risk, and any order the callback places still waits for the human's own approval
at the signer. Pause, resume and close (暂停开仓, 恢复开仓, 立刻平仓) are commands like any
other, which the platform interface answers by default (`sunshine.commands`).

A press is taken for any strategy put live, running or not (crashed, backing off): its code
takes it up when it starts. The console has no write grant on `strategy_commands`.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Protocol

import psycopg

from arb.items.contracts import command_request_problems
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


class Presses(Protocol):
    def press(self, request: str, strategy: str, command: str, data: str | None) -> None:
        """Hands the press to the strategy; a press already there is left as it is."""
        ...


class PgPresses:
    """`strategy_commands` in the main database, as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def press(self, request: str, strategy: str, command: str, data: str | None) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO strategy_commands (request, strategy, command, data) "
                "VALUES (%s, %s, %s, %s) ON CONFLICT (request) DO NOTHING",
                (request, strategy, command, data),
            )


class CommandPresses(HeldRequests):
    what = "command press"
    words = "策略命令"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        presses: Presses,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        put_live: Callable[[str], bool],
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
        is_source: Callable[[str], bool] = lambda _: False,
    ) -> None:
        super().__init__(rows, undos, used, config, hold, now, alert, outcomes)
        self._presses = presses
        self._put_live = put_live
        self._is_source = is_source

    def _noun(self, row: SignedRow) -> str:
        """What takes the press, as the notices call it."""
        return "数据源" if self._is_source(strategy_of(row.body)) else "策略"

    def problems(self, row: SignedRow) -> list[str]:
        return command_request_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        strategy = strategy_of(row.body)
        if not self._put_live(strategy):
            return f"{strategy} 不是已上线的策略"
        return None

    def act(self, row: SignedRow) -> str | None:
        b = row.body
        self._presses.press(row.id, strategy_of(b), b["command"], b["data"])
        return None

    def held_text(self, row: SignedRow, seconds: int) -> str:
        return zh.press_held(
            strategy_of(row.body), _text(row), row.id[:12], seconds, self._noun(row)
        )

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.press_refused(strategy_of(row.body), _text(row), refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.press_undone(strategy_of(row.body), _text(row), row.id[:12], self._noun(row))

    def done_text(self, row: SignedRow) -> str:
        return zh.press_done(strategy_of(row.body), _text(row), row.id[:12], self._noun(row))


def _text(row: SignedRow) -> str:
    """What the human saw, for the notices only; a body the contract refused has none."""
    text = row.body.get("text") if isinstance(row.body, dict) else None
    return text if isinstance(text, str) else "命令"
