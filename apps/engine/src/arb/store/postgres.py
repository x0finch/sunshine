from __future__ import annotations

from datetime import date, datetime
from importlib import resources
from typing import Any

import psycopg

from arb.orders import Intent
from arb.store.records import EquitySnapshot, FillRecord

MIGRATIONS_PACKAGE = "arb.store.migrations"


def _migration_files() -> list[Any]:
    return sorted(
        (f for f in resources.files(MIGRATIONS_PACKAGE).iterdir() if f.name.endswith(".sql")),
        key=lambda f: f.name,
    )


def unapplied(names: list[str], applied: set[str]) -> list[str]:
    return [name for name in names if name not in applied]


def pending_migrations(dsn: str) -> list[str]:
    """Names of migrations not yet applied; reads only, never changes the schema."""
    names = [f.name for f in _migration_files()]
    with psycopg.connect(dsn, autocommit=True) as conn:
        exists = conn.execute("SELECT to_regclass('schema_migrations')").fetchone()
        if exists is None or exists[0] is None:
            return names
        applied = {row[0] for row in conn.execute("SELECT name FROM schema_migrations")}
    return unapplied(names, applied)


def migrate(dsn: str) -> list[str]:
    """Apply pending .sql files in name order; each file runs in its own transaction."""
    applied: list[str] = []
    with psycopg.connect(dsn, autocommit=True) as conn:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations "
            "(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
        )
        done = {row[0] for row in conn.execute("SELECT name FROM schema_migrations")}
        for file in _migration_files():
            if file.name in done:
                continue
            with conn.transaction():
                conn.execute(file.read_text().encode())
                conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (file.name,))
            applied.append(file.name)
    return applied


class PostgresStore:
    """One short-lived connection per call.

    The database sits off the order path and may be a serverless instance that suspends
    when idle, so nothing here holds a connection open between writes.
    """

    def __init__(self, dsn: str, strategy: str, connect_timeout_secs: int = 15) -> None:
        self._dsn = dsn
        self._strategy = strategy
        self._timeout = connect_timeout_secs

    def _run(self, sql: str, args: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            cursor = conn.execute(sql.encode(), args)
            return cursor.fetchall() if cursor.description else []

    def record_fill(self, f: FillRecord) -> None:
        self._run(
            "INSERT INTO fills "
            "(strategy, order_id, instrument_id, side, contracts, price, fee, ts) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s)",
            (
                self._strategy,
                f.order_id,
                f.instrument_id,
                f.side,
                f.contracts,
                f.price,
                f.fee,
                f.ts,
            ),
        )

    def record_equity(self, s: EquitySnapshot) -> None:
        self._run(
            "INSERT INTO equity_snapshots (strategy, ts, equity, position_value, margin_ratio) "
            "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (strategy, ts) DO NOTHING",
            (self._strategy, s.ts, s.equity, s.position_value, s.margin_ratio),
        )

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self._run(
            "INSERT INTO risk_events (strategy, ts, rule, detail, outcome) VALUES (%s,%s,%s,%s,%s)",
            (self._strategy, ts, rule, detail, outcome),
        )

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self._run(
            "INSERT INTO orders_sent (strategy, day, cycle_id, intent) VALUES (%s,%s,%s,%s)",
            (self._strategy, day, cycle_id, intent.value),
        )
