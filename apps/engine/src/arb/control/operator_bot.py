"""The operator's Telegram bot for every live strategy, run by the supervisor.

A bot token allows one poller, so the bot runs once, in the supervisor, rather than in each
strategy's process. It acts only through rows in the main database that each strategy's warden reads
beside its order path: a pause (`strategy_pause`), a request to close (`strategy_close_requests`)
and a halt of every strategy (`trading_state` "*"). Nothing here holds a key or places an
order: a warden closes through its own gate and `OrderRouter`, and only a human's resume on
the server moves a halt back. What it shows is what each warden last published of its own
account (`strategy_accounts`).
"""

from __future__ import annotations

import logging
import secrets
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal
from html import escape
from typing import Any, Protocol

import psycopg

from arb.control.service import STATE_NAMES, ControlService, HeldActions, StrategyControl
from arb.control.types import Action, Reply, Status
from arb.core.ports import TradingState, tighter

log = logging.getLogger(__name__)

ALL = "*"


@dataclass(frozen=True, slots=True)
class Account:
    ts: datetime
    equity: Decimal | None
    margin_ratio: Decimal | None
    positions: tuple[tuple[str, Decimal], ...]


class OperatorTables(Protocol):
    def accounts(self) -> dict[str, Account]: ...
    def states(self) -> dict[str, tuple[TradingState, str]]: ...
    def paused(self) -> set[str]: ...
    def set_paused(self, strategy: str, paused: bool) -> None: ...
    def request_close(self, strategy: str, by: str) -> None: ...
    def halt_all(self, reason: str) -> None: ...
    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None: ...


