"""What a strategy's warden keeps in the main database beside the order path.

One object per warden, opened for its own strategy: every row it reads or writes is that
strategy's. A failure here never reaches an order: the warden reports it and goes on.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from typing import Any, NamedTuple, Protocol

import psycopg


class Press(NamedTuple):
    """A human's press of one of the strategy's commands, verified and held by the supervisor."""

    request: str
    command: str
    data: str | None


class WardenTables(Protocol):
    def recall(self, key: str) -> str | None: ...
    def remember(self, key: str, value: str | None) -> None: ...
    def keys(self) -> int: ...
    def paused(self) -> bool:
        """Whether the strategy's pause command holds its opens."""
        ...

    def set_paused(self, paused: bool) -> None: ...

    def publish_panel(self, panel: dict[str, Any]) -> None:
        """What the strategy's run page shows of its commands and status lines."""
        ...

    def take_presses(self) -> list[Press]:
        """Each press not yet taken, oldest first; marks them taken."""
        ...

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        """The code's answer to a press it took; the first answer stays."""
        ...

    def publish_account(
        self,
        ts: datetime,
        equity: Decimal | None,
        margin_ratio: Decimal | None,
        positions: Sequence[tuple[str, Decimal]],
    ) -> None: ...


class PgWardenTables:
    def __init__(self, dsn: str, strategy: str, connect_timeout_secs: int = 5) -> None:
        self._dsn = dsn
        self._strategy = strategy
        self._timeout = connect_timeout_secs

    def _run(self, sql: str, args: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            cursor = conn.execute(sql.encode(), args)
            return cursor.fetchall() if cursor.description else []

    def recall(self, key: str) -> str | None:
        rows = self._run(
            "SELECT value FROM strategy_state WHERE strategy = %s AND key = %s",
            (self._strategy, key),
        )
        return str(rows[0][0]) if rows else None

    def remember(self, key: str, value: str | None) -> None:
        if value is None:
            self._run(
                "DELETE FROM strategy_state WHERE strategy = %s AND key = %s",
                (self._strategy, key),
            )
            return
        self._run(
            "INSERT INTO strategy_state (strategy, key, value) VALUES (%s, %s, %s) "
            "ON CONFLICT (strategy, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
            (self._strategy, key, value),
        )

    def keys(self) -> int:
        rows = self._run(
            "SELECT count(*) FROM strategy_state WHERE strategy = %s", (self._strategy,)
        )
        return int(rows[0][0])

    def paused(self) -> bool:
        rows = self._run("SELECT 1 FROM strategy_pause WHERE strategy = %s", (self._strategy,))
        return bool(rows)

    def set_paused(self, paused: bool) -> None:
        if paused:
            self._run(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (self._strategy,),
            )
        else:
            self._run("DELETE FROM strategy_pause WHERE strategy = %s", (self._strategy,))

    def publish_panel(self, panel: dict[str, Any]) -> None:
        self._run(
            "INSERT INTO strategy_panels (strategy, panel) VALUES (%s, %s) "
            "ON CONFLICT (strategy) DO UPDATE SET panel = EXCLUDED.panel, updated_at = now()",
            (self._strategy, json.dumps(panel)),
        )

    def take_presses(self) -> list[Press]:
        rows = self._run(
            "UPDATE strategy_commands SET taken_at = now() "
            "WHERE strategy = %s AND taken_at IS NULL RETURNING pos, request, command, data",
            (self._strategy,),
        )
        rows.sort(key=lambda r: int(r[0]))
        return [Press(str(r[1]), str(r[2]), None if r[3] is None else str(r[3])) for r in rows]

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        self._run(
            "UPDATE strategy_commands SET reply = %s, answered_at = now() "
            "WHERE strategy = %s AND request = %s AND reply IS NULL",
            (json.dumps(reply), self._strategy, request),
        )

    def publish_account(
        self,
        ts: datetime,
        equity: Decimal | None,
        margin_ratio: Decimal | None,
        positions: Sequence[tuple[str, Decimal]],
    ) -> None:
        held = json.dumps([{"instrument": i, "contracts": str(c)} for i, c in positions])
        self._run(
            "INSERT INTO strategy_accounts (strategy, ts, equity, margin_ratio, positions) "
            "VALUES (%s, %s, %s, %s, %s) ON CONFLICT (strategy) DO UPDATE SET ts = EXCLUDED.ts, "
            "equity = EXCLUDED.equity, margin_ratio = EXCLUDED.margin_ratio, "
            "positions = EXCLUDED.positions",
            (self._strategy, ts, equity, margin_ratio, held),
        )


@dataclass
class MemoryWardenTables:
    """For a warden without a main database, and for the tests: nothing survives it."""

    state: dict[str, str] = field(default_factory=dict)
    presses: list[Press] = field(default_factory=list)
    answers: dict[str, dict[str, Any]] = field(default_factory=dict)
    panel: dict[str, Any] | None = None
    account: tuple[datetime, Decimal | None, Decimal | None, list[tuple[str, Decimal]]] | None = (
        None
    )
    pause: bool = False
    down: bool = False

    def _check(self) -> None:
        if self.down:
            raise ConnectionError("main database is down")

    def recall(self, key: str) -> str | None:
        self._check()
        return self.state.get(key)

    def remember(self, key: str, value: str | None) -> None:
        self._check()
        if value is None:
            self.state.pop(key, None)
        else:
            self.state[key] = value

    def keys(self) -> int:
        self._check()
        return len(self.state)

    def paused(self) -> bool:
        self._check()
        return self.pause

    def set_paused(self, paused: bool) -> None:
        self._check()
        self.pause = paused

    def publish_panel(self, panel: dict[str, Any]) -> None:
        self._check()
        self.panel = panel

    def take_presses(self) -> list[Press]:
        self._check()
        taken, self.presses = self.presses, []
        return taken

    def answer(self, request: str, reply: dict[str, Any]) -> None:
        self._check()
        self.answers.setdefault(request, reply)

    def publish_account(
        self,
        ts: datetime,
        equity: Decimal | None,
        margin_ratio: Decimal | None,
        positions: Sequence[tuple[str, Decimal]],
    ) -> None:
        self._check()
        self.account = (ts, equity, margin_ratio, list(positions))
