"""A remote strategy's order requests, as the console hands them on from the agent.

The control API stores nothing of them. After checking that the agent owns the strategy and
that a human approved it as a remote one, it hands the request to the strategy's host
process over that strategy's socket and answers with what the host says: the order it
became, the gate's refusal, or "try again" when the host is not running or the item store
did not answer. The host puts the request through the strategy's gate and `OrderRouter`;
the signing machine then checks the item against the approved manifest and holds it for
the human. Sending a request id again is safe: the host finds the item it became.

What became of an order is read the same way, from the host, which reads the item and the
signer's receipts.
"""

from __future__ import annotations

import os
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Protocol

from arb.control.drafts import BadRequest, DraftService, Forbidden, NotFound
from arb.hosted.wire import RETRY, WireError, ask, remote_socket
from arb.items.contracts import order_request_problems, trade_slots

# Requests of one agent being handled at once; a host takes one at a time per strategy.
MAX_IN_FLIGHT = int(os.environ.get("AGENT_MAX_IN_FLIGHT_ORDERS", "4"))
# A host that has not answered by then is taken as not there.
ANSWER_SECS = 30.0


class Unavailable(Exception):
    """Nothing was decided; the same request may be sent again."""


class Hosts(Protocol):
    def ask(self, strategy: str, message: dict[str, Any]) -> Any:
        """The strategy's host's answer to one message; raises OSError when it has none."""


class SocketHosts:
    def ask(self, strategy: str, message: dict[str, Any]) -> Any:
        try:
            return ask(remote_socket(strategy), message, ANSWER_SECS)
        except WireError as e:
            raise ConnectionError(str(e)) from e


class OrderRequests:
    def __init__(self, drafts: DraftService, hosts: Hosts, max_in_flight: int = MAX_IN_FLIGHT):
        self._drafts = drafts
        self._hosts = hosts
        self._max_in_flight = max_in_flight
        self._in_flight: dict[str, int] = {}
        self._lock = threading.Lock()

    @contextmanager
    def _slot(self, agent: str) -> Iterator[None]:
        with self._lock:
            if self._in_flight.get(agent, 0) >= self._max_in_flight:
                raise Forbidden(
                    f"{self._max_in_flight} of your order requests are being handled; "
                    "wait for their answers"
                )
            self._in_flight[agent] = self._in_flight.get(agent, 0) + 1
        try:
            yield
        finally:
            with self._lock:
                self._in_flight[agent] -= 1
                if not self._in_flight[agent]:
                    del self._in_flight[agent]

    def _ask(self, strategy: str, message: dict[str, Any]) -> dict[str, Any]:
        try:
            answer = self._hosts.ask(strategy, message)
        except OSError as e:
            raise Unavailable(
                f"{strategy}'s host is not running or did not answer ({type(e).__name__}); "
                "try again: a request_id is never placed twice"
            ) from e
        if not isinstance(answer, dict) or "error" in answer:
            raise Unavailable(f"{strategy}'s host could not read its orders; try again")
        return answer

    def submit(self, agent: str, payload: Any) -> dict[str, Any]:
        request = payload.get("request") if isinstance(payload, dict) else None
        problems = order_request_problems(request)
        if problems:
            raise BadRequest(f"not an order request: {problems[0]}")
        assert isinstance(request, dict)
        strategy = self._drafts.owned(request["strategy"], agent)
        manifest = self._drafts.approved_manifest(strategy)
        if not strategy.enabled or manifest is None:
            raise Forbidden(f"{strategy.id} is not live: a human has not approved it")
        if manifest["mode"] != "remote":
            raise Forbidden(f"{strategy.id} is hosted: its code sends its own orders")
        slot = request.get("slot")
        if slot is not None and slot not in trade_slots(manifest):
            raise BadRequest(f"slot {slot} is not a trade slot of the approved manifest")
        with self._slot(agent):
            outcome = self._ask(strategy.id, {"op": "order", "request": request})
        if outcome.get("status") == RETRY:
            raise Unavailable(str(outcome.get("detail") or "try again"))
        # The one event so far is the host's answer; later ones are the signer's receipts.
        event = {k: v for k, v in outcome.items() if k in ("status", "detail")}
        return {**outcome, "events": [event]}

    def agent_outcome(self, agent: str, sid: str, request_id: str) -> dict[str, Any]:
        strategy = self._drafts.owned(sid, agent)
        view = self._ask(strategy.id, {"op": "status", "request_id": request_id})
        if not view.get("events"):
            # A refused request left nothing behind, like one never sent.
            raise NotFound(request_id)
        return view

    def _recent(self, sid: str) -> list[dict[str, Any]]:
        orders = self._ask(sid, {"op": "recent"}).get("orders")
        return orders if isinstance(orders, list) else []

    def agent_recent(self, agent: str, sid: str) -> list[dict[str, Any]]:
        return self._recent(self._drafts.owned(sid, agent).id)

    def human_recent(self, sid: str) -> list[dict[str, Any]]:
        strategy = self._drafts.strategy(sid)
        if strategy is None:
            raise NotFound(sid)
        return self._recent(strategy.id)
