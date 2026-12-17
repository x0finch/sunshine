"""A hosted strategy's trusted process: its `OrderRouter` and its item key.

The hosted code runs in a process of its own, under another uid, and reaches this one only
through `orders.sock`. Each order request it sends is checked against the contract, turned
into an `OrderIntent` and handed to this strategy's `OrderRouter`; the item is signed here
and sent to the signing machine, which checks it again against the approved manifest and
waits for the human's passkey. The engine judges no risk limit of its own: what a
strategy may do is its own business, and the human approves every order.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.warden`.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any, Protocol

from arb.config import PLATFORM_FAMILIES, PLATFORM_VENUE, env_flag, trading_enabled
from arb.hosted.beside import Beside
from arb.hosted.commands import Commands
from arb.hosted.desk import OrderDesk, Outcome
from arb.hosted.facilities import Facilities
from arb.hosted.guard import Guard
from arb.hosted.restview import VenueView
from arb.hosted.router import OrderRouter
from arb.hosted.services import Account, Services, account_reader, listen, safely
from arb.items.broker import SignerBroker
from arb.items.route import signer_from_env
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.okx_rest import OkxRest
from arb.orders import OrderIntent
from arb.store.memory import MemoryStore
from arb.store.mirrored import MirroredStore
from arb.store.postgres import PostgresStore
from arb.store.records import Store
from arb.store.warden_tables import MemoryWardenTables, PgWardenTables, WardenTables

log = logging.getLogger("arb.hosted.warden")
REFRESH_SECS = 2.0


class VenueIds:
    """The signer's broker under the engine's instrument ids, which carry the venue."""

    def __init__(self, broker: SignerBroker, venue: str) -> None:
        self._broker = broker
        self._suffix = f".{venue}"

    def _bare(self, intent: OrderIntent) -> OrderIntent:
        bare = intent.instrument.instrument_id.removesuffix(self._suffix)
        return replace(intent, instrument=replace(intent.instrument, instrument_id=bare))

    def submit_limit(self, intent: OrderIntent) -> str:
        return self._broker.submit_limit(self._bare(intent))

    def reprice(self, order_id: str, intent: OrderIntent) -> str:
        return self._broker.reprice(order_id, self._bare(intent))

    def cancel(self, order_id: str, request_id: str | None = None) -> None:
        self._broker.cancel(order_id, request_id)

    def cancel_all(self) -> None:
        self._broker.cancel_all()


class Desk(Protocol):
    """What the socket needs of a desk; the self-test serves one that places nothing."""

    def handle(self, request: Any) -> Outcome: ...

    def status(self, request_id: object) -> dict[str, Any]: ...

    def recent(self) -> dict[str, Any]: ...

    def book(self) -> dict[str, Any]: ...


# The socket's ops only a strategy's commands answer: they act on its orders.
ORDER_COMMAND_OPS = {"opens": "opens", "close_all": "close_all"}


def serve(
    desk: Desk,
    path: str,
    account: Account,
    lock: threading.Lock | None = None,
    facilities: Facilities | None = None,
    commands: Commands | None = None,
) -> socket.socket:
    """Order requests over `path`, one at a time: one live order path per strategy.

    The peer may also ask what became of a request (`status`), for the strategy's latest
    orders (`recent`), for its orders still working (`book`) and what this process reads of
    the account (`account`); none of these changes anything. Beside them the socket answers
    what every hosted code is offered (`arb.hosted.services`): with `facilities`, `state` and
    `notify`; with `commands`, the code's commands and report, and the strategy's own two
    (`opens`, `close_all`).
    """
    lock = lock or threading.Lock()
    # Beside the order path: no lock, an order or a press never waits for these.
    common = Services(facilities, commands)

    def answer(message: Any) -> dict[str, Any]:
        op = message.get("op") if isinstance(message, dict) else None
        if op == "status":
            with lock:
                return safely(partial(desk.status, message.get("request_id")))
        if op == "recent":
            with lock:
                return safely(desk.recent)
        if op == "account":
            currency = message.get("currency")
            read = partial(account, currency) if isinstance(currency, str) else account
            with lock:
                return safely(read)
        beside = common.answer(message)
        if beside is not None:
            return beside
        if commands is not None and op in ORDER_COMMAND_OPS:
            return safely(partial(getattr(commands, ORDER_COMMAND_OPS[op]), message))
        if op == "book":
            with lock:
                return safely(desk.book)
        if op != "order":
            return {"status": "refused", "detail": "这里只接下单请求"}
        with lock:
            outcome = desk.handle(message.get("request"))
        log.info(f"order request {outcome.request_id}: {outcome.status} {outcome.detail}")
        return outcome.to_json()

    return listen(path, answer)


def _store(strategy: str) -> tuple[Store, MirroredStore | None]:
    """Orders and fills in memory, written through to the main database off the order path."""
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        log.warning(f"{strategy}: no DATABASE_URL: orders and fills are kept in memory only")
        return MemoryStore(), None
    mirrored = MirroredStore(
        PostgresStore(dsn, strategy), on_error=lambda m: log.warning(f"{strategy}: {m}")
    )
    mirrored.start()
    return mirrored, mirrored


@dataclass(frozen=True)
class Trusted:
    """An agent strategy's trusted side: its desk, and the broker whose receipts it reads."""

    desk: OrderDesk
    broker: SignerBroker
    dry_run: bool
    account: Account
    guard: Guard
    # The copy of the main database's orders and fills; None without a database.
    mirrored: MirroredStore | None = None
    beside: Beside | None = None
    facilities: Facilities | None = None
    commands: Commands | None = None


