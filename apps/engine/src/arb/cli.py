from __future__ import annotations

import argparse
import os
import sys

from arb.store.postgres import migrate


def _dsn() -> str:
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        sys.exit("DATABASE_URL is not set")
    return dsn


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="arb")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("migrate", help="apply pending database migrations")
    parser.parse_args(argv)
    applied = migrate(_dsn())
    print("applied:", ", ".join(applied) if applied else "nothing")


if __name__ == "__main__":
    main()
