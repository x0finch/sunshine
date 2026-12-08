from __future__ import annotations

import argparse
import os
import sys

from arb.core.ports import ALL_STRATEGIES, TradingState
from arb.store.postgres import PostgresStore, migrate, trading_states


def _dsn() -> str:
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        sys.exit("DATABASE_URL is not set")
    return dsn


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="arb")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("migrate", help="apply pending database migrations")
    commands.add_parser("state", help="print the persisted trading state of every strategy")
    resume = commands.add_parser(
        "resume", help="set a trading state back to ACTIVE (human operators only)"
    )
    resume.add_argument(
        "--strategy",
        required=True,
        help=f"the strategy id, or '{ALL_STRATEGIES}' for the state that holds every strategy",
    )
    resume.add_argument("--reason", required=True)
    args = parser.parse_args(argv)

    if args.command == "migrate":
        applied = migrate(_dsn())
        print("applied:", ", ".join(applied) if applied else "nothing")
        return

    if args.command == "state":
        for strategy, state, reason in trading_states(_dsn()):
            print(f"{strategy} {state.value}: {reason}")
        return
    store = PostgresStore(_dsn(), args.strategy)
    # Takes effect on the next process start; a running node keeps its mirrored state.
    store.set_trading_state(TradingState.ACTIVE, f"resumed by operator: {args.reason}")
    print(f"{args.strategy} set to ACTIVE; restart the app to apply")


if __name__ == "__main__":
    main()
