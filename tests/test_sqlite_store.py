from __future__ import annotations

from contextlib import closing
from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from arb.core.ports import DecisionRecord, EquitySnapshot, FillRecord, TradingState
from arb.core.types import Intent
from arb.store.backfill import HISTORY, AlreadyImported, Table, backfill
from arb.store.mirrored import MirroredStore
from arb.store.sqlite import SqliteStore, connect, migrate

DAY = date(2026, 12, 18)
NOON = datetime(2026, 12, 18, 12, tzinfo=UTC)


@pytest.fixture
def db(tmp_path: Path) -> Path:
    path = tmp_path / "sunshine.db"
    migrate(path)
    return path


def test_migrate_applies_once(tmp_path: Path) -> None:
    path = tmp_path / "x.db"
    assert migrate(path) == ["0001_init.sql"]
    assert migrate(path) == []


def test_decision_round_trip_keeps_decimal_precision(db: Path) -> None:
    store = SqliteStore(db)
    assert store.get_decision(DAY) is None
    record = DecisionRecord(
        day=DAY,
        done=False,
        action="sell",
        reason="r",
        index_price=Decimal("97123.123456789012345678"),
        moving_average=None,
        target="put",
        instrument_id="BTC-USD-261231-95000-P",
        delta=Decimal("-0.25"),
        contracts=Decimal("3"),
    )
    store.save_decision(record)
    assert store.get_decision(DAY) == record
    done = DecisionRecord(day=DAY, done=True, action="hold", reason="again")
    store.save_decision(done)
    assert store.get_decision(DAY) == done


def test_day_open_equity_is_the_first_snapshot_of_the_utc_day(db: Path) -> None:
    store = SqliteStore(db)
    late = datetime(2026, 12, 17, 23, 59, 59, 999999, tzinfo=UTC)
    # 07:30 in UTC+8 is 23:30 UTC the day before.
    other_zone = datetime(2026, 12, 19, 7, 30, tzinfo=timezone(timedelta(hours=8)))
    for ts, equity in [(late, "1"), (NOON, "3"), (NOON - timedelta(hours=11), "2")]:
        store.record_equity(EquitySnapshot(ts, Decimal(equity), None, None))
    store.record_equity(EquitySnapshot(other_zone, Decimal("4"), None, None))
    store.record_equity(EquitySnapshot(NOON - timedelta(hours=11), Decimal("9"), None, None))
    assert store.day_open_equity(DAY) == Decimal("2")
    assert store.day_open_equity(DAY - timedelta(days=1)) == Decimal("1")
    assert store.day_open_equity(DAY + timedelta(days=2)) is None


def test_naive_times_are_refused(db: Path) -> None:
    with pytest.raises(ValueError):
        SqliteStore(db).record_risk_event(datetime(2026, 12, 18), "rule", "d", "o")


def test_orders_and_cycles(db: Path) -> None:
    store = SqliteStore(db)
    store.record_order(DAY, "c1", Intent.SELL_OPEN)
    store.record_order(DAY, "c1", Intent.SELL_OPEN)
    store.record_order(DAY, "c2", Intent.BUY_CLOSE)
    store.record_order(DAY + timedelta(days=1), "c3", Intent.SELL_OPEN)
    assert store.count_orders(DAY) == 3
    assert store.open_cycles(DAY) == {"c1"}


def test_control_state(db: Path) -> None:
    store = SqliteStore(db)
    assert store.get_trading_state() == (TradingState.ACTIVE, "")
    store.set_trading_state(TradingState.HALTED, "loss")
    assert store.get_trading_state() == (TradingState.HALTED, "loss")

    store.set_param_override("s", "k", "1")
    store.set_param_override("s", "k", "2")
    store.set_param_override("s", "j", "3")
    store.set_param_override("s", "j", None)
    assert store.param_overrides() == {"s": {"k": "2"}}

    store.set_open_params("s", {"a": "1", "b": "2"})
    store.set_open_params("s", {"c": "3"})
    assert store.open_params() == {"s": {"c": "3"}}

    store.set_paused("s", True)
    store.set_paused("s", True)
    assert store.paused() == {"s"}
    store.set_paused("s", False)
    assert store.paused() == set()

    store.record_fill(FillRecord("o", "i", "sell", Decimal(1), Decimal("0.01"), Decimal(0), NOON))
    store.record_control(NOON, "u", "/pause", "ok")


