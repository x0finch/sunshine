"""Copies the history of the old PostgreSQL store into the SQLite store of a running app.

History only: decisions, fills, equity snapshots, risk events, orders sent and the
control log. Rows the app already wrote win: a decision day or a snapshot time it
already holds is kept, not replaced. The control state (trading state, overrides,
pauses, open parameters) is not copied, since the running app owns it now.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from contextlib import closing
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import psycopg

from arb.store.sqlite import connect, format_ts, to_sql


@dataclass(frozen=True, slots=True)
class Table:
    name: str
    columns: tuple[str, ...]
    order_by: str


HISTORY: tuple[Table, ...] = (
    Table(
        "decisions",
        (
            "day", "done", "action", "reason", "index_price", "moving_average", "target",
            "instrument_id", "delta", "contracts", "filled", "updated_at",
        ),
        "day",
    ),
    Table(
        "fills",
        ("order_id", "instrument_id", "side", "contracts", "price", "fee", "ts"),
        "id",
    ),
    Table("equity_snapshots", ("ts", "equity", "position_value", "margin_ratio"), "ts"),
    Table("risk_events", ("ts", "rule", "detail", "outcome"), "id"),
    Table("orders_sent", ("day", "cycle_id", "intent", "ts"), "id"),
    Table("control_log", ("ts", "user_id", "command", "outcome"), "id"),
)  # fmt: skip
NOT_COPIED = ("trading_state", "strategy_params", "strategy_pause", "open_params")


class HistorySource(Protocol):
    def rows(self, table: Table) -> list[tuple[Any, ...]]: ...


class PostgresHistory:
    def __init__(self, dsn: str, connect_timeout_secs: int = 30) -> None:
        self._dsn = dsn
        self._timeout = connect_timeout_secs

    def rows(self, table: Table) -> list[tuple[Any, ...]]:
        # Names come from HISTORY above, never from input.
        sql = f"SELECT {', '.join(table.columns)} FROM {table.name} ORDER BY {table.order_by}"
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            return conn.execute(sql.encode()).fetchall()


class AlreadyImported(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Counts:
    read: int
    inserted: int


def backfill(
    source: HistorySource,
    target: str | Path,
    source_name: str,
    tables: Sequence[Table] = HISTORY,
) -> dict[str, Counts]:
    """Copy every history table in one transaction; refuse a source already imported.

    Reads the whole source before taking the write lock, so the running app waits on
    the local insert only, never on the network.
    """
    fetched = {table.name: source.rows(table) for table in tables}
    counts: dict[str, Counts] = {}
    with closing(connect(target)) as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            if conn.execute("SELECT 1 FROM imports WHERE source = ?", (source_name,)).fetchone():
                raise AlreadyImported(source_name)
            for table in tables:
                rows = fetched[table.name]
                placeholders = ", ".join("?" for _ in table.columns)
                # ON CONFLICT skips only a key the app already holds; OR IGNORE would
                # also drop a row that breaks NOT NULL, and lose it without a word.
                cursor = conn.executemany(
                    f"INSERT INTO {table.name} ({', '.join(table.columns)}) "
                    f"VALUES ({placeholders}) ON CONFLICT DO NOTHING",
                    [[to_sql(value) for value in row] for row in rows],
                )
                counts[table.name] = Counts(len(rows), max(cursor.rowcount, 0))
            conn.execute(
                "INSERT INTO imports (source, imported_at, summary) VALUES (?,?,?)",
                (
                    source_name,
                    format_ts(datetime.now(UTC)),
                    json.dumps({name: [c.read, c.inserted] for name, c in counts.items()}),
                ),
            )
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        conn.execute("COMMIT")
    return counts
