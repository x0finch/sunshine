"""A remote strategy's host: its agent's order requests, taken from the queue, one at a time.

The agent sends order requests over MCP; the console hands them to the control API, which
only queues them (`order_requests`, for an approved remote strategy of that agent). This
process holds the strategy's gate, `OrderRouter`, item key and read key, exactly as a hosted
strategy's warden does, takes each queued request in the order it arrived, and records the
outcome and then what the signer's receipts say of the order (accepted, held, sent, filled,
voided when the human undid it). The agent reads those through the control API.

Run by the supervisor as an unprivileged child: `python -m arb.hosted.remote`.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections.abc import Mapping
from typing import Any

from arb.hosted.desk import OrderDesk
from arb.hosted.warden import follow, trusted

log = logging.getLogger("arb.hosted.remote")
POLL_SECS = 1.0


def take_queued(desk: OrderDesk, strategy: str) -> int:
    """Handle every queued request in arrival order; how many there were."""
    queued = desk.journal.waiting(strategy, "remote")
    for recorded in queued:
        outcome = desk.handle(recorded.body)
        log.info(f"order request {outcome.request_id}: {outcome.status} {outcome.detail}")
    return len(queued)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    strategy = os.environ["ARB_STRATEGY_ID"]
    manifest: Mapping[str, Any] = json.loads(os.environ["REMOTE_MANIFEST"])
    t = trusted(strategy, manifest, "remote")
    log.info(f"{strategy}: remote host ready; trade slot {t.desk.slot}; dry run {t.dry_run}")
    while True:
        try:
            take_queued(t.desk, strategy)
        except Exception:
            log.exception("order queue could not be read")
        follow(t)
        time.sleep(POLL_SECS)


if __name__ == "__main__":
    main()
