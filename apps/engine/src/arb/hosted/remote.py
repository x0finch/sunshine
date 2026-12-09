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

Run by the supervisor as an unprivileged child: `python -m arb.hosted.remote`.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import Mapping
from typing import Any

from arb.hosted.warden import follow, serve, trusted
from arb.hosted.wire import remote_socket

log = logging.getLogger("arb.hosted.remote")
POLL_SECS = 1.0


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    strategy = os.environ["ARB_STRATEGY_ID"]
    manifest: Mapping[str, Any] = json.loads(os.environ["REMOTE_MANIFEST"])
    t = trusted(strategy, manifest)
    serve(t.desk, remote_socket(strategy), t.account)
    log.info(f"{strategy}: remote host ready; trade slot {t.desk.slot}; dry run {t.dry_run}")
    while True:
        follow(t)
        time.sleep(POLL_SECS)


if __name__ == "__main__":
    main()
