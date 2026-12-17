"""The two databases as PostgreSQL enforces them, behind the engine's own code.

Needs a scratch PostgreSQL server; without one these are not run:

    ITEM_STORE_TEST_URL=postgresql://postgres@127.0.0.1:5432/postgres uv run pytest -q \\
        tests/test_databases_pg.py

The item store is built from the signer's migrations (`apps/signer/drizzle`), the main
database from the engine's, and each is reached as the role the engine's process uses.
"""

from __future__ import annotations

import dataclasses
import json
import os
import threading
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import psycopg
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from psycopg import conninfo

from arb.hosted.desk import Outcome
from arb.hosted.requests import PgRequests, take_up
from arb.items.client import DuplicateRequest, ItemClient, PgItemTables
from arb.items.codec import ChainHead
from arb.items.contracts import validator
from arb.orders import Intent
from arb.store.postgres import PostgresStore, migrate, pending_migrations
from arb.store.records import FillRecord
from arb.store.warden_tables import PgWardenTables, Press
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
        "demo",
        now=lambda: NOW,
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
    assert [e.message for e in validator("item.v3").iter_errors(stored)] == []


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


def test_the_console_role_reads_and_appends_what_it_shows_and_the_control_api_role_is_gone(
    main_db: str,
) -> None:
    migrate(main_db)
    with psycopg.connect(main_db) as conn:
        roles = conn.execute(
            "SELECT count(*) FROM information_schema.role_table_grants "
            "WHERE grantee = 'arb_control'"
        ).fetchone()
        conn.execute(
            "INSERT INTO strategy_secrets (strategy, kind, sealed, public_info) "
            "VALUES ('Agent-001', 'okx_read:main-read', 'sealed-bytes', 'fp')"
        )
    assert roles == (0,)
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        conn.execute(
            "INSERT INTO strategies (id, subaccount, strategy_path, config_path, config, kind, "
            "agent) VALUES ('Agent-001', 'sub-1', 'agent', 'agent', '{}', 'agent', 'agt_1')"
        )
        conn.execute(
            "INSERT INTO manifests (hash, strategy, body, submitted_by) "
            "VALUES (%s, 'Agent-001', '{}', 'agt_1')",
            ("ab" * 32,),
        )
        fingerprint = conn.execute(
            "SELECT public_info FROM strategy_secrets WHERE strategy = 'Agent-001'"
        ).fetchone()
        conn.execute("SELECT count(*) FROM strategy_accounts")
        # It shows how equity changed, and a strategy's commands, status lines
        # and the answers to each press.
        conn.execute("SELECT count(*) FROM equity_snapshots")
        conn.execute("SELECT panel FROM strategy_panels")
        conn.execute("SELECT request, reply FROM strategy_commands")
        refused = []
        for statement in (
            "SELECT sealed FROM strategy_secrets",
            "UPDATE strategies SET enabled = true",
            "UPDATE strategies SET approved_hash = 'x'",
            "DELETE FROM manifests",
            "UPDATE manifests SET body = '{}'",
            "INSERT INTO strategy_panels (strategy, panel) VALUES ('Agent-001', '{}')",
            "SELECT count(*) FROM fills",
            "UPDATE strategies SET approved_registration = NULL",
            "UPDATE trading_state SET state = 'ACTIVE'",
            "SELECT count(*) FROM strategy_state",
            "INSERT INTO strategy_commands (request, strategy, command) "
            f"VALUES ('{'ab' * 32}', 'Agent-001', 'pause')",
            "UPDATE strategies SET read_key = NULL",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
            refused.append(statement)
    assert fingerprint == ("fp",)
    assert len(refused) == 12


def test_the_limits_closes_and_risk_files_of_before_stay_as_history_nobody_writes(
    main_db: str,
) -> None:
    migrate(main_db)
    for role, table in (
        ("arb_console", "strategy_limits"),
        ("arb_console", "risk_files"),
        ("arb_strategy", "strategy_close_requests"),
    ):
        with psycopg.connect(_as(main_db, role), autocommit=True) as conn:
            conn.execute(f"SELECT count(*) FROM {table}")
    for role, statement in (
        (
            "arb_supervisor",
            'INSERT INTO strategy_limits (strategy, "limit", value, request) '
            f"VALUES ('S-1', 'x', '1', '{'ab' * 32}')",
        ),
        ("arb_supervisor", "DELETE FROM risk_files"),
        ("arb_supervisor", "INSERT INTO strategy_close_requests (strategy) VALUES ('S-1')"),
        ("arb_strategy", "UPDATE strategy_close_requests SET taken_at = now()"),
    ):
        with (
            psycopg.connect(_as(main_db, role), autocommit=True) as conn,
            pytest.raises(psycopg.errors.InsufficientPrivilege),
        ):
            conn.execute(statement)


def test_a_wardens_rows_are_its_strategys_own_and_a_press_reaches_only_its_warden(
    main_db: str,
) -> None:
    migrate(main_db)
    with psycopg.connect(main_db, autocommit=True) as conn:
        for sid in ("Agent-001", "Agent-002"):
            conn.execute(
                "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
                "VALUES (%s, 'agent', 'agent', '{}', 'agent', 'agt_1')",
                (sid,),
            )
    mine, other = PgWardenTables(main_db, "Agent-001"), PgWardenTables(main_db, "Agent-002")
    mine.remember("cycle", "3")
    other.remember("cycle", "9")
    mine.remember("cycle", "4")
    mine.remember("gone", "x")
    mine.remember("gone", None)
    assert (mine.recall("cycle"), mine.keys(), other.recall("cycle")) == ("4", 1, "9")
    mine.beat(NOW)
    mine.publish_report({"version": 1, "summary": "空仓"}, NOW)
    other.beat(NOW)
    mine.publish_panel({"defaults": [], "commands": []})
    mine.publish_panel({"defaults": [{"command": "pause", "description": "x"}]})
    # The supervisor writes each press a human approved; the strategy's warden takes its own.
    first, second, others = "a1" * 32, "b2" * 32, "c3" * 32
    with psycopg.connect(_as(main_db, "arb_supervisor"), autocommit=True) as conn:
        for request, sid, command, data in (
            (first, "Agent-001", "leverage", "1.5"),
            (second, "Agent-001", "pause", None),
            (others, "Agent-002", "close", None),
        ):
            conn.execute(
                "INSERT INTO strategy_commands (request, strategy, command, data) "
                "VALUES (%s, %s, %s, %s)",
                (request, sid, command, data),
            )
        for statement in (
            "SELECT value FROM strategy_state",
            "SELECT report FROM strategy_reports",
            "UPDATE strategy_commands SET reply = '{}'",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
    assert mine.take_presses() == [Press(first, "leverage", "1.5"), Press(second, "pause", None)]
    assert mine.take_presses() == []
    mine.answer(first, {"text": "ok"})
    mine.answer(first, {"text": "again"})
    mine.answer(others, {"text": "not mine"})
    # A restarted warden ends what it took and never answered, and only its own.
    assert mine.end_unanswered({"text": "unknown"}) == [second]
    assert other.end_unanswered({"text": "unknown"}) == []
    # A press waiting since before a moment ago is ended for good, only its own strategy's.
    assert mine.end_untaken({"text": "stale"}, datetime.now(UTC)) == []
    mine.set_paused(True)
    assert (mine.paused(), other.paused()) == (True, False)
    # A close-all runs past a restart of the warden; done, the pause stays.
    mine.set_closing(True)
    assert (mine.closing(), other.closing()) == (True, False)
    mine.set_closing(False)
    assert (mine.closing(), mine.paused()) == (False, True)
    with psycopg.connect(_as(main_db, "arb_console")) as conn:
        replies = conn.execute(
            "SELECT request, reply FROM strategy_commands WHERE reply IS NOT NULL"
        ).fetchall()
        panels = conn.execute("SELECT strategy, panel FROM strategy_panels").fetchall()
        reports = conn.execute(
            "SELECT strategy, report, made_at, beat_at FROM strategy_reports ORDER BY strategy"
        ).fetchall()
        # 刷新 asks the strategy's warden for a new report; it needs no passkey.
        conn.execute(
            "INSERT INTO strategy_reports (strategy, refresh_asked_at) VALUES ('Agent-001', %s) "
            "ON CONFLICT (strategy) DO UPDATE SET refresh_asked_at = EXCLUDED.refresh_asked_at",
            (NOW,),
        )
        conn.commit()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("UPDATE strategy_reports SET report = '{}'")
    assert (mine.refresh_asked(), other.refresh_asked()) == (NOW, None)
    assert reports == [
        ("Agent-001", {"version": 1, "summary": "空仓"}, NOW, NOW),
        ("Agent-002", None, None, NOW),
    ]
    assert sorted(replies) == [(first, {"text": "ok"}), (second, {"text": "unknown"})]
    assert panels == [("Agent-001", {"defaults": [{"command": "pause", "description": "x"}]})]
    # A warden only marks a press taken and answers it; it cannot rewrite what was pressed.
    with (
        psycopg.connect(_as(main_db, "arb_strategy"), autocommit=True) as conn,
        pytest.raises(psycopg.errors.InsufficientPrivilege),
    ):
        conn.execute("UPDATE strategy_commands SET command = 'close'")


def test_a_strategy_process_role_keeps_its_records_and_reaches_nothing_else(
    main_db: str,
) -> None:
    migrate(main_db)
    url = _as(main_db, "arb_strategy")
    assert pending_migrations(url) == []
    store = PostgresStore(url, "Agent-001")
    store.record_fill(
        FillRecord(
            "o-1", "BTC-USD-261218-92000-P", "SELL", Decimal(1), Decimal("0.0155"), None, NOW
        )
    )
    store.record_risk_event(NOW, "max_size", "2 > 1", "rejected")
    store.record_order(NOW.date(), "c1", Intent.SELL_OPEN)
    with psycopg.connect(main_db, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
            "VALUES ('Agent-001', 'agent', 'agent', '{}', 'agent', 'agt_1')"
        )
    warden = PgWardenTables(url, "Agent-001")
    warden.remember("decision", "{}")
    warden.beat(NOW)
    warden.publish_report({"version": 1, "summary": "空仓"}, NOW)
    warden.publish_report({"version": 1, "summary": "持仓中"}, NOW)
    assert (warden.take_presses(), warden.refresh_asked()) == ([], None)
    # Each accepted report is history too; the warden prunes its own rows, the console reads.
    old = NOW - timedelta(days=91)
    warden.keep_report({"version": 1, "summary": "很久以前"}, old, old)
    warden.keep_report({"version": 1, "summary": "空仓"}, NOW, NOW - timedelta(days=90))
    warden.keep_report({"version": 1, "summary": "持仓中"}, NOW, NOW - timedelta(days=90))
    with psycopg.connect(_as(main_db, "arb_console")) as conn:
        history = conn.execute(
            "SELECT made_at, report FROM strategy_report_history WHERE strategy = %s "
            "AND made_at >= %s ORDER BY made_at",
            ("Agent-001", old),
        ).fetchall()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("DELETE FROM strategy_report_history")
    # One row per moment: a second report of the same instant leaves the first.
    assert history == [(NOW, {"version": 1, "summary": "空仓"})]
    with (
        psycopg.connect(_as(main_db, "arb_supervisor")) as conn,
        pytest.raises(psycopg.errors.InsufficientPrivilege),
    ):
        conn.execute("SELECT count(*) FROM strategy_report_history")
    heads = PgItemTables("unused", url)
    heads.remember_head(ChainHead(3, "r-3"))
    heads.remember_head(ChainHead(4, "r-4"))
    assert heads.known_head() == ChainHead(4, "r-4")
    with psycopg.connect(main_db) as conn:
        fee = conn.execute("SELECT fee FROM fills WHERE order_id = 'o-1'").fetchone()
    # A receipt's fill has no fee: none is written, not a zero.
    assert fee == (None,)
    # Not the strategies, their sealed keys, manifests and code, nor the control API's rows.
    for table in (
        "strategies",
        "strategy_secrets",
        "key_requests_used",
        "manifests",
        "code_bundles",
        "strategy_settings",
        "submissions",
        "enable_requests",
    ):
        with psycopg.connect(url) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(f"SELECT count(*) FROM {table}")
    with psycopg.connect(url) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute("CREATE TABLE mine (x int)")
    # What it once read of the account for display stays as history it cannot write.
    for statement in (
        "INSERT INTO equity_snapshots (strategy, ts, equity) VALUES ('Agent-001', now(), 1)",
        "UPDATE strategy_accounts SET equity = 0",
        "UPDATE strategy_reports SET refresh_asked_at = now()",
    ):
        with psycopg.connect(url) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(statement)


def _ask(item_store: str, request_id: str, strategy: str = "Agent-001", age: str = "") -> None:
    """The console's row for an agent's request; `age` dates it back, as only the owner can."""
    body = json.dumps({"strategy": strategy, "request_id": request_id, "action": OPEN})
    if age:
        with psycopg.connect(item_store) as conn:
            conn.execute(
                "INSERT INTO order_requests (strategy, request_id, agent, body, requested_at) "
                f"VALUES (%s, %s, 'agt_1', %s, now() - interval '{age}')",
                (strategy, request_id, body),
            )
        return
    with psycopg.connect(_as(item_store, "item_console")) as conn:
        conn.execute(
            "INSERT INTO order_requests (strategy, request_id, agent, body) "
            "VALUES (%s, %s, 'agt_1', %s)",
            (strategy, request_id, body),
        )


def test_a_remote_host_takes_up_its_own_requests_and_none_is_placed_late(item_store: str) -> None:
    requests = PgRequests(_as(item_store, "item_engine"), "Agent-001")
    client = _client(item_store)
    _ask(item_store, "open-0001")
    _ask(item_store, "open-0002")
    _ask(item_store, "open-0009", strategy="Agent-002")
    _ask(item_store, "open-0003", age="1 hour")
    _ask(item_store, "open-0004", age="14 seconds")
    seen = []

    def handle(body: Any) -> Outcome:
        rid = body["request_id"]
        seen.append(rid)
        if rid == "open-0002":
            return Outcome(rid, "refused", "risk gate: price")
        if rid == "open-0004":
            time.sleep(1.5)
        return Outcome(rid, "submitted", order_id=client.submit(OPEN, rid))

    outcomes = take_up(requests, handle)
    assert [(o.request_id, o.status) for o in outcomes] == [
        ("open-0001", "submitted"),
        ("open-0002", "refused"),
        ("open-0003", "expired"),
    ]
    # The fourth waited too long by the time its item was written: the store refused it, and
    # the next round finds it expired.
    assert seen == ["open-0001", "open-0002", "open-0004"]
    assert [(o.request_id, o.status) for o in take_up(requests, handle)] == [
        ("open-0004", "expired")
    ]
    assert [w.request_id for w in requests.waiting()] == []
    with psycopg.connect(item_store) as conn:
        rows = conn.execute(
            "SELECT request_id, outcome, detail FROM order_requests ORDER BY pos"
        ).fetchall()
        items = conn.execute("SELECT request_id FROM items ORDER BY pos").fetchall()
    assert rows == [
        ("open-0001", None, None),
        ("open-0002", "refused", "risk gate: price"),
        ("open-0009", None, None),
        ("open-0003", "expired", "not taken up in time; never placed"),
        ("open-0004", "expired", "not taken up in time; never placed"),
    ]
    assert items == [("open-0001",)]


def test_a_remote_host_is_woken_by_the_consoles_request(item_store: str) -> None:
    requests = PgRequests(_as(item_store, "item_engine"), "Agent-001")
    woken, stop = threading.Event(), threading.Event()
    calls: list[int] = []

    def wake() -> None:
        calls.append(1)
        woken.set()

    listener = threading.Thread(target=requests.listen, args=(wake, stop), daemon=True)
    listener.start()
    # It wakes once when it starts listening, to look at what came before.
    assert woken.wait(10)
    woken.clear()
    _ask(item_store, "open-0009", strategy="Agent-002")
    _ask(item_store, "open-0001")
    assert woken.wait(10) and len(calls) == 2
    stop.set()


def test_the_key_library_is_held_across_a_restart_and_the_console_reads_only_its_status(
    main_db: str,
) -> None:
    from arb.items.contracts import key_id
    from arb.supervisor.library import PgLibraryTables
    from tests.test_key_library import READ_ADD, READ_KEY_ID, add_request, supervisor
    from tests.test_supervisor import SoftPasskey

    migrate(main_db)
    tables, p = PgLibraryTables(_as(main_db, "arb_supervisor")), SoftPasskey()
    first = supervisor(tables=tables, p=p)
    first.ask(READ_ADD["request"])
    first.intake.tick()
    with psycopg.connect(main_db) as conn:
        # Read now: a later request's mark prunes used ids already expired by the database's
        # clock, and the vector's expiry is in the past.
        used = conn.execute(
            "SELECT count(*) FROM key_requests_used WHERE id = %s", (READ_ADD["request"]["id"],)
        ).fetchone()
    assert used == (1,)
    # A request that does not verify leaves the held key's row as it is.
    first.ask(add_request("test-library-swapped-key", named_id=READ_KEY_ID))
    first.intake.tick()
    restarted = supervisor(tables=PgLibraryTables(_as(main_db, "arb_supervisor")), p=p)
    report = {s.key_id: s.record() for s in restarted.library.start()}
    assert restarted.alerts == []
    assert report[READ_KEY_ID]["state"] == "stored"
    assert report[READ_KEY_ID]["request"] == READ_ADD["request"]["id"]
    assert report[READ_KEY_ID]["reported"]["perm"] == ["read_only"]
    held = restarted.held_key()
    assert held is not None and held.secret == READ_ADD["opened"]["secret"]
    with psycopg.connect(main_db) as conn:
        sealed = conn.execute("SELECT sealed FROM library_keys").fetchone()
    assert sealed is not None and READ_ADD["opened"]["secret"] not in sealed[0]
    # A key the venue says can trade is refused, and only its status is written.
    restarted.venue.perm = "read_only,trade"
    restarted.ask(add_request("test-library-trading-key"))
    restarted.intake.tick()
    assert list(restarted.tables.sealed()) == [READ_KEY_ID]

    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        shown = conn.execute("SELECT key_id, state, uid, okx_label FROM library_status").fetchall()
        reason = conn.execute(
            "SELECT reason FROM library_status WHERE key_id = %s",
            (key_id("test-library-trading-key"),),
        ).fetchone()
        refused = []
        for statement in (
            "SELECT sealed FROM library_keys",
            "SELECT key_id FROM library_keys",
            "DELETE FROM library_keys",
            "UPDATE library_status SET state = 'removed'",
            "DELETE FROM library_status",
            "INSERT INTO library_status (key_id, state, checked_at, request) "
            f"VALUES ('{'ab' * 32}', 'removed', now(), '{'ab' * 32}')",
            "INSERT INTO key_requests_used (id, expires_at) VALUES ('x', now())",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
            refused.append(statement)
    assert sorted(shown) == sorted(
        [
            (READ_KEY_ID, "stored", "448811", "sun-read"),
            (key_id("test-library-trading-key"), "refused", "448811", "sun-read"),
        ]
    )
    assert reason == ("密钥可以交易",)
    assert len(refused) == 7


def test_an_enable_keeps_the_environment_keys_and_only_the_supervisor_sets_them(
    main_db: str,
) -> None:
    from arb.supervisor.strategies import PgStrategyTables

    migrate(main_db)
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        for sid in ("Demo-001", "Live-001"):
            conn.execute(
                "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
                "VALUES (%s, 'agent', 'agent', '{}', 'agent', 'agt_1')",
                (sid,),
            )
    supervisor = PgStrategyTables(_as(main_db, "arb_supervisor"))
    assert {s.id: s.env for s in supervisor.rows()} == {"Demo-001": "demo", "Live-001": "demo"}
    keys = {"trade": "a1" * 32, "read": "b2" * 32}
    enable = {"env": "live", "keys": keys, "subaccount_uid": "448811"}
    supervisor.enable("Live-001", "ab" * 32, "cd" * 32, enable)
    # A disable keeps what its enable chose.
    supervisor.disable("Live-001")
    [live] = [s for s in supervisor.rows() if s.id == "Live-001"]
    assert (live.enabled, live.env, live.read_key, live.subaccount_uid) == (
        False,
        "live",
        keys["read"],
        "448811",
    )
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        shown = conn.execute(
            "SELECT id, env, read_key, subaccount_uid FROM strategies ORDER BY 1"
        ).fetchall()
        for statement in (
            "UPDATE strategies SET env = 'live'",
            "UPDATE strategies SET trade_key = NULL",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
    assert shown == [("Demo-001", "demo", None, None), ("Live-001", "live", keys["read"], "448811")]
    with psycopg.connect(_as(main_db, "arb_supervisor"), autocommit=True) as conn:
        for statement in (
            "UPDATE strategies SET env = 'release' WHERE id = 'Demo-001'",
            "UPDATE strategies SET read_key = 'not a key id' WHERE id = 'Demo-001'",
        ):
            with pytest.raises(psycopg.errors.CheckViolation):
                conn.execute(statement)


def test_the_supervisor_alone_stores_each_strategys_lifecycle_and_its_transitions_stay(
    main_db: str,
) -> None:
    from datetime import timedelta

    from arb.supervisor.lifecycle import Moved, PgBeats, PgLifecycleTables, Record

    migrate(main_db)
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        conn.execute(
            "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
            "VALUES ('Agent-001', 'agent', 'agent', '{}', 'agent', 'agt_1')"
        )
    PgWardenTables(_as(main_db, "arb_strategy"), "Agent-001").beat(NOW)
    as_supervisor = _as(main_db, "arb_supervisor")
    tables = PgLifecycleTables(as_supervisor)
    assert PgBeats(as_supervisor).beats() == {"Agent-001": NOW}
    later = NOW + timedelta(seconds=5)
    starting = Record("Agent-001", "starting", NOW, "ab" * 32, "cd" * 32)
    tables.save(starting, Moved("Agent-001", "off", "starting", "approved", None, "ab" * 32, NOW))
    restarting = Record("Agent-001", "restarting", later, "ab" * 32, "cd" * 32, later, (NOW, later))
    tables.save(
        restarting,
        Moved("Agent-001", "starting", "restarting", "exited", "x exited with 1", "ab" * 32, later),
    )
    assert tables.records() == [restarting]
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        current = conn.execute(
            "SELECT state, restart_at FROM strategy_lifecycle WHERE strategy = 'Agent-001'"
        ).fetchall()
        moves = conn.execute(
            "SELECT from_state, to_state, event, detail, at FROM strategy_transitions ORDER BY pos"
        ).fetchall()
        for statement in (
            "UPDATE strategy_lifecycle SET state = 'running'",
            "INSERT INTO strategy_transitions (strategy, from_state, to_state, event, at) "
            "VALUES ('Agent-001', 'off', 'running', 'approved', now())",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
    assert current == [("restarting", later)]
    assert moves == [
        ("off", "starting", "approved", None, NOW),
        ("starting", "restarting", "exited", "x exited with 1", later),
    ]
    for who in (as_supervisor, main_db):
        with psycopg.connect(who, autocommit=True) as conn:
            for statement in (
                "UPDATE strategy_transitions SET detail = 'rewritten'",
                "DELETE FROM strategy_transitions",
            ):
                with pytest.raises(
                    (psycopg.errors.InsufficientPrivilege, psycopg.errors.RaiseException)
                ):
                    conn.execute(statement)
    with psycopg.connect(as_supervisor, autocommit=True) as conn:
        with pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("UPDATE strategy_lifecycle SET state = 'held'")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("SELECT report FROM strategy_reports")


def test_the_supervisor_reads_command_presses_and_undos_and_alone_hands_them_over(
    item_store: str, main_db: str
) -> None:
    # A press: the console appends the signed request and its undo; only the supervisor writes
    # the press the strategy's warden takes.
    from arb.supervisor.commands import PgPresses
    from arb.supervisor.held import PgOutcomes, PgSignedRows, PgUndos

    rid, other = "a" * 64, "b" * 64
    body = {"type": "command_request", "strategy": "SmaStrike-002", "command": "close"}
    with psycopg.connect(_as(item_store, "item_console"), autocommit=True) as conn:
        for request in (rid, other):
            conn.execute(
                "INSERT INTO command_requests (id, strategy, body, credential_id, "
                "authenticator_data, client_data_json, signature) "
                "VALUES (%s, 'SmaStrike-002', %s, 'c', 'a', 'd', 's')",
                (request, psycopg.types.json.Jsonb(body)),
            )
        conn.execute(
            "INSERT INTO request_undos (request, undone_by) VALUES (%s, 'console:alice')", (other,)
        )
    tables = PgSignedRows(_as(item_store, "item_supervisor"), "command_requests")
    undos = PgUndos(_as(item_store, "item_supervisor"))
    rows = tables.after(0)
    assert [(r.id, r.body["command"], r.assertion["credentialId"]) for r in rows] == [
        (rid, "close", "c"),
        (other, "close", "c"),
    ]
    assert tables.after(rows[-1].pos) == []
    assert undos.undone([]) == set()
    assert undos.undone([rid, other]) == {other}
    # What became of a request, for the console: the supervisor appends its own, once each.
    outcomes = PgOutcomes(_as(item_store, "item_supervisor"))
    outcomes.record(rid, "SmaStrike-002", "refused", "x" * 600)
    outcomes.record(rid, "SmaStrike-002", "applied", None)
    with psycopg.connect(_as(item_store, "item_console")) as conn:
        assert conn.execute(
            "SELECT writer, outcome, length(reason) FROM request_outcomes WHERE request = %s",
            (rid,),
        ).fetchall() == [("supervisor", "refused", 500)]

    migrate(main_db)
    with psycopg.connect(main_db, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
            "VALUES ('SmaStrike-002', 'agent', 'agent', '{}', 'agent', 'agt_1')"
        )
    presses = PgPresses(_as(main_db, "arb_supervisor"))
    presses.press(rid, "SmaStrike-002", "close", None)
    # A press handed over again after a restart is the same press.
    presses.press(rid, "SmaStrike-002", "close", None)
    presses.press(other, "SmaStrike-002", "leverage", "1.5")
    with psycopg.connect(main_db) as conn:
        assert conn.execute(
            "SELECT request, command, data FROM strategy_commands ORDER BY pos"
        ).fetchall() == [(rid, "close", None), (other, "leverage", "1.5")]
    for sql in (
        "INSERT INTO strategy_commands (request, strategy, command) "
        f"VALUES ('{'c' * 64}', 'SmaStrike-002', 'close')",
        "INSERT INTO strategy_pause (strategy) VALUES ('SmaStrike-002')",
    ):
        with (
            pytest.raises(psycopg.errors.InsufficientPrivilege),
            psycopg.connect(_as(main_db, "arb_console")) as conn,
        ):
            conn.execute(sql)
    with (
        pytest.raises(psycopg.errors.CheckViolation),
        psycopg.connect(_as(main_db, "arb_supervisor")) as conn,
    ):
        conn.execute(
            "INSERT INTO strategy_commands (request, strategy, command) "
            f"VALUES ('{'d' * 64}', 'SmaStrike-002', 'Close')"
        )


def test_the_supervisor_reads_source_enables_and_alone_puts_a_data_source_live(
    item_store: str, main_db: str
) -> None:
    from arb.supervisor.held import PgSignedRows
    from arb.supervisor.sources import PgSourceTables
    from arb.supervisor.strategies import PgStrategyTables

    rid = "a" * 64
    body = {"type": "source_enable", "strategy": "Funding-001", "action": "enable"}
    insert = (
        "INSERT INTO source_enables (id, strategy, body, credential_id, authenticator_data, "
        "client_data_json, signature) VALUES (%s, 'Funding-001', %s, 'c', 'a', 'd', 's')"
    )
    with psycopg.connect(_as(item_store, "item_console"), autocommit=True) as conn:
        conn.execute(insert, (rid, psycopg.types.json.Jsonb(body)))
    rows = PgSignedRows(_as(item_store, "item_supervisor"), "source_enables").after(0)
    assert [(r.id, r.body["action"], r.assertion["credentialId"]) for r in rows] == [
        (rid, "enable", "c")
    ]
    # The supervisor only reads them, and the signing machine's and the engine's roles not even.
    for role in ("item_supervisor", "item_engine", "item_signer"):
        with (
            pytest.raises(psycopg.errors.InsufficientPrivilege),
            psycopg.connect(_as(item_store, role)) as conn,
        ):
            conn.execute(insert, ("b" * 64, psycopg.types.json.Jsonb(body)))
    for role in ("item_engine", "item_signer"):
        with (
            pytest.raises(psycopg.errors.InsufficientPrivilege),
            psycopg.connect(_as(item_store, role)) as conn,
        ):
            conn.execute("SELECT count(*) FROM source_enables")

    migrate(main_db)
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        # The row the console writes when a source is submitted, as for a strategy.
        conn.execute(
            "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
            "VALUES ('Funding-001', 'agent', 'agent', '{}', 'agent', 'agt_1')"
        )
    strategies = PgStrategyTables(_as(main_db, "arb_supervisor"))
    sources = PgSourceTables(_as(main_db, "arb_supervisor"), strategies.rows)
    sources.enable_source("Funding-001", "ab" * 32, rid, "live", "b2" * 32, "448811")
    [row] = sources.rows()
    assert row == dataclasses.replace(
        row,
        enabled=True,
        approved_hash="ab" * 32,
        approved_registration=rid,
        env="live",
        read_key="b2" * 32,
        subaccount_uid="448811",
        item_public_key=None,
    )
    # Enabled again without a key, it holds none; a disable keeps the version named.
    sources.enable_source("Funding-001", "ab" * 32, "c" * 64, "demo", None, None)
    sources.disable("Funding-001")
    [row] = sources.rows()
    assert (row.enabled, row.approved_hash, row.env, row.read_key, row.subaccount_uid) == (
        False,
        "ab" * 32,
        "demo",
        None,
        None,
    )
    with psycopg.connect(main_db) as conn:
        assert conn.execute("SELECT trade_key FROM strategies").fetchall() == [(None,)]


def test_a_review_request_the_console_stores_is_told_once_across_a_supervisor_restart(
    main_db: str,
) -> None:
    from arb.items.contracts import manifest_hash
    from arb.supervisor.agents import PgManifestStore
    from arb.supervisor.reviews import PgReviewTables, ReviewNotices

    migrate(main_db)
    body = {
        "version": 2,
        "type": "strategy_manifest",
        "id": "Agent-001",
        "title": "Sell a two-week call",
        "description": "",
    }
    h = manifest_hash(body)

    def console_requests_review() -> None:
        with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
            conn.execute(
                "INSERT INTO strategies (id, strategy_path, config_path, config, kind, agent) "
                "VALUES ('Agent-001', 'agent', 'agent', '{}', 'agent', 'agt_1') "
                "ON CONFLICT DO NOTHING"
            )
            conn.execute(
                "INSERT INTO manifests (hash, strategy, body, submitted_by) "
                "VALUES (%s, 'Agent-001', %s, 'agt_1') ON CONFLICT DO NOTHING",
                (h, psycopg.types.json.Jsonb(body)),
            )
            conn.execute(
                "INSERT INTO enable_requests (strategy, manifest, requested_by, requester_name) "
                "VALUES ('Agent-001', %s, 'agt_1', 'claude')",
                (h,),
            )

    def supervisor(sent: list[str], console: str | None) -> ReviewNotices:
        as_supervisor = _as(main_db, "arb_supervisor")
        return ReviewNotices(
            PgReviewTables(as_supervisor), PgManifestStore(as_supervisor), console, sent.append
        )

    console_requests_review()
    sent: list[str] = []
    supervisor(sent, "https://console.test").tick()
    assert sent == [
        f"Sell a two-week call v1 由 claude 提交，等你审核：https://console.test/manifest/{h}"
    ]
    again: list[str] = []
    supervisor(again, "https://console.test").tick()
    assert again == []
    console_requests_review()
    supervisor(again, None).tick()
    assert again == ["Sell a two-week call v1 由 claude 提交，等你审核。"]
    # The console reads its requests; only the supervisor moves how far the human was told.
    with (
        pytest.raises(psycopg.errors.InsufficientPrivilege),
        psycopg.connect(_as(main_db, "arb_console")) as conn,
    ):
        conn.execute("UPDATE review_notices SET pos = 0")