def test_mirrored_store_loads_from_sqlite(db: Path) -> None:
    durable = SqliteStore(db)
    durable.record_order(DAY, "c1", Intent.SELL_OPEN)
    durable.set_trading_state(TradingState.REDUCING, "margin")
    durable.set_paused("s", True)
    durable.record_equity(EquitySnapshot(NOON, Decimal("5"), None, None))
    errors: list[str] = []
    mirrored = MirroredStore(durable, on_error=errors.append)
    mirrored.start(DAY)
    try:
        assert mirrored.open_cycles(DAY) == {"c1"}
        assert mirrored.get_trading_state() == (TradingState.REDUCING, "margin")
        assert mirrored.paused() == {"s"}
        assert mirrored.day_open_equity(DAY) == Decimal("5")
        mirrored.set_paused("t", True)
    finally:
        mirrored.close()
    assert durable.paused() == {"s", "t"}
    assert errors == []


class FakeHistory:
    """Rows typed as psycopg returns them."""

    def __init__(self, rows: dict[str, list[tuple[Any, ...]]]) -> None:
        self._rows = rows

    def rows(self, table: Table) -> list[tuple[Any, ...]]:
        return self._rows.get(table.name, [])


OLD_DAY = date(2026, 11, 2)
OLD_TS = datetime(2026, 11, 2, 9, tzinfo=UTC)


def _history() -> FakeHistory:
    return FakeHistory(
        {
            "decisions": [
                (OLD_DAY, True, "sell", "old", Decimal("90000.5"), Decimal("89000"), "put",
                 "BTC-USD-261115-89000-P", Decimal("-0.3"), Decimal(2), Decimal(2), OLD_TS),
                (DAY, True, "hold", "from the old store", None, None, None, None, None,
                 Decimal(0), Decimal(0), NOON),
            ],
            "fills": [("o1", "BTC-USD-261115-89000-P", "sell", Decimal(2), Decimal("0.0123"),
                       Decimal("0.0003"), OLD_TS)],
            "equity_snapshots": [(OLD_TS, Decimal("1.5"), None, Decimal("0.1")),
                                 (NOON, Decimal("8"), None, None)],
            "risk_events": [(OLD_TS, "rule", "detail", "refused")],
            "orders_sent": [(OLD_DAY, "c0", "SELL_OPEN", OLD_TS)],
            "control_log": [(OLD_TS, "42", "/status", "ok")],
        }
    )  # fmt: skip


def test_backfill_appends_history_and_keeps_rows_the_app_wrote(db: Path) -> None:
    store = SqliteStore(db)
    mine = DecisionRecord(day=DAY, done=False, action="sell", reason="new app")
    store.save_decision(mine)
    store.record_equity(EquitySnapshot(NOON, Decimal("7"), None, None))
    store.record_order(DAY, "c9", Intent.SELL_OPEN)

    counts = backfill(_history(), db, "postgres")

    assert {name: (c.read, c.inserted) for name, c in counts.items()} == {
        "decisions": (2, 1),
        "fills": (1, 1),
        "equity_snapshots": (2, 1),
        "risk_events": (1, 1),
        "orders_sent": (1, 1),
        "control_log": (1, 1),
    }
    assert store.get_decision(DAY) == mine
    old = store.get_decision(OLD_DAY)
    assert old is not None and old.index_price == Decimal("90000.5") and old.done
    assert store.day_open_equity(DAY) == Decimal("7")
    assert store.day_open_equity(OLD_DAY) == Decimal("1.5")
    assert store.open_cycles(OLD_DAY) == {"c0"}
    assert store.open_cycles(DAY) == {"c9"}
    assert store.get_trading_state() == (TradingState.ACTIVE, "")


def test_backfill_runs_once_per_source(db: Path) -> None:
    backfill(_history(), db, "postgres")
    with pytest.raises(AlreadyImported):
        backfill(_history(), db, "postgres")
    with closing(connect(db)) as conn:
        assert conn.execute("SELECT count(*) FROM fills").fetchone() == (1,)


def test_backfill_writes_nothing_when_a_row_fails(db: Path) -> None:
    broken = FakeHistory({**_history()._rows, "control_log": [(OLD_TS, "u", None, "ok")]})
    with pytest.raises(Exception, match="NOT NULL"):
        backfill(broken, db, "postgres")
    with closing(connect(db)) as conn:
        assert conn.execute("SELECT count(*) FROM fills").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM imports").fetchone() == (0,)
    assert [t.name for t in HISTORY][-1] == "control_log"
