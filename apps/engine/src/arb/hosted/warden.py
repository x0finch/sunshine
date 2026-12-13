"""A hosted strategy's trusted process: its gate, its `OrderRouter`, its item key.

The hosted code runs in a process of its own, under another uid, and reaches this one only
through `orders.sock`. Each order request it sends is checked against the contract, turned
into an `OrderIntent` and handed to this strategy's `OrderRouter`: the gate re-reads
positions, equity, quotes and contract terms from the venue with the strategy's read-only
key, and the item is signed here and sent to the signing machine, which checks it again
against the approved manifest and waits for the human.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.warden`.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from functools import partial
from pathlib import Path
from typing import Any, Protocol

from arb.config import CONFIG_DIR, env_flag, load_risk, trading_enabled
from arb.core.ports import Store, TradingState
from arb.core.types import OrderIntent, Position
from arb.hosted.beside import Beside
from arb.hosted.desk import OrderDesk, Outcome
from arb.hosted.facilities import Facilities
from arb.hosted.guard import Guard
from arb.hosted.restview import RestRiskView
from arb.items.broker import SignerBroker
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.runtime.okx_rest import OkxRest
from arb.runtime.signer_route import signer_from_env
from arb.store.memory import MemoryStore
from arb.store.mirrored import MirroredStore
from arb.store.postgres import PostgresStore
from arb.store.warden_tables import MemoryWardenTables, PgWardenTables, WardenTables
from sunshine.wire import Lines, WireError

log = logging.getLogger("arb.hosted.warden")
REFRESH_SECS = 2.0
# Every agent strategy trades under the release's risk file: its values are the caps of what
# a human sets on the strategy's parameter page.
RISK_FILE = "risk.yaml"


class VenueIds:
    """The signer's broker under the engine's instrument ids, which carry the venue."""

    def __init__(self, broker: SignerBroker, venue: str) -> None:
        self._broker = broker
        self._suffix = f".{venue}"

    def submit_limit(self, intent: OrderIntent) -> str:
        bare = intent.contract.instrument_id.removesuffix(self._suffix)
        return self._broker.submit_limit(
            replace(intent, contract=replace(intent.contract, instrument_id=bare))
        )

    def reprice(self, order_id: str, intent: OrderIntent) -> str:
        bare = intent.contract.instrument_id.removesuffix(self._suffix)
        return self._broker.reprice(
            order_id, replace(intent, contract=replace(intent.contract, instrument_id=bare))
        )

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        self._broker.cancel(order_id, request_id)

    def cancel_all(self) -> None:
        self._broker.cancel_all()

    def set_trading_state(self, state: TradingState) -> None:
        self._broker.set_trading_state(state)


Account = Callable[[], dict[str, Any]]


class Desk(Protocol):
    """What the socket needs of a desk; the self-test serves one that places nothing."""

    def handle(self, request: Any) -> Outcome: ...

    def status(self, request_id: object) -> dict[str, Any]: ...

    def recent(self) -> dict[str, Any]: ...

    def book(self) -> dict[str, Any]: ...


def serve(
    desk: Desk,
    path: str,
    account: Account,
    lock: threading.Lock | None = None,
    facilities: Facilities | None = None,
    halted: Callable[[], bool] = lambda: False,
) -> socket.socket:
    """Order requests over `path`, one at a time: one live order path per strategy.

    The peer may also ask what became of a request (`status`), for the strategy's latest
    orders (`recent`), for its orders still working (`book`) and what this process reads of
    the account (`account`) and whether the strategy is HALTED (`lifecycle`, which the code's
    runner stops and resumes it by); none of these changes anything. With `facilities`, the
    socket also answers `state` and `notify` (`arb.hosted.facilities`, asked by `sunshine`).
    """
    if os.path.exists(path):
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o660)
    server.listen(4)
    lock = lock or threading.Lock()

    def session(conn: socket.socket) -> None:
        lines = Lines(conn)
        with conn:
            while True:
                try:
                    message = lines.read()
                except (WireError, OSError) as e:
                    log.warning(f"orders socket: {e}")
                    return
                if message is None:
                    return
                op = message.get("op") if isinstance(message, dict) else None
                if op == "status":
                    with lock:
                        lines.write(_answer(partial(desk.status, message.get("request_id"))))
                    continue
                if op == "recent":
                    with lock:
                        lines.write(_answer(desk.recent))
                    continue
                if op == "account":
                    with lock:
                        lines.write(_answer(account))
                    continue
                if op in ("state", "notify") and facilities is not None:
                    # Beside the order path: no lock, an order never waits for these.
                    answer = facilities.state if op == "state" else facilities.notify
                    lines.write(_answer(partial(answer, message)))
                    continue
                if op == "lifecycle":
                    lines.write(_answer(lambda: {"halted": halted()}))
                    continue
                if op == "book":
                    with lock:
                        lines.write(_answer(desk.book))
                    continue
                if op != "order":
                    lines.write({"status": "refused", "detail": "expected an order"})
                    continue
                with lock:
                    outcome = desk.handle(message.get("request"))
                log.info(f"order request {outcome.request_id}: {outcome.status} {outcome.detail}")
                lines.write(outcome.to_json())

    def accept() -> None:
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=session, args=(conn,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    return server


def _answer(read: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    try:
        return read()
    except Exception as e:
        log.warning(f"orders socket: {e!r}")
        return {"error": type(e).__name__}


def account_reader(view: RestRiskView, desk: OrderDesk, currency: str) -> Account:
    """Equity and positions as the gate reads them.

    The code holds the same read-only key, so this tells it nothing it could not read.
    """

    def read() -> dict[str, Any]:
        out: dict[str, Any] = {"currency": currency, "equity": None, "positions": []}
        try:
            equity = view.equity()
            out["positions"] = [
                _held(p, view.avg_open_price(p.contract.instrument_id)) for p in view.positions()
            ]
            out["equity"] = None if equity is None else str(equity)
        except Exception as e:
            # The venue did not answer: the code learns that, and the gate refuses orders.
            out["detail"] = f"the account could not be read ({type(e).__name__})"
        return out

    return read


def _held(position: Position, avg_price: Decimal | None) -> dict[str, str]:
    held = {"instrument": position.contract.instrument_id, "contracts": str(position.contracts)}
    if avg_price is not None:
        held["avg_price"] = str(avg_price)
    return held


def _store(strategy: str) -> tuple[Store, MirroredStore | None]:
    """Risk state in memory, written through to the main database off the order path."""
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        log.warning(f"{strategy}: no DATABASE_URL: risk state is kept in memory only")
        return MemoryStore(), None
    mirrored = MirroredStore(
        PostgresStore(dsn, strategy), on_error=lambda m: log.warning(f"{strategy}: {m}")
    )
    mirrored.start(datetime.now(UTC).date())
    return mirrored, mirrored


@dataclass(frozen=True)
class Trusted:
    """An agent strategy's trusted side: its desk, and the broker whose receipts it reads."""

    desk: OrderDesk
    broker: SignerBroker
    dry_run: bool
    account: Account
    # The risk layer: monitor, trading state and forced close, from this process's reads.
    guard: Guard
    # The copy of the main database's risk state the gate reads; None without a database.
    mirrored: MirroredStore | None = None
    # What it does for the operator beside the order path; its socket's state and notify.
    beside: Beside | None = None
    facilities: Facilities | None = None
    # The gate and where the limits set on the parameter page are read; None in tests that
    # build a process without them.
    gate: RiskGate | None = None
    tables: WardenTables | None = None


