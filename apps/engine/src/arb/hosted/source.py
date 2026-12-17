"""A data source's trusted process: what every hosted code is offered, and no order part.

A source only reads and reports, so its warden holds no router, no desk, no item key and never
reaches the item store or the signing machine: an order sent to it is refused, in words the
human can read. It answers the source's memory, notices, commands and report
(`arb.hosted.services`), beats for the lifecycle, and reads the venue's account for the source
only when the source was enabled with a read-only key.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.source`.
"""

from __future__ import annotations

import logging
import os
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from arb.config import PLATFORM_FAMILIES, PLATFORM_VENUE
from arb.hosted.facilities import SOURCE_NOTICE, Facilities
from arb.hosted.restview import VenueView
from arb.hosted.services import (
    Account,
    CodeCommands,
    EndedPress,
    Heartbeat,
    Pinger,
    Services,
    account_reader,
    listen,
)
from arb.obs.outbox import Outbox
from arb.okx_rest import OkxRest
from arb.store.warden_tables import MemoryWardenTables, PgWardenTables, WardenTables

log = logging.getLogger("arb.hosted.source")
REFRESH_SECS = 2.0

NO_ORDERS = "数据源不能下单：它只读数据，没有下单通道"
NO_KEY = "这个数据源启用时没有只读密钥，读不到交易所账户"
UNKNOWN = "数据源的平台接口没有这个请求"
# What a strategy's warden answers for its orders; a source's refuses each.
ORDER_OPS = frozenset({"order", "status", "recent", "book", "opens", "close_all"})

ENDED = EndedPress(
    unanswered="数据源在回应这次按键前重启，结果未知；请先看它的报告，需要时再按一次",
    untaken="按下时数据源未在运行，这次按键未执行；需要时请再按一次",
)


def services(
    source: str,
    tables: WardenTables,
    send: Callable[[str], None],
    pinger: Pinger,
    alive_url: str | None,
    account: Account | None,
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> Services:
    commands = CodeCommands(tables, ENDED, clock)
    commands.end_unanswered()
    return Services(
        Facilities(source, tables, send, label=SOURCE_NOTICE),
        commands,
        account,
        Heartbeat(tables, pinger, alive_url),
    )


def answerer(common: Services) -> Callable[[Any], dict[str, Any]]:
    """What the source's socket answers: the common services, and a refusal of the rest."""

    def answer(message: Any) -> dict[str, Any]:
        answered = common.answer(message)
        if answered is not None:
            return answered
        op = message.get("op") if isinstance(message, dict) else None
        if op == "account":
            # In the shape `sunshine.account` reads as "nothing is known", never as flat.
            return {"status": "refused", "detail": NO_KEY}
        return {"status": "refused", "detail": NO_ORDERS if op in ORDER_OPS else UNKNOWN}

    return answer


def from_env(source: str, env: Mapping[str, str]) -> Services:
    dsn = env.get("DATABASE_URL")
    if not dsn:
        log.warning(f"{source}: no DATABASE_URL: its report and memory are kept in memory only")
    tables: WardenTables = PgWardenTables(dsn, source) if dsn else MemoryWardenTables()
    outbox = Outbox(env.get("TELEGRAM_BOT_TOKEN"), env.get("TELEGRAM_CHAT_ID"))
    outbox.start()
    account: Account | None = None
    if env.get("OKX_API_KEY"):
        environment = env.get("OKX_ENV", "")
        if environment not in ("demo", "live"):
            raise SystemExit(f"{source}: OKX_ENV must be demo or live, got {environment!r}")
        # The currency equity is read in for code that names none: the first family's coin.
        currency = PLATFORM_FAMILIES[0].split("-")[0]
        view = VenueView(OkxRest(demo=environment != "live"), PLATFORM_VENUE, currency)
        account = account_reader(view, currency)
    return services(
        source, tables, outbox.message, outbox, env.get("HEARTBEAT_ALIVE_URL") or None, account
    )


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    source = os.environ["ARB_STRATEGY_ID"]
    own = Path(os.environ["HOSTED_DIR"])
    common = from_env(source, os.environ)
    common.round(datetime.now(UTC))
    # The code starts once this socket is there (`supervisor/hosted.py`).
    listen(str(own / "sock" / "orders.sock"), answerer(common))
    log.info(f"{source}: source warden ready; {'a' if common.account else 'no'} read-only key")
    while True:
        common.round(datetime.now(UTC))
        time.sleep(REFRESH_SECS)


if __name__ == "__main__":
    main()
