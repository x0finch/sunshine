"""A remote strategy's order requests, taken up from the item store.

The console writes each request an agent sends as the order's first state, a row in
`order_requests`, after checking that the agent owns the strategy and that a human approved
it as a remote one. The strategy's host takes its own rows up in the order they came: the
desk finds the item already written under the request id, or writes the signed item. A refusal
is written back on the row. A request that waited longer than the item store's
`order_request_ttl()` is marked expired and never judged; the item store refuses an item for it
in any case, so a request is never placed late.

The host is woken by a notification on each new row and also looks every round, so a lost
notification only delays it. Nothing here is on the main database.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

import psycopg

from arb.hosted.desk import Outcome
from arb.hosted.router import DRY_RUN_ORDER_ID

log = logging.getLogger("arb.hosted.requests")
# A request taken up after this many rows in one round waits for the next round.
BATCH = 20


@dataclass(frozen=True)
class Waiting:
    request_id: str
    body: Any
    expired: bool


class Requests(Protocol):
    def waiting(self) -> list[Waiting]:
        """This strategy's requests with neither an outcome nor an item, oldest first."""

    def decide(self, request_id: str, outcome: str, detail: str | None) -> None:
        """Write the outcome on the request's row; once only, and never after an item."""


class PgRequests:
    """The item store through the engine's account: it reads requests and writes outcomes."""

    _WAITING = (
        "SELECT r.request_id, r.body, r.requested_at <= now() - order_request_ttl() "
        "FROM order_requests r WHERE r.strategy = %s AND r.outcome IS NULL "
        "AND NOT EXISTS (SELECT 1 FROM items i "
        "WHERE i.strategy = r.strategy AND i.request_id = r.request_id) "
        "ORDER BY r.pos LIMIT %s"
    )

    def __init__(self, dsn: str, strategy: str) -> None:
        self._dsn = dsn
        self._strategy = strategy

    def waiting(self) -> list[Waiting]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(self._WAITING, (self._strategy, BATCH)).fetchall()
        return [Waiting(r[0], r[1], bool(r[2])) for r in rows]

    def decide(self, request_id: str, outcome: str, detail: str | None) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE order_requests SET outcome = %s, detail = %s "
                "WHERE strategy = %s AND request_id = %s",
                (outcome, detail, self._strategy, request_id),
            )

    def listen(self, wake: Callable[[], None], stop: threading.Event) -> None:
        """Call `wake` on each new request of this strategy until `stop`; reconnects."""
        while not stop.is_set():
            try:
                with psycopg.connect(self._dsn, autocommit=True) as conn:
                    conn.execute("LISTEN order_requests")
                    wake()
                    for note in conn.notifies(timeout=30.0):
                        if note.payload == self._strategy:
                            wake()
                        if stop.is_set():
                            return
            except Exception as e:
                log.warning(f"order requests: notifications lost ({type(e).__name__}); polling")
                stop.wait(5.0)


def take_up(requests: Requests, handle: Callable[[Any], Outcome]) -> list[Outcome]:
    """Decide every waiting request once; never raises. Returns what each became."""
    try:
        waiting = requests.waiting()
    except Exception:
        log.exception("order requests could not be read")
        return []
    outcomes = []
    for w in waiting:
        try:
            if w.expired:
                requests.decide(w.request_id, "expired", "not taken up in time; never placed")
                outcomes.append(Outcome(w.request_id, "expired", "not taken up in time"))
                continue
            outcome = handle(w.body)
            log.info(f"order request {w.request_id}: {outcome.status} {outcome.detail}")
            outcomes.append(outcome)
            # Submitted or canceled: the item answers for the request from now on. RETRY:
            # nothing is known to be written, and the next round looks again, in time or not.
            if outcome.status == "refused":
                requests.decide(w.request_id, "refused", outcome.detail)
            elif outcome.order_id == DRY_RUN_ORDER_ID:
                # No item answers for it: said once, not handled each round until it expires.
                requests.decide(w.request_id, "refused", "dry run: nothing was placed")
        except Exception:
            # An item written meanwhile, or the store away: the row says what it became.
            log.exception(f"order request {w.request_id} could not be decided")
    return outcomes