def trusted(strategy: str, manifest: Mapping[str, Any]) -> Trusted:
    """Gate, router and item key of one agent strategy, from the environment."""
    # Set by the supervisor to the environment the human enabled the strategy for.
    environment = os.environ.get("OKX_ENV", "")
    if environment not in ("demo", "live"):
        raise SystemExit(f"{strategy}: OKX_ENV must be demo or live, got {environment!r}")
    risk = load_risk(CONFIG_DIR / RISK_FILE)
    family = risk.limits.allowed_families[0]
    store, mirrored = _store(strategy)
    broker = signer_from_env(strategy, environment, os.environ.get("DATABASE_URL"))
    if broker is None:
        raise SystemExit(f"{strategy}: ITEM_STORE_URL is required")
    venue = risk.limits.venue
    okx = OkxRest(demo=environment != "live", check_time_ms=0)
    view = RestRiskView(
        okx, family, venue, broker.working_sell_contracts, lambda: datetime.now(UTC)
    )
    dry_run = env_flag("DRY_RUN", True)
    metrics = Metrics()
    port = os.environ.get("METRICS_PORT")
    if port:
        metrics.serve(int(port))
    outbox = Outbox(os.environ.get("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID"))
    outbox.start()
    # Alerts, fills, risk refusals and state changes, named by strategy in a shared chat.
    events = EventFanout(metrics, outbox, None, dry_run, label=strategy)
    gate = RiskGate(risk.limits, view, store, trading_enabled)
    router = OrderRouter(gate, VenueIds(broker, venue), store, events, dry_run)
    guard = Guard(
        risk.limits,
        view,
        router,
        broker,
        store,
        events,
        timedelta(seconds=risk.sample_interval_secs),
    )
    # A restart never resumes trading: the persisted state applies before any order.
    guard.start()
    desk = OrderDesk(
        manifest,
        router,
        view.venue_contract,
        venue,
        lambda: datetime.now(UTC),
        broker,
        guard.blocked,
    )
    account = account_reader(view, desk, family.split("-")[0])
    dsn = os.environ.get("DATABASE_URL")
    tables: WardenTables = PgWardenTables(dsn, strategy) if dsn else MemoryWardenTables()
    beside = Beside(
        tables,
        guard,
        view,
        store,
        metrics,
        outbox,
        os.environ.get("HEARTBEAT_ALIVE_URL") or None,
        timedelta(seconds=risk.sample_interval_secs),
    )
    facilities = Facilities(strategy, tables, outbox.message)
    return Trusted(
        desk, broker, dry_run, account, guard, mirrored, beside, facilities, gate, tables
    )


