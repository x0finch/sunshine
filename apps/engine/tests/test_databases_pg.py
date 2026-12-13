"""The two databases as PostgreSQL enforces them, behind the engine's own code.

Needs a scratch PostgreSQL server; without one these are not run:

    ITEM_STORE_TEST_URL=postgresql://postgres@127.0.0.1:5432/postgres uv run pytest -q \\
        tests/test_databases_pg.py

The item store is built from the signer's migrations (`apps/signer/drizzle`), the main
database from the engine's, and each is reached as the role the engine's process uses.
"""

from __future__ import annotations

import hashlib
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

from arb.config import CONFIG_DIR
from arb.control.operator_bot import OperatorBot, PgOperatorTables
from arb.control.types import Reply
from arb.core.ports import DecisionRecord, EquitySnapshot, FillRecord, TradingState
from arb.core.types import Intent
from arb.hosted.desk import Outcome
from arb.hosted.requests import PgRequests, take_up
from arb.items.client import DuplicateRequest, ItemClient, PgItemTables
from arb.items.codec import ChainHead
from arb.items.contracts import validator
from arb.store.postgres import PostgresStore, migrate, pending_migrations
from arb.store.warden_tables import CloseAsked, PgWardenTables
from arb.supervisor.agents import publish_builtin_files, publish_risk_files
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
    # The supervisor writes the release's risk files; the console reads them.
    assert publish_risk_files(_as(main_db, "arb_supervisor")) == sorted(
        p.name for p in CONFIG_DIR.glob("risk*.yaml")
    )
    # And the release's own modules and settings files, which a strategy's code refers to:
    # the console shows the ones a version names.
    assert publish_builtin_files(_as(main_db, "arb_supervisor")) > 0
    with psycopg.connect(_as(main_db, "arb_console")) as conn:
        names = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM builtin_files WHERE name IN "
                "('arb/runtime/hosted_seller.py', 'config/strategy.sma_strike.yaml')"
            )
        }
    assert names == {"arb/runtime/hosted_seller.py", "config/strategy.sma_strike.yaml"}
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
        risk = conn.execute("SELECT name, hash FROM risk_files WHERE name = 'risk.yaml'").fetchone()
        fingerprint = conn.execute(
            "SELECT public_info FROM strategy_secrets WHERE strategy = 'Agent-001'"
        ).fetchone()
        conn.execute("SELECT count(*) FROM strategy_accounts")
        # It shows a halted strategy's state and reason for a passkey resume (#48 A4).
        conn.execute("SELECT state, reason FROM trading_state")
        # It shows how equity and the trading state changed (#72 phase 2).
        conn.execute("SELECT count(*) FROM equity_snapshots")
        conn.execute("SELECT count(*) FROM trading_state_history")
        # It shows the limits in force on the parameter page (#77).
        conn.execute("SELECT count(*) FROM strategy_limits")
        refused = []
        for statement in (
            "SELECT sealed FROM strategy_secrets",
            "UPDATE strategies SET enabled = true",
            "UPDATE strategies SET approved_hash = 'x'",
            "DELETE FROM manifests",
            "UPDATE manifests SET body = '{}'",
            "INSERT INTO risk_files (name, text, hash) VALUES ('risk.x.yaml', '', 'ab')",
            "SELECT count(*) FROM fills",
            "UPDATE strategies SET approved_registration = NULL",
            "UPDATE trading_state SET state = 'ACTIVE'",
            "SELECT count(*) FROM strategy_state",
            'INSERT INTO strategy_limits (strategy, "limit", value) '
            "VALUES ('Agent-001', 'max_leverage', '9')",
            "UPDATE strategies SET read_key = NULL",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
            refused.append(statement)
    data = (CONFIG_DIR / "risk.yaml").read_bytes()
    assert risk == ("risk.yaml", hashlib.sha256(data).hexdigest())
    assert fingerprint == ("fp",)
    assert len(refused) == 12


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
    assert mine.take_close_requests() == [CloseAsked("operator:alice")]
    assert mine.take_close_requests() == []
    # A strategy only marks a request taken; it cannot rewrite who asked.
    with (
        psycopg.connect(_as(main_db, "arb_strategy"), autocommit=True) as conn,
        pytest.raises(psycopg.errors.InsufficientPrivilege),
    ):
        conn.execute("UPDATE strategy_close_requests SET requested_by = 'someone'")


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
    assert (warden.paused(), warden.take_close_requests()) == (True, [CloseAsked("telegram")])
    press(press(page, "全部停机"), "确认")
    state, reason = PostgresStore(main_db, "Agent-001").get_trading_state()
    assert (state, reason) == (TradingState.HALTED, "all strategies: operator: halt from Telegram")


def test_a_strategy_process_role_keeps_its_risk_state_and_reaches_nothing_else(
    main_db: str,
) -> None:
    migrate(main_db)
    url = _as(main_db, "arb_strategy")
    assert pending_migrations(url) == []
    store = PostgresStore(url, "Agent-001")
    store.save_decision(DecisionRecord(NOW.date(), False, "OPEN", "spot above its average"))
    store.save_decision(DecisionRecord(NOW.date(), True, "OPEN", "spot above its average"))
    store.record_fill(
        FillRecord(
            "o-1", "BTC-USD-261218-92000-P", "SELL", Decimal(1), Decimal("0.0155"), None, NOW
        )
    )
    store.record_equity(EquitySnapshot(NOW, Decimal("0.5"), None, None))
    store.record_risk_event(NOW, "max_size", "2 > 1", "rejected")
    store.record_order(NOW.date(), "c1", Intent.SELL_OPEN)
    store.set_trading_state(TradingState.REDUCING, "drawdown")
    store.set_trading_state(TradingState.HALTED, "drawdown")
    store.set_param_override("Agent-001", "leverage", "0.5")
    store.set_open_params("Agent-001", {"leverage": "0.5"})
    store.set_paused("Agent-001", True)
    store.record_control(NOW, "alice", "pause", "ok")
    warden = PgWardenTables(url, "Agent-001")
    warden.remember("decision", "{}")
    warden.publish_account(NOW, Decimal("0.5"), None, [])
    warden.publish_account(NOW, Decimal("0.4"), None, [])
    assert warden.take_close_requests() == []
    heads = PgItemTables("unused", url)
    heads.remember_head(ChainHead(3, "r-3"))
    heads.remember_head(ChainHead(4, "r-4"))
    assert (
        store.get_decision(NOW.date()),
        store.count_opens(NOW.date()),
        store.get_trading_state()[0],
        heads.known_head(),
    ) == (
        DecisionRecord(NOW.date(), True, "OPEN", "spot above its average"),
        1,
        TradingState.HALTED,
        ChainHead(4, "r-4"),
    )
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


def test_a_resume_never_overwrites_a_state_that_tightened_after_its_check(main_db: str) -> None:
    # Review of batch 2 (#48 A4): the check and the write are one statement.
    from arb.supervisor.resume import PgTradingStates
    from tests.test_resume import HALT, Rows, resumes, strategies
    from tests.test_strategies import Used
    from tests.test_supervisor import NOW as SUPERVISOR_NOW
    from tests.test_supervisor import SoftPasskey

    migrate(main_db)
    with psycopg.connect(main_db, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO trading_state (strategy, state, reason) "
            "VALUES ('SmaStrike-002', 'REDUCING', %s)",
            (HALT,),
        )
    supervisor = _as(main_db, "arb_supervisor")

    class TightenedAfterTheCheck(PgTradingStates):
        checks = 0

        def get(self, strategy: str) -> tuple[str, str] | None:
            seen = super().get(strategy)
            self.checks += 1
            if self.checks == 2:
                # The strategy's warden halts it between the last check and the write.
                with psycopg.connect(main_db, autocommit=True) as conn:
                    conn.execute(
                        "UPDATE trading_state SET state = 'HALTED', "
                        "reason = 'daily loss 0.1000 > 0.08' WHERE strategy = 'SmaStrike-002'"
                    )
            return seen

    rows, passkey, alerts = Rows(), SoftPasskey(), []
    body = {
        "version": 1,
        "type": "resume",
        "target": "engine",
        "strategy": "SmaStrike-002",
        "from": "REDUCING",
        "seen": HALT,
        "nonce": "00" * 16,
        "expires_at": (SUPERVISOR_NOW + timedelta(minutes=10)).isoformat().replace("+00:00", "Z"),
    }
    from arb.items.codec import body_hash
    from arb.supervisor.held import SignedRow

    rid = body_hash(body)
    rows.rows.append(SignedRow(1, rid, body, passkey.approve(rid)))
    # With no hold, the check before the hold and the one after it run in the same tick.
    raced = resumes(
        rows,
        TightenedAfterTheCheck(supervisor),
        Used(),
        passkey.config,
        lambda: SUPERVISOR_NOW,
        alerts.append,
        hold=timedelta(0),
    )
    assert raced.tick() == []
    with psycopg.connect(main_db) as conn:
        state = conn.execute(
            "SELECT state, reason FROM trading_state WHERE strategy = 'SmaStrike-002'"
        ).fetchone()
    assert state == ("HALTED", "daily loss 0.1000 > 0.08")
    assert len(alerts) == 2 and "the state changed after it was checked" in alerts[-1]
    # Without the race, the same kind of request applies.
    rows.rows.clear()
    again = {**body, "from": "HALTED", "seen": "daily loss 0.1000 > 0.08", "nonce": "01" * 16}
    rid = body_hash(again)
    rows.rows.append(SignedRow(2, rid, again, passkey.approve(rid)))
    plain = resumes(
        rows,
        PgTradingStates(supervisor),
        Used(),
        passkey.config,
        lambda: SUPERVISOR_NOW,
        alerts.append,
        hold=timedelta(0),
    )
    assert strategies(plain.tick()) == ["SmaStrike-002"]


def test_every_change_of_a_trading_state_is_kept_whoever_writes_it(main_db: str) -> None:
    # Review of #72 phase 2: a monitor's tightening and a passkey resume alike, and no one edits it.
    migrate(main_db)
    store = PostgresStore(_as(main_db, "arb_strategy"), "Agent-001")
    store.set_trading_state(TradingState.REDUCING, "drawdown")
    store.set_trading_state(TradingState.REDUCING, "drawdown")  # the same again is no change
    store.set_trading_state(TradingState.HALTED, "daily loss")
    with psycopg.connect(_as(main_db, "arb_supervisor"), autocommit=True) as conn:
        conn.execute(
            "UPDATE trading_state SET state = 'ACTIVE', reason = 'resumed', updated_at = now() "
            "WHERE strategy = 'Agent-001'"
        )
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        rows = conn.execute(
            "SELECT strategy, state, reason FROM trading_state_history ORDER BY pos"
        ).fetchall()
    # The history starts with each state as the migration found it.
    assert sorted(rows[:2]) == [("*", "ACTIVE", ""), ("SmaStrike-001", "ACTIVE", "")]
    assert rows[2:] == [
        ("Agent-001", "REDUCING", "drawdown"),
        ("Agent-001", "HALTED", "daily loss"),
        ("Agent-001", "ACTIVE", "resumed"),
    ]
    for role in ("arb_console", "arb_strategy", "arb_supervisor"):
        for statement in (
            "DELETE FROM trading_state_history",
            "INSERT INTO trading_state_history (strategy, state, reason, changed_at) "
            "VALUES ('Agent-001', 'ACTIVE', '', now())",
        ):
            with (
                psycopg.connect(_as(main_db, role)) as conn,
                pytest.raises(psycopg.errors.InsufficientPrivilege),
            ):
                conn.execute(statement)
    with psycopg.connect(main_db) as conn, pytest.raises(psycopg.errors.RaiseException):
        conn.execute("DELETE FROM trading_state_history")

    # A history that cannot take a row never stops the state from tightening.
    with psycopg.connect(main_db, autocommit=True) as conn:
        conn.execute(
            "ALTER TABLE trading_state_history ADD CONSTRAINT refuse_all CHECK (false) NOT VALID"
        )
    store.set_trading_state(TradingState.HALTED, "margin")
    with psycopg.connect(main_db, autocommit=True) as conn:
        state = conn.execute(
            "SELECT state, reason FROM trading_state WHERE strategy = 'Agent-001'"
        ).fetchone()
        recorded = conn.execute(
            "SELECT count(*) FROM trading_state_history WHERE reason = 'margin'"
        ).fetchone()
        conn.execute("ALTER TABLE trading_state_history DROP CONSTRAINT refuse_all")
    assert (state, recorded) == (("HALTED", "margin"), (0,))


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
    assert reason == ("the key can trade",)
    assert len(refused) == 7


def test_an_enable_keeps_the_environment_keys_and_limits_and_only_the_supervisor_sets_them(
    main_db: str,
) -> None:
    from arb.store.warden_tables import PgWardenTables
    from arb.supervisor.limits import PgLimitTables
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
    limits = PgLimitTables(_as(main_db, "arb_supervisor"))
    limits.set("Live-001", "max_leverage", Decimal("1.5"), "cd" * 32)
    supervisor.enable("Live-001", "ab" * 32, "cd" * 32, enable)
    # A new enable starts from the caps.
    assert limits.in_force("Live-001") == {}
    limits.set("Live-001", "max_leverage", Decimal("1.5"), "ef" * 32)
    limits.set("Live-001", "max_leverage", Decimal("1.2"), "12" * 32)
    # A disable keeps what its enable chose.
    supervisor.disable("Live-001")
    [live] = [s for s in supervisor.rows() if s.id == "Live-001"]
    assert (live.enabled, live.env, live.read_key, live.subaccount_uid) == (
        False,
        "live",
        keys["read"],
        "448811",
    )
    # The strategy's own process reads its limits; the console reads what it shows.
    assert PgWardenTables(main_db, "Live-001").limits() == {"max_leverage": Decimal("1.2")}
    assert PgWardenTables(main_db, "Demo-001").limits() == {}
    with psycopg.connect(_as(main_db, "arb_console"), autocommit=True) as conn:
        shown = conn.execute(
            "SELECT id, env, read_key, subaccount_uid FROM strategies ORDER BY 1"
        ).fetchall()
        for statement in (
            "UPDATE strategies SET env = 'live'",
            "UPDATE strategies SET trade_key = NULL",
            "DELETE FROM strategy_limits",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(statement)
    assert shown == [("Demo-001", "demo", None, None), ("Live-001", "live", keys["read"], "448811")]
    with psycopg.connect(_as(main_db, "arb_supervisor"), autocommit=True) as conn:
        for statement in (
            "UPDATE strategies SET env = 'release' WHERE id = 'Demo-001'",
            "UPDATE strategies SET read_key = 'not a key id' WHERE id = 'Demo-001'",
            'INSERT INTO strategy_limits (strategy, "limit", value, request) '
            f"VALUES ('Demo-001', 'max_data_age_secs', '1', '{'ab' * 32}')",
            'INSERT INTO strategy_limits (strategy, "limit", value, request) '
            f"VALUES ('Demo-001', 'max_leverage', '-1', '{'ab' * 32}')",
        ):
            with pytest.raises(psycopg.errors.CheckViolation):
                conn.execute(statement)


def test_the_supervisor_reads_close_requests_and_undos_and_alone_pauses_and_closes(
    item_store: str, main_db: str
) -> None:
    # 立刻平仓: the console appends the signed request and its undo; only the supervisor
    # writes the pause and the warden's close request.
    from arb.supervisor.held import PgOutcomes, PgSignedRows, PgUndos
    from arb.supervisor.pauses import PgPausing

    rid, other = "a" * 64, "b" * 64
    body = {"type": "pause_request", "strategy": "SmaStrike-002", "action": "close"}
    with psycopg.connect(_as(item_store, "item_console"), autocommit=True) as conn:
        for request in (rid, other):
            conn.execute(
                "INSERT INTO pause_requests (id, strategy, body, credential_id, "
                "authenticator_data, client_data_json, signature) "
                "VALUES (%s, 'SmaStrike-002', %s, 'c', 'a', 'd', 's')",
                (request, psycopg.types.json.Jsonb(body)),
            )
        conn.execute(
            "INSERT INTO request_undos (request, undone_by) VALUES (%s, 'console:alice')", (other,)
        )
    tables = PgSignedRows(_as(item_store, "item_supervisor"), "pause_requests")
    undos = PgUndos(_as(item_store, "item_supervisor"))
    rows = tables.after(0)
    assert [(r.id, r.body["action"], r.assertion["credentialId"]) for r in rows] == [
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
    pausing = PgPausing(_as(main_db, "arb_supervisor"))
    pausing.close("SmaStrike-002", f"passkey (request {rid[:12]})")
    with psycopg.connect(main_db) as conn:
        assert conn.execute("SELECT strategy FROM strategy_pause").fetchall() == [
            ("SmaStrike-002",)
        ]
        assert conn.execute(
            "SELECT strategy, requested_by FROM strategy_close_requests"
        ).fetchall() == [("SmaStrike-002", f"passkey (request {rid[:12]})")]
    # Paused already: a second close keeps the one pause and asks the warden again.
    pausing.close("SmaStrike-002", "passkey")
    with psycopg.connect(main_db) as conn:
        assert conn.execute("SELECT count(*) FROM strategy_pause").fetchone() == (1,)
        assert conn.execute("SELECT count(*) FROM strategy_close_requests").fetchone() == (2,)
    for sql in (
        "INSERT INTO strategy_pause (strategy) VALUES ('x')",
        "INSERT INTO strategy_close_requests (strategy, requested_by) VALUES ('x', 'y')",
    ):
        with (
            pytest.raises(psycopg.errors.InsufficientPrivilege),
            psycopg.connect(_as(main_db, "arb_console")) as conn,
        ):
            conn.execute(sql)


def test_the_supervisor_alone_pauses_and_resumes_new_positions_for_a_signed_request(
    item_store: str, main_db: str
) -> None:
    from arb.supervisor.held import PgSignedRows
    from arb.supervisor.pauses import PgPausing

    body = {"type": "pause_request", "strategy": "SmaStrike-002", "action": "pause"}
    with psycopg.connect(_as(item_store, "item_console"), autocommit=True) as conn:
        conn.execute(
            "INSERT INTO pause_requests (id, strategy, body, credential_id, "
            "authenticator_data, client_data_json, signature) "
            "VALUES (%s, 'SmaStrike-002', %s, 'c', 'a', 'd', 's')",
            ("a" * 64, psycopg.types.json.Jsonb(body)),
        )
    rows = PgSignedRows(_as(item_store, "item_supervisor"), "pause_requests").after(0)
    assert [(r.id, r.body["action"]) for r in rows] == [("a" * 64, "pause")]

    migrate(main_db)
    pausing = PgPausing(_as(main_db, "arb_supervisor"))
    assert not pausing.paused("SmaStrike-002")
    assert pausing.set_paused("SmaStrike-002", True)
    assert not pausing.set_paused("SmaStrike-002", True)
    assert pausing.paused("SmaStrike-002")
    assert pausing.set_paused("SmaStrike-002", False)
    assert not pausing.set_paused("SmaStrike-002", False)
    with (
        pytest.raises(psycopg.errors.InsufficientPrivilege),
        psycopg.connect(_as(main_db, "arb_console")) as conn,
    ):
        conn.execute("DELETE FROM strategy_pause")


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
                "INSERT INTO enable_requests (strategy, manifest, requested_by) "
                "VALUES ('Agent-001', %s, 'agt_1')",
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
        f"Agent-001（Sell a two-week call）由代理 agt_1 提交，等你审核：https://console.test/manifest/{h}"
    ]
    again: list[str] = []
    supervisor(again, "https://console.test").tick()
    assert again == []
    console_requests_review()
    supervisor(again, None).tick()
    assert again == ["Agent-001（Sell a two-week call）由代理 agt_1 提交，等你审核。"]
    # The console reads its requests; only the supervisor moves how far the human was told.
    with (
        pytest.raises(psycopg.errors.InsufficientPrivilege),
        psycopg.connect(_as(main_db, "arb_console")) as conn,
    ):
        conn.execute("UPDATE review_notices SET pos = 0")
