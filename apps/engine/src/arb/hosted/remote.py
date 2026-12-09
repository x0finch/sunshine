"""A remote strategy's host: its agent's order requests, handed over by the control API.

The agent sends order requests over MCP; the console hands them to the control API, which
checks that the agent owns the strategy and that a human approved it, and then passes each
request to this process over the strategy's socket (`arb.hosted.wire.remote_socket`) and
waits for the answer. Nothing is queued anywhere. This process holds the strategy's gate,
`OrderRouter`, item key and read key, exactly as a hosted strategy's warden does: the desk
looks the request's item up by its request id, has the gate judge a request that has none,
and answers with the outcome. What became of an order is read here too, from the item and
the signer's receipts (accepted, held, sent, filled, voided when the human undid it).

When this process is not running the control API tells the agent to try again; the same
request id is never placed twice.

Its network is confined (`arb.supervisor.remote`): a namespace with only loopback, the venue
through the egress proxy, the databases through fixed routes. `through_routes` points the
process's clients at them before anything connects.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.remote`.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import Mapping, MutableMapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from psycopg.conninfo import make_conninfo

from arb.hosted.relay import Relay
from arb.hosted.warden import follow, serve, trusted, wait_until_explained
from arb.hosted.wire import remote_socket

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
    wait_until_explained(t, POLL_SECS)
    serve(t.desk, remote_socket(strategy), t.account)
    log.info(f"{strategy}: remote host ready; trade slot {t.desk.slot}; dry run {t.dry_run}")
    while True:
        follow(t)
        time.sleep(POLL_SECS)


if __name__ == "__main__":
    main()
