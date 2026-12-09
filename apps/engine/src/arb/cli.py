from __future__ import annotations

import argparse
import os
import sys

from arb.store.postgres import migrate, trading_states


def _dsn() -> str:
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        sys.exit("DATABASE_URL is not set")
    return dsn


RESUME_ELSEWHERE = (
    "A resume needs your passkey: open the console's 策略 page, where a halted or reducing "
    "strategy offers 用通行密钥恢复交易. The supervisor verifies it and restarts the strategy."
)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="arb")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("migrate", help="apply pending database migrations")
    commands.add_parser("state", help="print the persisted trading state of every strategy")
    commands.add_parser(
        "resume", help="says where a resume is made: it needs a passkey, so not here"
    )
    args = parser.parse_args(argv)

    if args.command == "migrate":
        applied = migrate(_dsn())
        print("applied:", ", ".join(applied) if applied else "nothing")
        return

    if args.command == "state":
        for strategy, state, reason in trading_states(_dsn()):
            print(f"{strategy} {state.value}: {reason}")
        return
    # Only a passkey-signed request moves a state back (CLAUDE.md rule 5); a shell cannot.
    print(RESUME_ELSEWHERE)
    raise SystemExit(2)


if __name__ == "__main__":
    main()