def trusted(strategy: str, manifest: Mapping[str, Any]) -> Trusted:
    """Router and item key of one agent strategy, from the environment."""
    # Set by the supervisor to the environment the human enabled the strategy for.
    environment = os.environ.get("OKX_ENV", "")
    if environment not in ("demo", "live"):
        raise SystemExit(f"{strategy}: OKX_ENV must be demo or live, got {environment!r}")
    # The currency equity is read in for code that names none: the first family's coin.
    currency = PLATFORM_FAMILIES[0].split("-")[0]
    store, mirrored = _store(strategy)
    broker = signer_from_env(strategy, environment, os.environ.get("DATABASE_URL"))
    if broker is None:
        raise SystemExit(f"{strategy}: ITEM_STORE_URL is required")
    venue = PLATFORM_VENUE
    okx = OkxRest(demo=environment != "live")
    view = VenueView(okx, venue, currency)
    dry_run = env_flag("DRY_RUN", True)
    metrics = Metrics()
    port = os.environ.get("METRICS_PORT")
    if port:
        metrics.serve(int(port))
    outbox = Outbox(os.environ.get("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID"))
    outbox.start()
    # Alerts and fills, named by strategy in a shared chat.
    events = EventFanout(metrics, outbox, dry_run, label=strategy)
    router = OrderRouter(VenueIds(broker, venue), store, events, dry_run, trading_enabled)
    guard = Guard(view, router, broker, store, events)
    desk = OrderDesk(
        manifest,
        router,
        view.venue_instrument,
        venue,
        lambda: datetime.now(UTC),
        broker,
        guard.blocked,
    )
    account = account_reader(view, currency)
    dsn = os.environ.get("DATABASE_URL")
    tables: WardenTables = PgWardenTables(dsn, strategy) if dsn else MemoryWardenTables()
    beside = Beside(tables, guard, outbox, os.environ.get("HEARTBEAT_ALIVE_URL") or None)
    facilities = Facilities(strategy, tables, outbox.message)
    commands = Commands(tables, guard)
    commands.end_unanswered()
    return Trusted(desk, broker, dry_run, account, guard, mirrored, beside, facilities, commands)


def follow(t: Trusted) -> None:
    """What the process reads beside the order path, every round; never raises.

    The signer's receipts, which every order's state comes from; then what it does for the
    operator (heartbeat) and its own round: fills and a close the strategy asked for. Nothing
    failing here stops an order.
    """
    try:
        t.broker.refresh()
    except Exception:
        log.exception("receipts could not be read")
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
        commands=t.commands,
    )
    log.info(f"{strategy}: warden ready; dry run {t.dry_run}")
    while True:
        follow(t)
        time.sleep(REFRESH_SECS)


if __name__ == "__main__":
    main()
