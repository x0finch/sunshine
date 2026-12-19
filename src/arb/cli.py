from __future__ import annotations

import argparse
import os
import sys

from arb.core.ports import Store, TradingState
from arb.store import postgres, sqlite


def _path() -> str | None:
    return os.environ.get("DATABASE_PATH") or None


def _dsn() -> str | None:
    return os.environ.get("DATABASE_URL") or None


def _migrate() -> list[str]:
    if path := _path():
        return sqlite.migrate(path)
    if dsn := _dsn():
        return postgres.migrate(dsn)
    sys.exit("neither DATABASE_PATH nor DATABASE_URL is set")


def _store() -> Store:
    # The same choice as the app makes, so the CLI reads what the app writes.
    if path := _path():
        return sqlite.SqliteStore(path)
    if dsn := _dsn():
        return postgres.PostgresStore(dsn)
    sys.exit("neither DATABASE_PATH nor DATABASE_URL is set")


def _backfill(source_name: str) -> None:
    from arb.store.backfill import NOT_COPIED, AlreadyImported, PostgresHistory, backfill

    path, dsn = _path(), _dsn()
    if not path or not dsn:
        sys.exit("backfill reads DATABASE_URL (the source) and writes DATABASE_PATH")
    sqlite.migrate(path)
    try:
        counts = backfill(PostgresHistory(dsn), path, source_name)
    except AlreadyImported:
        sys.exit(f"{source_name!r} was imported before; nothing written")
    for table, c in counts.items():
        print(f"{table:18} read {c.read:7}  inserted {c.inserted:7}  kept {c.read - c.inserted}")
    print("not copied:", ", ".join(NOT_COPIED))


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="arb")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("migrate", help="apply pending database migrations")
    commands.add_parser("state", help="print the persisted trading state")
    resume = commands.add_parser(
        "resume", help="set the trading state back to ACTIVE (human operators only)"
    )
    resume.add_argument("--reason", required=True)
    backfill = commands.add_parser(
        "backfill",
        help="copy history from the PostgreSQL store (DATABASE_URL) into DATABASE_PATH",
    )
    backfill.add_argument(
        "--source-name", default="postgres", help="recorded so the same source cannot run twice"
    )
    args = parser.parse_args(argv)

    if args.command == "migrate":
        applied = _migrate()
        print("applied:", ", ".join(applied) if applied else "nothing")
        return
    if args.command == "backfill":
        _backfill(args.source_name)
        return

    store = _store()
    if args.command == "state":
        state, reason = store.get_trading_state()
        print(f"{state.value}: {reason}")
        return
    # Takes effect on the next process start; a running node keeps its mirrored state.
    store.set_trading_state(TradingState.ACTIVE, f"resumed by operator: {args.reason}")
    print("trading state set to ACTIVE; restart the app to apply")


if __name__ == "__main__":
    main()
