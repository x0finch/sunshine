"""Checks of decision D12 in the rehearsal: the console and the engine hand over only through
the databases. Prints one line per check for checks.txt.

Run from apps/engine, as root on the rehearsal's host, once the agent has finished:
    uv run python ../../ops/rehearsal/handover.py <superuser URL> <db host> <engine container>
"""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

import psycopg

PG, HOST, ENGINE = sys.argv[1], sys.argv[2], sys.argv[3]
CONSOLE_MAIN = f"postgresql://arb_console:console-sim@{HOST}/mainsim"
CONSOLE_ITEMS = f"postgresql://item_console:console-items-sim@{HOST}/itemsim"
REMOTE = "Agent-Remote-001"


def as_role(url: str, sql: str) -> str:
    try:
        with psycopg.connect(url) as conn:
            conn.execute(sql)
        return "allowed"
    except psycopg.Error as e:
        return str(e).splitlines()[0]


def address(hex_address: str) -> str:
    host, port = hex_address.rsplit(":", 1)
    if len(host) == 8:
        shown = ".".join(str(b) for b in reversed(bytes.fromhex(host)))
    else:
        shown = "::1" if host.endswith("01000000") and set(host[:-8]) == {"0"} else host
    return f"{shown}:{int(port, 16)}"


def listening_inodes() -> dict[str, str]:
    """Socket inode to address, for every TCP socket listening on this host."""
    found: dict[str, str] = {}
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        if not Path(table).exists():  # a host without IPv6
            continue
        for line in Path(table).read_text().splitlines()[1:]:
            fields = line.split()
            if fields[3] == "0A":
                found[fields[9]] = address(fields[1])
    return found


def engine_ports() -> list[str]:
    """What any process of the engine's container listens on (it shares the host's network),
    as address and port, with the process's command."""
    top = subprocess.run(
        ["docker", "top", ENGINE, "-o", "pid"], capture_output=True, text=True, check=True
    ).stdout.split()[1:]
    listening = listening_inodes()
    ports: set[str] = set()
    for pid in top:
        try:
            for fd in Path(f"/proc/{pid}/fd").iterdir():
                target = str(fd.readlink())
                if target.startswith("socket:["):
                    inode = target[8:-1]
                    if inode in listening:
                        command = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ")
                        ports.add(f"{listening[inode]} ({command.decode().strip()[:60]})")
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    return sorted(ports)


print(f"ports the engine's processes listen on: {engine_ports() or 'none'}")
print(
    "the console's environment names the engine: "
    + str(
        any(
            name.startswith(("ENGINE_", "CONTROL_"))
            for name in subprocess.run(
                ["docker", "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", "sim-web"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.split()
        )
    )
)

refusals = {
    "writing an item": "INSERT INTO items (id, strategy, nonce, body, signature) "
    f"VALUES ('{'a' * 64}', '{REMOTE}', 999, '{{}}', 's')",
    "writing a receipt": "INSERT INTO receipts (seq, id, body, signature) "
    f"VALUES (999999, '{'b' * 64}', '{{}}', 's')",
    "deciding an order request": "UPDATE order_requests SET outcome = 'refused'",
    "removing an approval": "DELETE FROM approvals",
    "changing a registration": "UPDATE registrations SET body = body",
}
for what, sql in refusals.items():
    print(f"console role (item store) {what}: {as_role(CONSOLE_ITEMS, sql)}")
main = {
    "marking a strategy live": "UPDATE strategies SET enabled = true",
    "changing a stored manifest": "UPDATE manifests SET submitted_by = 'x'",
    "removing a code bundle": "DELETE FROM code_bundles",
    "reading a sealed key": "SELECT sealed FROM strategy_secrets",
    "changing a risk file": "UPDATE risk_files SET text = ''",
}
for what, sql in main.items():
    print(f"console role (main) {what}: {as_role(CONSOLE_MAIN, sql)}")
for role, password in (("arb_supervisor", "arbsup-sim"), ("arb_strategy", "strategy-sim")):
    url = f"postgresql://{role}:{password}@{HOST}/mainsim"
    print(f"{role} reading the console's users: {as_role(url, 'SELECT 1 FROM web.user')}")

# A request no host took up in time: written as the console would, but dated past the time a
# host may take it up in (only the superuser can date one). The host marks it expired and
# never places it.
with psycopg.connect(f"{PG}/itemsim", autocommit=True) as conn:
    conn.execute(
        "INSERT INTO order_requests (strategy, request_id, agent, body, requested_at) "
        "VALUES (%s, 'late-request-0001', 'agent-sim', %s, now() - order_request_ttl())",
        (
            REMOTE,
            '{"version": 1, "type": "order_request", "strategy": "Agent-Remote-001", '
            '"request_id": "late-request-0001", "action": {"kind": "open", "order": '
            '{"instrument": "BTC-USD-261225-90000-P", "side": "sell", "size": "1", '
            '"price": "0.015"}}}',
        ),
    )
    outcome = None
    for _ in range(20):
        outcome = conn.execute(
            "SELECT outcome FROM order_requests WHERE request_id = 'late-request-0001'"
        ).fetchone()
        if outcome and outcome[0]:
            break
        time.sleep(1)
    items = conn.execute(
        "SELECT count(*) FROM items WHERE request_id = 'late-request-0001'"
    ).fetchone()
print(
    f"a request older than {15} s: {outcome[0] if outcome else None} by its host, "
    f"items placed for it: {items[0] if items else None}"
)