def follow(t: Trusted) -> None:
    """What the process reads beside the order path, every round; never raises.

    The signer's receipts, which every order's state comes from, and a halt written to the
    main database by the supervisor or a human. Neither failing stops an order. Then what
    it does for the operator (account, metrics, heartbeat, pause, close requests) and the
    risk layer's round: its samples and a forced close.
    """
    try:
        t.broker.refresh()
    except Exception:
        log.exception("receipts could not be read")
    if t.mirrored is not None:
        try:
            t.mirrored.pull_trading_state()
        except Exception:
            log.exception("the trading state could not be read from the main database")
    if t.gate is not None and t.tables is not None:
        try:
            t.gate.set_limits(t.tables.limits())
        except Exception:
            # The gate keeps the limits it last read, never above the caps.
            log.exception("the limits set on the parameter page could not be read")
    now = datetime.now(UTC)
    if t.beside is not None:
        t.beside.round(now)
    t.guard.round(now)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    strategy = os.environ["ARB_STRATEGY_ID"]
    own = Path(os.environ["HOSTED_DIR"])
    manifest: Mapping[str, Any] = json.loads(os.environ["HOSTED_MANIFEST"])
    t = trusted(strategy, manifest)
    lock = threading.Lock()
    follow(t)
    # The code starts once this socket is there (`supervisor/hosted.py`).
    serve(
        t.desk,
        str(own / "sock" / "orders.sock"),
        t.account,
        lock=lock,
        facilities=t.facilities,
        halted=t.guard.halted,
    )
    log.info(f"{strategy}: warden ready; dry run {t.dry_run}")
    while True:
        follow(t)
        time.sleep(REFRESH_SECS)


if __name__ == "__main__":
    main()