class PgOperatorTables:
    """As the supervisor's own role, which may touch only these rows (migration 0011)."""

    def __init__(self, dsn: str, connect_timeout_secs: int = 5) -> None:
        self._dsn = dsn
        self._timeout = connect_timeout_secs

    def _run(self, sql: str, args: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with psycopg.connect(self._dsn, connect_timeout=self._timeout) as conn:
            cursor = conn.execute(sql.encode(), args)
            return cursor.fetchall() if cursor.description else []

    def accounts(self) -> dict[str, Account]:
        rows = self._run(
            "SELECT strategy, ts, equity, margin_ratio, positions FROM strategy_accounts"
        )
        return {
            strategy: Account(
                ts,
                equity,
                margin,
                tuple((p["instrument"], Decimal(p["contracts"])) for p in positions),
            )
            for strategy, ts, equity, margin, positions in rows
        }

    def states(self) -> dict[str, tuple[TradingState, str]]:
        rows = self._run("SELECT strategy, state, reason FROM trading_state")
        return {strategy: (TradingState(state), reason) for strategy, state, reason in rows}

    def paused(self) -> set[str]:
        return {str(r[0]) for r in self._run("SELECT strategy FROM strategy_pause")}

    def set_paused(self, strategy: str, paused: bool) -> None:
        if paused:
            self._run(
                "INSERT INTO strategy_pause (strategy) VALUES (%s) ON CONFLICT DO NOTHING",
                (strategy,),
            )
        else:
            self._run("DELETE FROM strategy_pause WHERE strategy = %s", (strategy,))

    def request_close(self, strategy: str, by: str) -> None:
        self._run(
            "INSERT INTO strategy_close_requests (strategy, requested_by) VALUES (%s, %s)",
            (strategy, by),
        )

    def halt_all(self, reason: str) -> None:
        self._run(
            "INSERT INTO trading_state (strategy, state, reason) VALUES (%s, 'HALTED', %s) "
            "ON CONFLICT (strategy) DO UPDATE SET state = 'HALTED', reason = EXCLUDED.reason, "
            "updated_at = now()",
            (ALL, reason),
        )

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self._run(
            "INSERT INTO control_log (ts, user_id, command, outcome) VALUES (%s, %s, %s, %s)",
            (ts, user, command, outcome),
        )


class _ControlStore:
    """What `ControlService` keeps, over the supervisor's rows. No tunables yet."""

    def __init__(self, tables: OperatorTables) -> None:
        self._tables = tables

    def param_overrides(self) -> dict[str, dict[str, str]]:
        return {}

    def set_param_override(self, strategy: str, key: str, value: str | None) -> None:
        raise RuntimeError("no strategy has tunables here")

    def open_params(self) -> dict[str, dict[str, str]]:
        return {}

    def set_open_params(self, strategy: str, values: dict[str, str]) -> None:
        raise RuntimeError("no strategy has tunables here")

    def paused(self) -> set[str]:
        return self._tables.paused()

    def set_paused(self, strategy: str, paused: bool) -> None:
        self._tables.set_paused(strategy, paused)

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self._tables.record_control(ts, user, command, outcome)


def status(tables: OperatorTables, names: Sequence[str], dry_run: bool, now: datetime) -> Status:
    """Each strategy's own account as its warden last read it; one trading state for all."""
    accounts, states = tables.accounts(), tables.states()
    every = states.get(ALL, (TradingState.ACTIVE, ""))
    positions: dict[str, str] = {}
    lines: dict[str, str] = {}
    for name in names:
        own = tighter(states.get(name, (TradingState.ACTIVE, "")), every)
        state = STATE_NAMES.get(own[0].value, own[0].value)
        account = accounts.get(name)
        if account is None:
            lines[name] = f"交易状态：<b>{state}</b>　账户：还没读到"
            continue
        equity = "—" if account.equity is None else f"{account.equity:.5f}"
        margin = "—" if account.margin_ratio is None else f"{account.margin_ratio:.2f}"
        lines[name] = (
            f"交易状态：<b>{state}</b>　权益：<code>{equity}</code>　"
            f"保证金率：<code>{margin}</code>　（{account.ts:%H:%M:%S} UTC 读取）"
        )
        held = [f"{escape(i)} <code>{c.normalize():f}</code>" for i, c in account.positions]
        if held:
            positions[name] = "、".join(held)
    return Status(
        ts=now,
        equity=None,
        margin_ratio=None,
        positions=positions,
        notes={},
        trading_state=every[0].value,
        dry_run=dry_run,
        accounts=lines,
    )


class OperatorBot:
    """One `ControlService` over the strategies live now; rebuilt when that list changes."""

    def __init__(
        self,
        tables: OperatorTables,
        admins: frozenset[int],
        viewer_chats: frozenset[int],
        dry_run: bool,
        now: Callable[[], datetime],
        hold: timedelta = timedelta(0),
        notify: Callable[[str], None] | None = None,
    ) -> None:
        self._tables = tables
        self._hold = hold
        self._notify = notify
        # Held actions outlive a rebuild, so an undo pressed after one still finds its action.
        self._held = HeldActions()
        self._admins = admins
        self._viewers = viewer_chats
        self._dry_run = dry_run
        self._now = now
        # Kept across rebuilds, so a page's buttons stay valid when a strategy is added.
        self._boot = secrets.token_hex(2)
        self._names: tuple[str, ...] = ()
        self._service = self._build(())
        self._lock = threading.Lock()

    def live(self, names: Sequence[str]) -> None:
        """The strategies the supervisor runs now, in the order to show them."""
        names = tuple(names)
        with self._lock:
            if names != self._names:
                self._names = names
                self._service = self._build(names)

    def _build(self, names: tuple[str, ...]) -> ControlService:
        return ControlService(
            strategies=[StrategyControl(n, n, (), {}, {}, lambda _: None) for n in names],
            store=_ControlStore(self._tables),
            admins=self._admins,
            status=lambda: status(self._tables, names, self._dry_run, self._now()),
            enqueue=self._enqueue,
            now=self._now,
            boot=self._boot,
            viewer_chats=self._viewers,
            hold=self._hold,
            held=self._held,
            notify=self._notify,
        )

    def _enqueue(self, action: Action) -> None:
        if action.kind == "halt":
            self._tables.halt_all("operator: halt from Telegram")
        else:
            self._tables.request_close(action.strategy, "telegram")

    def handle_command(
        self, user_id: int, user: str, text: str, chat_id: int | None = None
    ) -> Reply | None:
        with self._lock:
            service = self._service
        return service.handle_command(user_id, user, text, chat_id)

    def handle_button(
        self, user_id: int, user: str, data: str, chat_id: int | None = None
    ) -> Reply:
        with self._lock:
            service = self._service
        return service.handle_button(user_id, user, data, chat_id)
