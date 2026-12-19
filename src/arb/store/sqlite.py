from __future__ import annotations

import sqlite3
from collections.abc import Iterator, Sequence
from contextlib import closing, contextmanager
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from importlib import resources
from pathlib import Path
from typing import Any

from arb.core.ports import DecisionRecord, EquitySnapshot, FillRecord, TradingState
from arb.core.types import Intent

MIGRATIONS_PACKAGE = "arb.store.sqlite_migrations"
# Long enough to outlast a write from the other process (the CLI beside the running app).
BUSY_TIMEOUT_SECS = 10.0
_TS_FORMAT = "%Y-%m-%dT%H:%M:%S.%fZ"


def format_ts(value: datetime) -> str:
    if value.tzinfo is None:
        raise ValueError(f"naive datetime {value!r}: times are stored in UTC")
    return value.astimezone(UTC).strftime(_TS_FORMAT)


def parse_ts(text: str) -> datetime:
    return datetime.strptime(text, _TS_FORMAT).replace(tzinfo=UTC)


def to_sql(value: object) -> object:
    """A Python value as the column holds it: TEXT for amounts, dates and times."""
    if isinstance(value, bool):
        return int(value)
    if value is None or isinstance(value, str | int):
        return value
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        return format_ts(value)
    if isinstance(value, date):
        return value.isoformat()
    raise TypeError(f"no column type for {type(value).__name__}")


def _decimal(text: str | None) -> Decimal | None:
    return None if text is None else Decimal(text)


def _now() -> str:
    return format_ts(datetime.now(UTC))


def connect(path: str | Path) -> sqlite3.Connection:
    # Autocommit: a single statement commits itself, and a multi-statement change
    # opens its own transaction (see SqliteStore._transaction).
    return sqlite3.connect(path, timeout=BUSY_TIMEOUT_SECS, isolation_level=None)


def migrate(path: str | Path) -> list[str]:
    """Apply pending .sql files in name order; each file runs in its own transaction."""
    applied: list[str] = []
    files = sorted(
        (f for f in resources.files(MIGRATIONS_PACKAGE).iterdir() if f.name.endswith(".sql")),
        key=lambda f: f.name,
    )
    with closing(connect(path)) as conn:
        # WAL lets the CLI read while the app writes; the setting is kept in the file.
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations "
            "(name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        done = {row[0] for row in conn.execute("SELECT name FROM schema_migrations")}
        for file in files:
            if file.name in done:
                continue
            # executescript commits whatever is open before it runs, so the transaction
            # has to be part of the script itself.
            try:
                conn.executescript(
                    "BEGIN;\n"
                    + file.read_text()
                    + "\nINSERT INTO schema_migrations (name, applied_at) "
                    + f"VALUES ('{file.name}', '{_now()}');\nCOMMIT;"
                )
            except sqlite3.Error:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            applied.append(file.name)
    return applied


