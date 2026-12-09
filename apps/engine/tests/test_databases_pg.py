"""The two databases as PostgreSQL enforces them, behind the engine's own code.

Needs a scratch PostgreSQL server; without one these are not run:

    ITEM_STORE_TEST_URL=postgresql://postgres@127.0.0.1:5432/postgres uv run pytest -q \\
        tests/test_databases_pg.py

The item store is built from the signer's migrations (`apps/signer/drizzle`), the main
database from the engine's, and each is reached as the role the engine's process uses.
"""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

import psycopg
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from psycopg import conninfo

from arb.control.operator_bot import OperatorBot, PgOperatorTables
from arb.control.types import Reply
from arb.core.ports import TradingState
from arb.items.client import DuplicateRequest, ItemClient, PgItemTables
from arb.items.contracts import validator
from arb.store.postgres import PostgresStore, migrate, pending_migrations
from arb.store.warden_tables import PgWardenTables
from tests.fakes import RECEIPT_KEY

ADMIN = os.environ.get("ITEM_STORE_TEST_URL")
pytestmark = pytest.mark.skipif(not ADMIN, reason="ITEM_STORE_TEST_URL is not set")
DRIZZLE = Path(__file__).resolve().parents[2] / "signer" / "drizzle"
NOW = datetime(2026, 12, 8, 9, tzinfo=UTC)
KEY = Ed25519PrivateKey.generate()


def _fresh(prefix: str) -> Iterator[str]:
    """A new database on the scratch server, dropped afterwards; its owner's URL."""
    assert ADMIN is not None
    name = f"{prefix}_{uuid.uuid4().hex[:12]}"
    with psycopg.connect(ADMIN, autocommit=True) as conn:
        conn.execute(f"CREATE DATABASE {name}")
    try:
        yield conninfo.make_conninfo(ADMIN, dbname=name)
    finally:
        with psycopg.connect(ADMIN, autocommit=True) as conn:
            conn.execute(f"DROP DATABASE {name} WITH (FORCE)")


def _as(url: str, role: str) -> str:
    return conninfo.make_conninfo(url, options=f"-c role={role}")


@pytest.fixture
def item_store() -> Iterator[str]:
    """The item store with every migration of the signer's applied, as its owner made it."""
    for url in _fresh("items_engine_test"):
        tags = [
            e["tag"] for e in json.loads((DRIZZLE / "meta/_journal.json").read_text())["entries"]
        ]
        with psycopg.connect(url, autocommit=True) as conn:
            for tag in tags:
                for statement in (
                    (DRIZZLE / f"{tag}.sql").read_text().split("--> statement-breakpoint")
                ):
                    conn.execute(statement.encode())
        yield url


def _client(item_store: str, strategy: str = "Agent-001") -> ItemClient:
    return ItemClient(
        PgItemTables(_as(item_store, "item_engine"), None),
        strategy,
        KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "agent",
        now=lambda: NOW,
        slot="main-trade",
    )


OPEN = {
    "kind": "open",
    "order": {
        "instrument": "BTC-USD-261218-92000-P",
        "side": "sell",
        "size": "1",
        "price": "0.0155",
    },
}


def test_the_item_store_takes_one_item_per_strategy_and_request_id_and_a_retry_finds_it(
    item_store: str,
) -> None:
    first = _client(item_store)
    item = first.submit(OPEN, "open-0001")
    # A process that restarted knows nothing: the store refuses its second item.
    restarted = _client(item_store)
    with pytest.raises(DuplicateRequest):
        restarted.submit({**OPEN, "order": {**OPEN["order"], "size": "2"}}, "open-0001")
    found = restarted.find("open-0001")
    assert found is not None
    assert (found.id, found.request_id, found.action) == (item, "open-0001", OPEN)
    assert found.submitted_at.endswith("Z")
    assert restarted.find("open-0002") is None
    # Another strategy may use the same request id, and the nonce the refusal did not spend
    # goes to the strategy's next item.
    other = _client(item_store, "Agent-002").submit(OPEN, "open-0001")
    reprice = restarted.submit({"kind": "reprice", "parent": item, "price": "0.016"}, "repr-0001")
    with psycopg.connect(item_store) as conn:
        rows = conn.execute("SELECT id, strategy, nonce, body FROM items ORDER BY pos").fetchall()
    assert [(r[0], r[1], r[2]) for r in rows] == [
        (item, "Agent-001", 0),
        (other, "Agent-002", 0),
        (reprice, "Agent-001", 1),
    ]
    stored = {"id": rows[0][0], "body": rows[0][3], "signature": "x" * 86}
    assert [e.message for e in validator("item.v2").iter_errors(stored)] == []


def test_a_strategys_orders_are_read_back_newest_first_with_the_reprices_of_each(
    item_store: str,
) -> None:
    client = _client(item_store)
    opened = client.submit(OPEN, "open-0001")
    moved = client.submit({"kind": "reprice", "parent": opened, "price": "0.016"}, "repr-0001")
    client.submit({"kind": "cancel", "parent": moved}, "cancel-0001")
    _client(item_store, "Agent-002").submit(OPEN, "open-0009")
    later = _client(item_store)
    assert [w.request_id for w in later.recent(10)] == ["cancel-0001", "repr-0001", "open-0001"]
    assert [w.id for w in later.recent(10, "open")] == [opened]
    assert [w.request_id for w in later.recent(1)] == ["cancel-0001"]
    assert [w.id for w in later.replacing(opened)] == [moved]
    assert later.replacing(moved) == []


