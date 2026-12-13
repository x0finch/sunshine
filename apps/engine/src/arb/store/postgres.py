from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from importlib import resources
from typing import Any

import psycopg

from arb.core.ports import (
    ALL_STRATEGIES,
    DecisionRecord,
    EquitySnapshot,
    FillRecord,
    TradingState,
    tighter,
)
from arb.core.types import Intent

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


def trading_states(dsn: str) -> list[tuple[str, TradingState, str]]:
    """Every stored trading state, the row for all strategies first."""
    with psycopg.connect(dsn) as conn:
        rows = conn.execute(
            "SELECT strategy, state, reason FROM trading_state ORDER BY strategy <> %s, strategy",
            (ALL_STRATEGIES,),
        ).fetchall()
    return [(strategy, TradingState(state), reason) for strategy, state, reason in rows]


class PostgresStore:
    """One short-lived connection per call.

    The database sits off the order path and may be a serverless instance that suspends
    when idle, so nothing here holds a connection open between the daily events.
    """

    def __init__(self, dsn: str, strategy: str, connect_timeout_secs: int = 15) -> None:
        self._dsn = dsn
        self._strategy = strategy
        self._timeout = connect_timeout_secs

    def _run(self, sql: str, args: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            cursor = conn.execute(sql.encode(), args)
            return cursor.fetchall() if cursor.description else []

    def get_decision(self, day: date) -> DecisionRecord | None:
        rows = self._run(
            "SELECT day, done, action, reason, index_price, moving_average, target, "
            "instrument_id, delta, contracts, filled FROM decisions "
            "WHERE strategy = %s AND day = %s",
            (self._strategy, day),
        )
        return DecisionRecord(*rows[0]) if rows else None

    def save_decision(self, r: DecisionRecord) -> None:
        self._run(
            "INSERT INTO decisions (strategy, day, done, action, reason, index_price, "
            "moving_average, target, instrument_id, delta, contracts, filled) "
            "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
            "ON CONFLICT (strategy, day) DO UPDATE SET done=EXCLUDED.done, action=EXCLUDED.action, "
            "reason=EXCLUDED.reason, index_price=EXCLUDED.index_price, "
            "moving_average=EXCLUDED.moving_average, target=EXCLUDED.target, "
            "instrument_id=EXCLUDED.instrument_id, delta=EXCLUDED.delta, "
            "contracts=EXCLUDED.contracts, filled=EXCLUDED.filled, updated_at=now()",
            (
                self._strategy, r.day, r.done, r.action, r.reason, r.index_price, r.moving_average,
                r.target, r.instrument_id, r.delta, r.contracts, r.filled,
            ),
        )  # fmt: skip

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

    def day_open_equity(self, day: date) -> Decimal | None:
        rows = self._run(
            "SELECT equity FROM equity_snapshots "
            "WHERE strategy = %s AND (ts AT TIME ZONE 'UTC')::date = %s ORDER BY ts LIMIT 1",
            (self._strategy, day),
        )
        return rows[0][0] if rows else None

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

    def count_opens(self, day: date) -> int:
        rows = self._run(
            "SELECT count(*) FROM orders_sent WHERE strategy = %s AND day = %s AND intent = %s",
            (self._strategy, day, Intent.SELL_OPEN.value),
        )
        return int(rows[0][0])

    def open_cycles(self, day: date) -> set[str]:
        rows = self._run(
            "SELECT DISTINCT cycle_id FROM orders_sent "
            "WHERE strategy = %s AND day = %s AND intent = %s",
            (self._strategy, day, Intent.SELL_OPEN.value),
        )
        return {row[0] for row in rows}

    def get_trading_state(self) -> tuple[TradingState, str]:
        rows = self._run(
            "SELECT strategy, state, reason FROM trading_state WHERE strategy IN (%s, %s)",
            (self._strategy, ALL_STRATEGIES),
        )
        states = {key: (TradingState(state), reason) for key, state, reason in rows}
        # A strategy with no row yet has never been tightened.
        own = states.get(self._strategy, (TradingState.ACTIVE, ""))
        return tighter(own, states[ALL_STRATEGIES])

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        self._run(
            "INSERT INTO trading_state (strategy, state, reason) VALUES (%s,%s,%s) "
            "ON CONFLICT (strategy) DO UPDATE SET state = EXCLUDED.state, "
            "reason = EXCLUDED.reason, updated_at = now()",
            (self._strategy, state.value, reason),
        )

    def param_overrides(self) -> dict[str, dict[str, str]]:
        result: dict[str, dict[str, str]] = {}
        for strategy, key, value in self._run("SELECT strategy, key, value FROM strategy_params"):
            result.setdefault(strategy, {})[key] = value
        return result

    def set_param_override(self, strategy: str, key: str, value: str | None) -> None:
        if value is None:
            self._run(
                "DELETE FROM strategy_params WHERE strategy = %s AND key = %s", (strategy, key)
            )
            return
        self._run(
            "INSERT INTO strategy_params (strategy, key, value) VALUES (%s,%s,%s) "
            "ON CONFLICT (strategy, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
            (strategy, key, value),
        )

    def open_params(self) -> dict[str, dict[str, str]]:
        result: dict[str, dict[str, str]] = {}
        for strategy, key, value in self._run("SELECT strategy, key, value FROM open_params"):
            result.setdefault(strategy, {})[key] = value
        return result

    def set_open_params(self, strategy: str, values: dict[str, str]) -> None:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            conn.execute("DELETE FROM open_params WHERE strategy = %s", (strategy,))
            for key, value in values.items():
                conn.execute(
                    "INSERT INTO open_params (strategy, key, value) VALUES (%s,%s,%s)",
                    (strategy, key, value),
                )

    def paused(self) -> set[str]:
        return {row[0] for row in self._run("SELECT strategy FROM strategy_pause")}

    def set_paused(self, strategy: str, paused: bool) -> None:
        if paused:
            self._run(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (strategy,),
            )
        else:
            self._run("DELETE FROM strategy_pause WHERE strategy = %s", (strategy,))

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self._run(
            "INSERT INTO control_log (ts, user_id, command, outcome) VALUES (%s,%s,%s,%s)",
            (ts, user, command, outcome),
        )