class SqliteStore:
    """A local file on the app's own volume. One short-lived connection per call.

    The mirrored store calls this from its writer thread and the CLI from another
    process, so no connection is shared between threads.
    """

    def __init__(self, path: str | Path) -> None:
        self._path = path

    def _run(self, sql: str, args: Sequence[object] = ()) -> list[tuple[Any, ...]]:
        with closing(connect(self._path)) as conn:
            return conn.execute(sql, [to_sql(a) for a in args]).fetchall()

    @contextmanager
    def _transaction(self) -> Iterator[sqlite3.Connection]:
        with closing(connect(self._path)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            conn.execute("COMMIT")

    def get_decision(self, day: date) -> DecisionRecord | None:
        rows = self._run(
            "SELECT day, done, action, reason, index_price, moving_average, target, "
            "instrument_id, delta, contracts, filled FROM decisions WHERE day = ?",
            (day,),
        )
        if not rows:
            return None
        r = rows[0]
        return DecisionRecord(
            day=date.fromisoformat(r[0]),
            done=bool(r[1]),
            action=r[2],
            reason=r[3],
            index_price=_decimal(r[4]),
            moving_average=_decimal(r[5]),
            target=r[6],
            instrument_id=r[7],
            delta=_decimal(r[8]),
            contracts=Decimal(r[9]),
            filled=Decimal(r[10]),
        )

    def save_decision(self, r: DecisionRecord) -> None:
        self._run(
            "INSERT INTO decisions (day, done, action, reason, index_price, moving_average, "
            "target, instrument_id, delta, contracts, filled, updated_at) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT (day) DO UPDATE SET done=excluded.done, action=excluded.action, "
            "reason=excluded.reason, index_price=excluded.index_price, "
            "moving_average=excluded.moving_average, target=excluded.target, "
            "instrument_id=excluded.instrument_id, delta=excluded.delta, "
            "contracts=excluded.contracts, filled=excluded.filled, "
            "updated_at=excluded.updated_at",
            (
                r.day, r.done, r.action, r.reason, r.index_price, r.moving_average,
                r.target, r.instrument_id, r.delta, r.contracts, r.filled, _now(),
            ),
        )  # fmt: skip

    def record_fill(self, f: FillRecord) -> None:
        self._run(
            "INSERT INTO fills (order_id, instrument_id, side, contracts, price, fee, ts) "
            "VALUES (?,?,?,?,?,?,?)",
            (f.order_id, f.instrument_id, f.side, f.contracts, f.price, f.fee, f.ts),
        )

    def record_equity(self, s: EquitySnapshot) -> None:
        self._run(
            "INSERT INTO equity_snapshots (ts, equity, position_value, margin_ratio) "
            "VALUES (?,?,?,?) ON CONFLICT (ts) DO NOTHING",
            (s.ts, s.equity, s.position_value, s.margin_ratio),
        )

    def day_open_equity(self, day: date) -> Decimal | None:
        start = datetime.combine(day, datetime.min.time(), tzinfo=UTC)
        rows = self._run(
            "SELECT equity FROM equity_snapshots WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 1",
            (start, start + timedelta(days=1)),
        )
        return Decimal(rows[0][0]) if rows else None

    def record_risk_event(self, ts: datetime, rule: str, detail: str, outcome: str) -> None:
        self._run(
            "INSERT INTO risk_events (ts, rule, detail, outcome) VALUES (?,?,?,?)",
            (ts, rule, detail, outcome),
        )

    def record_order(self, day: date, cycle_id: str, intent: Intent) -> None:
        self._run(
            "INSERT INTO orders_sent (day, cycle_id, intent, ts) VALUES (?,?,?,?)",
            (day, cycle_id, intent.value, _now()),
        )

    def count_orders(self, day: date) -> int:
        return int(self._run("SELECT count(*) FROM orders_sent WHERE day = ?", (day,))[0][0])

    def open_cycles(self, day: date) -> set[str]:
        rows = self._run(
            "SELECT DISTINCT cycle_id FROM orders_sent WHERE day = ? AND intent = ?",
            (day, Intent.SELL_OPEN.value),
        )
        return {row[0] for row in rows}

    def get_trading_state(self) -> tuple[TradingState, str]:
        rows = self._run("SELECT state, reason FROM trading_state")
        return TradingState(rows[0][0]), rows[0][1]

    def set_trading_state(self, state: TradingState, reason: str) -> None:
        self._run(
            "UPDATE trading_state SET state = ?, reason = ?, updated_at = ?",
            (state.value, reason, _now()),
        )

    def param_overrides(self) -> dict[str, dict[str, str]]:
        result: dict[str, dict[str, str]] = {}
        for strategy, key, value in self._run("SELECT strategy, key, value FROM strategy_params"):
            result.setdefault(strategy, {})[key] = value
        return result

    def set_param_override(self, strategy: str, key: str, value: str | None) -> None:
        if value is None:
            self._run("DELETE FROM strategy_params WHERE strategy = ? AND key = ?", (strategy, key))
            return
        self._run(
            "INSERT INTO strategy_params (strategy, key, value, updated_at) VALUES (?,?,?,?) "
            "ON CONFLICT (strategy, key) DO UPDATE SET value = excluded.value, "
            "updated_at = excluded.updated_at",
            (strategy, key, value, _now()),
        )

    def open_params(self) -> dict[str, dict[str, str]]:
        result: dict[str, dict[str, str]] = {}
        for strategy, key, value in self._run("SELECT strategy, key, value FROM open_params"):
            result.setdefault(strategy, {})[key] = value
        return result

    def set_open_params(self, strategy: str, values: dict[str, str]) -> None:
        with self._transaction() as conn:
            conn.execute("DELETE FROM open_params WHERE strategy = ?", (strategy,))
            conn.executemany(
                "INSERT INTO open_params (strategy, key, value) VALUES (?,?,?)",
                [(strategy, key, value) for key, value in values.items()],
            )

    def paused(self) -> set[str]:
        return {row[0] for row in self._run("SELECT strategy FROM strategy_pause")}

    def set_paused(self, strategy: str, paused: bool) -> None:
        if paused:
            self._run(
                "INSERT INTO strategy_pause (strategy, paused_at) VALUES (?,?) "
                "ON CONFLICT DO NOTHING",
                (strategy, _now()),
            )
        else:
            self._run("DELETE FROM strategy_pause WHERE strategy = ?", (strategy,))

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self._run(
            "INSERT INTO control_log (ts, user_id, command, outcome) VALUES (?,?,?,?)",
            (ts, user, command, outcome),
        )