def test_a_version_1_item_has_no_request_id_and_any_number_may_be_written(item_store: str) -> None:
    client = ItemClient(
        PgItemTables(_as(item_store, "item_engine"), None),
        "SmaStrike-001",
        KEY,
        RECEIPT_KEY.public_key(),
        "preview",
        "sma",
        now=lambda: NOW,
    )
    client.submit(OPEN)
    client.submit(OPEN, "ignored-by-version-1")
    with psycopg.connect(item_store) as conn:
        rows = conn.execute("SELECT nonce, request_id FROM items ORDER BY pos").fetchall()
    assert rows == [(0, None), (1, None)]


@pytest.fixture
def main_db() -> Iterator[str]:
    yield from _fresh("main_engine_test")


def test_the_main_database_has_no_order_request_tables_after_its_migrations(main_db: str) -> None:
    applied = migrate(main_db)
    assert "0009_order_requests.sql" in applied
    assert "0010_drop_order_requests.sql" in applied
    assert pending_migrations(main_db) == []
    with psycopg.connect(main_db) as conn:
        tables = conn.execute(
            "SELECT count(*) FROM information_schema.tables "
            "WHERE table_name IN ('order_requests', 'order_events')"
        ).fetchone()
        leftovers = conn.execute(
            "SELECT count(*) FROM pg_proc WHERE proname = 'arb_control_queues_remote_only'"
        ).fetchone()
        grants = conn.execute(
            "SELECT count(*) FROM information_schema.role_table_grants "
            "WHERE table_name IN ('order_requests', 'order_events')"
        ).fetchone()
    assert (tables, leftovers, grants) == ((0,), (0,), (0,))
    # The control API's role still reads what it needs, and has nothing left of the queue.
    with psycopg.connect(_as(main_db, "arb_control")) as conn:
        conn.execute("SELECT count(*) FROM manifests")
        with pytest.raises(psycopg.errors.UndefinedTable):
            conn.execute("SELECT count(*) FROM order_requests")


def test_a_wardens_rows_are_its_strategys_own_and_the_operator_bot_reaches_only_its_part(
    main_db: str,
) -> None:
    migrate(main_db)
    mine, other = PgWardenTables(main_db, "Agent-001"), PgWardenTables(main_db, "Agent-002")
    mine.remember("cycle", "3")
    other.remember("cycle", "9")
    mine.remember("cycle", "4")
    mine.remember("gone", "x")
    mine.remember("gone", None)
    assert (mine.recall("cycle"), mine.keys(), other.recall("cycle")) == ("4", 1, "9")
    mine.publish_account(NOW, Decimal("1.2"), None, [("BTC-USD-261113-90000-P", Decimal(-1))])
    # The operator bot, as the supervisor's role: pause, a close request, the account.
    with psycopg.connect(_as(main_db, "arb_supervisor"), autocommit=True) as conn:
        conn.execute("INSERT INTO strategy_pause (strategy) VALUES ('Agent-001')")
        conn.execute(
            "INSERT INTO strategy_close_requests (strategy, requested_by) "
            "VALUES ('Agent-001', 'operator:alice')"
        )
        conn.execute(
            "INSERT INTO control_log (ts, user_id, command, outcome) "
            "VALUES (now(), 'alice', 'close Agent-001', 'requested')"
        )
        account = conn.execute(
            "SELECT equity, margin_ratio, positions FROM strategy_accounts "
            "WHERE strategy = 'Agent-001'"
        ).fetchone()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("SELECT value FROM strategy_state")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("UPDATE strategy_accounts SET equity = 0")
    assert account == (
        Decimal("1.2"),
        None,
        [{"instrument": "BTC-USD-261113-90000-P", "contracts": "-1"}],
    )
    assert (mine.paused(), other.paused()) == (True, False)
    assert other.take_close_requests() == []
    assert mine.take_close_requests() == ["operator:alice"]
    assert mine.take_close_requests() == []


def test_the_operator_bot_reaches_each_warden_only_through_rows_it_may_write(main_db: str) -> None:
    migrate(main_db)
    warden = PgWardenTables(main_db, "Agent-001")
    warden.publish_account(NOW, Decimal("0.5"), Decimal("12"), [])
    bot = OperatorBot(
        PgOperatorTables(_as(main_db, "arb_supervisor")),
        frozenset({7}),
        frozenset(),
        False,
        lambda: NOW,
    )
    bot.live(["Agent-001"])
    page = bot.handle_command(7, "alice", "/status")
    assert page is not None and "权益：<code>0.50000</code>" in page.text

    def press(reply: Reply, label: str) -> Reply:
        data = next(b.data for row in reply.buttons for b in row if label in b.text)
        return bot.handle_button(7, "alice", data)

    press(press(page, "立刻平仓"), "确认")
    assert (warden.paused(), warden.take_close_requests()) == (True, ["telegram"])
    press(press(page, "全部停机"), "确认")
    state, reason = PostgresStore(main_db, "Agent-001").get_trading_state()
    assert (state, reason) == (TradingState.HALTED, "all strategies: operator: halt from Telegram")
