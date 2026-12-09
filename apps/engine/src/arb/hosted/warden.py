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
from datetime import UTC, datetime
from decimal import Decimal
from functools import partial
from pathlib import Path
from typing import Any, Protocol

from arb.config import CONFIG_DIR, env_flag, load_risk, trading_enabled
from arb.core.ports import DecisionRecord, FillRecord, Store, TradingState
from arb.core.types import OrderIntent, Position
from arb.hosted.desk import OrderDesk, Outcome
from arb.hosted.journal import PgJournal
from arb.hosted.restview import RestRiskView
from arb.hosted.wire import Lines, WireError
from arb.items.broker import SignerBroker
from arb.risk.gate import RiskGate
from arb.risk.router import OrderRouter
from arb.runtime.okx_rest import OkxRest
from arb.runtime.signer_route import signer_from_env
from arb.store.memory import MemoryStore
from arb.store.postgres import PostgresStore
from arb.supervisor.agents import risk_file_problem

log = logging.getLogger("arb.hosted.warden")
REFRESH_SECS = 2.0


class LogEvents:
    """The warden reports through its log; the supervisor keeps it."""

    def __init__(self, strategy: str) -> None:
        self._strategy = strategy

    def decision(
        self, record: DecisionRecord, position: Position | None, equity: Decimal | None
    ) -> None:
        log.info(f"{self._strategy} decision {record.action}: {record.reason}")

    def fill(self, fill: FillRecord) -> None:
        log.info(f"{self._strategy} fill {fill.order_id[:12]} {fill.contracts} @ {fill.price}")

    def alert(self, message: str) -> None:
        log.warning(f"{self._strategy} alert: {message}")

    def risk_reject(self, rule: str, intent: OrderIntent, detail: str) -> None:
        log.warning(f"{self._strategy} risk gate refused {intent.cycle_id}: {rule}: {detail}")

    def state_change(self, old: TradingState, new: TradingState, reason: str) -> None:
        log.warning(f"{self._strategy} state {old} -> {new}: {reason}")

    def order_submitted(self, intent: OrderIntent, order_id: str, dry_run: bool) -> None:
        dry = " (dry run)" if dry_run else ""
        log.info(f"{self._strategy} {intent.cycle_id} -> item {order_id[:12]}{dry}")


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

    def cancel(self, order_id: str) -> None:
        self._broker.cancel(order_id)

    def cancel_all(self) -> None:
        self._broker.cancel_all()

    def set_trading_state(self, state: TradingState) -> None:
        self._broker.set_trading_state(state)


Account = Callable[[], dict[str, Any]]


class Desk(Protocol):
    """What the socket needs of a desk; the self-test serves one that places nothing."""

    def handle(self, request: Any) -> Outcome: ...

    def status(self, request_id: object) -> dict[str, Any]: ...


def serve(desk: Desk, path: str, account: Account) -> socket.socket:
    """Order requests over `path`, one at a time: one live order path per strategy.

    The code may also ask what became of a request (`status`) and what the warden reads of
    its account (`account`); neither changes anything.
    """
    if os.path.exists(path):
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o660)
    server.listen(4)
    lock = threading.Lock()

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
                if op == "account":
                    with lock:
                        lines.write(_answer(account))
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
    """Equity and positions as the gate reads them, and the opens a close can name.

    The code holds the same read-only key, so this tells it nothing it could not read.
    """

    def read() -> dict[str, Any]:
        out: dict[str, Any] = {"currency": currency, "equity": None, "positions": []}
        out["opens"] = desk.opens()
        try:
            equity = view.equity()
            out["positions"] = [
                {"instrument": p.contract.instrument_id, "contracts": str(p.contracts)}
                for p in view.positions()
            ]
            out["equity"] = None if equity is None else str(equity)
        except Exception as e:
            # The venue did not answer: the code learns that, and the gate refuses orders.
            out["detail"] = f"the account could not be read ({type(e).__name__})"
        return out

    return read


def _store(strategy: str) -> Store:
    dsn = os.environ.get("DATABASE_URL")
    return PostgresStore(dsn, strategy) if dsn else MemoryStore()


@dataclass(frozen=True)
class Trusted:
    """An agent strategy's trusted side: its desk, and the broker whose receipts it follows."""

    desk: OrderDesk
    broker: SignerBroker
    dry_run: bool
    account: Account


def trusted(strategy: str, manifest: Mapping[str, Any], source: str) -> Trusted:
    """Gate, router, item key and journal of one agent strategy, from the environment."""
    environment = os.environ.get("ARB_ENV", "demo").lower()
    problem = risk_file_problem(manifest["risk"])
    if problem is not None:
        raise SystemExit(f"{strategy}: {problem}")
    risk = load_risk(CONFIG_DIR / manifest["risk"]["name"])
    family = risk.limits.allowed_families[0]
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        raise SystemExit(f"{strategy}: DATABASE_URL is required for the order journal")
    store = _store(strategy)
    trade_slot = next(k["slot"] for k in manifest["keys"] if k["permission"] == "trade")
    broker = signer_from_env(strategy, environment, dsn, trade_slot)
    if broker is None:
        raise SystemExit(f"{strategy}: ITEM_STORE_URL is required")
    venue = risk.limits.venue
    okx = OkxRest(demo=environment != "live", check_time_ms=0)
    view = RestRiskView(
        okx, family, venue, broker.working_sell_contracts, lambda: datetime.now(UTC)
    )
    dry_run = env_flag("DRY_RUN", True)
    gate = RiskGate(risk.limits, view, store, trading_enabled)
    router = OrderRouter(gate, VenueIds(broker, venue), store, LogEvents(strategy), dry_run)
    desk = OrderDesk(
        manifest,
        router,
        view.venue_contract,
        venue,
        lambda: datetime.now(UTC),
        PgJournal(dsn),
        source,
        broker,
    )
    return Trusted(desk, broker, dry_run, account_reader(view, desk, family.split("-")[0]))


def follow(t: Trusted) -> None:
    """Settle interrupted requests, then record what the receipts say; never raises."""
    try:
        t.desk.recover()
    except Exception:
        log.exception("interrupted requests could not be settled")
    try:
        t.desk.follow(t.broker.refresh())
    except Exception:
        log.exception("receipts could not be read or recorded")


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    strategy = os.environ["ARB_STRATEGY_ID"]
    own = Path(os.environ["HOSTED_DIR"])
    manifest: Mapping[str, Any] = json.loads(os.environ["HOSTED_MANIFEST"])
    t = trusted(strategy, manifest, "hosted")
    serve(t.desk, str(own / "sock" / "orders.sock"), t.account)
    log.info(f"{strategy}: warden ready; trade slot {t.desk.slot}; dry run {t.dry_run}")
    while True:
        follow(t)
        time.sleep(REFRESH_SECS)


if __name__ == "__main__":
    main()
