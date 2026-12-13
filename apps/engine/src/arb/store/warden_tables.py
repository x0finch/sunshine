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


class CloseAsked(NamedTuple):
    """A request to close a strategy's positions now, and who asked."""

    who: str


class WardenTables(Protocol):
    def recall(self, key: str) -> str | None: ...
    def remember(self, key: str, value: str | None) -> None: ...
    def keys(self) -> int: ...
    def paused(self) -> bool:
        """Whether an operator paused this strategy's opens."""
        ...

    def take_close_requests(self) -> list[CloseAsked]:
        """Each close request not yet taken, oldest first; marks them taken."""
        ...

    def limits(self) -> dict[str, Decimal]:
        """The limits a human set on the strategy's parameter page, by name."""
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

    def limits(self) -> dict[str, Decimal]:
        rows = self._run(
            'SELECT "limit", value FROM strategy_limits WHERE strategy = %s', (self._strategy,)
        )
        return {str(r[0]): Decimal(r[1]) for r in rows}

    def take_close_requests(self) -> list[CloseAsked]:
        rows = self._run(
            "UPDATE strategy_close_requests SET taken_at = now() "
            "WHERE strategy = %s AND taken_at IS NULL RETURNING id, requested_by",
            (self._strategy,),
        )
        rows.sort(key=lambda r: int(r[0]))
        return [CloseAsked(str(r[1])) for r in rows]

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
    close_requests: list[CloseAsked] = field(default_factory=list)
    account: tuple[datetime, Decimal | None, Decimal | None, list[tuple[str, Decimal]]] | None = (
        None
    )
    pause: bool = False
    set_limits: dict[str, Decimal] = field(default_factory=dict)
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

    def take_close_requests(self) -> list[CloseAsked]:
        self._check()
        taken, self.close_requests = self.close_requests, []
        return taken

    def limits(self) -> dict[str, Decimal]:
        self._check()
        return dict(self.set_limits)

    def publish_account(
        self,
        ts: datetime,
        equity: Decimal | None,
        margin_ratio: Decimal | None,
        positions: Sequence[tuple[str, Decimal]],
    ) -> None:
        self._check()
        self.account = (ts, equity, margin_ratio, list(positions))
