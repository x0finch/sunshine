"""Component roles' logins for the three v2 databases (#50); run by ops/db/migrate.sh.

    roles.py console-owner -- <command...>   runs <command> as the console schema's owner
    roles.py grant <urls-file>                gives each role that cannot log in a password
    roles.py take-back <urls-file> [app...]   takes back the logins of every app not named

The owner URLs come from MAIN_DB_ADMIN_URL, HANDOFF_DB_ADMIN_URL and SIGNER_DB_ADMIN_URL in the
environment, and no URL or password is ever a program argument. A password is generated
here and reaches the server as a SCRAM-SHA-256 verifier computed here (what psql's
\\password does), so neither the server nor its statement log holds it in clear. Neon refuses a
verifier; there the password is sent in clear over TLS, and Neon's control plane hashes it.
"""

from __future__ import annotations

import os
import secrets
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import psycopg
from psycopg import sql

OWNERS = {
    "main": "MAIN_DB_ADMIN_URL",
    "items": "HANDOFF_DB_ADMIN_URL",
    "signer": "SIGNER_DB_ADMIN_URL",
}
# role, database, Fly app, the app's secret that holds the role's URL
ROLES = (
    ("arb_supervisor", "main", "sunshine-engine", "SUPERVISOR_DATABASE_URL"),
    ("arb_strategy", "main", "sunshine-engine", "DATABASE_URL"),
    ("item_supervisor", "items", "sunshine-engine", "ITEM_STORE_SUPERVISOR_URL"),
    ("item_engine", "items", "sunshine-engine", "ITEM_STORE_ENGINE_URL"),
    ("item_signer", "items", "sunshine-signer", "ITEM_STORE_URL"),
    ("signer_state", "signer", "sunshine-signer", "SIGNER_DB_URL"),
    ("arb_console", "main", "sunshine-console", "MAIN_DATABASE_URL"),
    ("item_console", "items", "sunshine-console", "ITEM_STORE_URL"),
)
# A run that died between giving a role its login and staging its URL leaves a role no app
# can use; later runs cannot tell it from one that works.
RECOVER = (
    "as the database's owner run `ALTER ROLE <role> NOLOGIN PASSWORD NULL;`, then Release again"
)


def owner(db: str) -> str:
    url = os.environ.get(OWNERS[db])
    if not url:
        sys.exit(f"{OWNERS[db]} is not set")
    return url


def as_role(owner_url: str, role: str, password: str) -> str:
    """The owner URL with another user and password; host, database and options stay."""
    p = urlsplit(owner_url)
    host = p.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    netloc = f"{role}:{password}@{host}" + (f":{p.port}" if p.port else "")
    return urlunsplit((p.scheme, netloc, p.path, p.query, p.fragment))


# Neon's answer to a verifier; it then takes the password itself (its control plane hashes it).
PLAINTEXT_ONLY = "only supports being given plaintext passwords"


def set_login(conn: psycopg.Connection, role: str) -> str:
    password = secrets.token_hex(24)
    verifier = conn.pgconn.encrypt_password(password.encode(), role.encode(), b"scram-sha-256")
    query = sql.SQL("ALTER ROLE {} LOGIN PASSWORD {}")
    try:
        conn.execute(query.format(sql.Identifier(role), sql.Literal(verifier.decode())))
    except psycopg.Error as e:
        if PLAINTEXT_ONLY not in str(e):
            raise
        conn.execute(query.format(sql.Identifier(role), sql.Literal(password)))
        print(f"{role}: the server takes plaintext passwords only (Neon); sent in clear over TLS")
    return password


def take_login(conn: psycopg.Connection, role: str) -> None:
    conn.execute(sql.SQL("ALTER ROLE {} NOLOGIN PASSWORD NULL").format(sql.Identifier(role)))


def can_login(conn: psycopg.Connection, role: str) -> bool:
    row = conn.execute("SELECT rolcanlogin FROM pg_roles WHERE rolname = %s", (role,)).fetchone()
    if row is None:
        sys.exit(f"role {role} does not exist: its migrations did not run")
    return bool(row[0])


def console_owner(command: list[str]) -> None:
    """The console's schema belongs to a role of its own that can log in only meanwhile."""
    url = owner("main")
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute(
            "DO $$ BEGIN CREATE ROLE console_owner; "
            "EXCEPTION WHEN duplicate_object THEN NULL; END $$"
        )
        conn.execute(
            "DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO console_owner', "
            "current_database()); END $$"
        )
        password = set_login(conn, "console_owner")
        try:
            env = {
                **os.environ,
                "CONSOLE_SCHEMA_OWNER_URL": as_role(url, "console_owner", password),
            }
            subprocess.run(command, env=env, check=True)
        finally:
            take_login(conn, "console_owner")


def grant(out: Path) -> None:
    out.touch(mode=0o600)
    given = []
    for role, db, app, secret in ROLES:
        url = owner(db)
        with psycopg.connect(url, autocommit=True) as conn:
            if can_login(conn, role):
                print(f"skipped {role}: it can already log in. If no app holds its URL: {RECOVER}")
                continue
            password = set_login(conn, role)
        with out.open("a") as f:
            f.write(f"{app} {secret} {role} {as_role(url, role, password)}\n")
        given.append(role)
    print(f"roles given a login: {len(given)}" + (f" ({' '.join(given)})" if given else ""))


def take_back(urls: Path, staged: set[str]) -> None:
    """Every role in <urls> whose app did not receive its URL loses its login again."""
    if not urls.exists():
        return
    by_role = {r: db for r, db, _, _ in ROLES}
    for line in urls.read_text().splitlines():
        app, _, role, _ = line.split(" ", 3)
        if app in staged:
            continue
        with psycopg.connect(owner(by_role[role]), autocommit=True) as conn:
            take_login(conn, role)
        print(f"took back the login of {role} ({app} did not receive its URL)")


def main(argv: list[str]) -> None:
    if argv[:1] == ["console-owner"] and argv[1:2] == ["--"] and len(argv) > 2:
        console_owner(argv[2:])
    elif argv[:1] == ["grant"] and len(argv) == 2:
        grant(Path(argv[1]))
    elif argv[:1] == ["take-back"] and len(argv) >= 2:
        take_back(Path(argv[1]), set(argv[2:]))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
