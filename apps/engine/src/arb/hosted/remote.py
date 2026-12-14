"""A remote strategy's host: its agent's order requests, taken up from the item store.

The agent sends order requests over MCP; the console checks that the agent owns the strategy
and that a human approved it, and writes each request to the item store as the order's first
state (`arb.hosted.requests`). This process holds the strategy's `OrderRouter`, item key and
read key, exactly as a hosted strategy's warden does: the desk looks the request's item up by
its request id, writes the signed item for a request that has none, or writes the refusal on
the request. It also answers a human's presses of the platform's default commands (pause,
resume, close), since the agent's code does not run here (`arb.hosted.commands`). The
console reads what became of an order from the item and the signer's receipts.

When this process is not running, a request waits; one it does not take up in time is marked
expired and never placed. The same request id is never placed twice.

Its network is confined (`arb.supervisor.remote`): a namespace with only loopback, the venue
through the egress proxy, the databases through fixed routes. `through_routes` points the
process's clients at them before anything connects.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.remote`.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections.abc import Mapping, MutableMapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from psycopg.conninfo import make_conninfo

from arb.hosted.requests import PgRequests, take_up
from arb.hosted.warden import follow, trusted
from sunshine.relay import Relay

log = logging.getLogger("arb.hosted.remote")
POLL_SECS = 1.0


def _loopback(path: Path) -> int:
    return Relay(str(path)).start()


def through_routes(net_dir: Path, env: MutableMapping[str, str]) -> None:
    """Point the database URLs, the venue's REST client and HTTPS at the confined way out.

    A database keeps its name as `host`, so TLS still checks it; only the address it is
    dialled at (`hostaddr`) becomes the route's loopback port.
    """
    for name, sock in (("ITEM_STORE_URL", "items.sock"), ("DATABASE_URL", "main.sock")):
        if env.get(name):
            port = _loopback(net_dir / sock)
            env[name] = make_conninfo(env[name], hostaddr="127.0.0.1", port=str(port))
    if env.get("OKX_REST_BASE_URL"):
        parts = urlsplit(env["OKX_REST_BASE_URL"])
        port = _loopback(net_dir / "venue.sock")
        env["OKX_REST_BASE_URL"] = urlunsplit(parts._replace(netloc=f"127.0.0.1:{port}"))
    proxy = f"http://127.0.0.1:{_loopback(net_dir / 'egress.sock')}"
    for name in ("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(name, None)
    env["HTTPS_PROXY"] = env["https_proxy"] = proxy
    env["NO_PROXY"] = env["no_proxy"] = "127.0.0.1,localhost"


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    strategy = os.environ["ARB_STRATEGY_ID"]
    net_dir = os.environ.get("REMOTE_NET_DIR")
    if net_dir:
        through_routes(Path(net_dir), os.environ)
    manifest: Mapping[str, Any] = json.loads(os.environ["REMOTE_MANIFEST"])
    t = trusted(strategy, manifest)
    follow(t)
    requests = PgRequests(os.environ["ITEM_STORE_URL"], strategy)
    woken, stop = threading.Event(), threading.Event()
    threading.Thread(target=requests.listen, args=(woken.set, stop), daemon=True).start()
    log.info(f"{strategy}: remote host ready; dry run {t.dry_run}")
    while True:
        take_up(requests, t.desk.handle)
        follow(t)
        if t.commands is not None:
            t.commands.answer_defaults()
        woken.wait(POLL_SECS)
        woken.clear()


if __name__ == "__main__":
    main()
