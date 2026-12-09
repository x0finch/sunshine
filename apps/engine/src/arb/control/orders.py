"""A remote strategy's order requests, as the console hands them on from the agent.

The control API only queues a request and reads back what became of it. The strategy's host
process takes it from the queue, puts it through the strategy's gate and `OrderRouter` and
records the outcome; the signing machine then checks the item against the approved manifest
and holds it for the human. Nothing queued here acts by itself, and nothing here can record
an outcome (the control role may not write `order_events`).
"""

from __future__ import annotations

import os
from typing import Any

from arb.control.drafts import BadRequest, DraftService, Forbidden, NotFound
from arb.hosted.journal import Journal, Recorded
from arb.items.contracts import order_request_problems, trade_slots

# Requests not yet taken up by the host; more are refused until it catches up.
MAX_QUEUED = int(os.environ.get("AGENT_MAX_QUEUED_ORDERS", "20"))
RECENT = 100


def _view(r: Recorded) -> dict[str, Any]:
    latest = r.latest()
    return {
        "request_id": r.request_id,
        "status": "queued" if latest is None else latest.status,
        "request": r.body,
        "events": [e.to_json() for e in r.events],
    }


class OrderQueue:
    def __init__(self, drafts: DraftService, journal: Journal, max_queued: int = MAX_QUEUED):
        self._drafts = drafts
        self._journal = journal
        self._max_queued = max_queued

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
        existing = self._journal.get(strategy.id, request["request_id"])
        if existing is not None:
            if existing.body != request:
                raise BadRequest(f"request_id {request['request_id']} was used for another request")
            return _view(existing)
        if len(self._journal.waiting(strategy.id, "remote")) >= self._max_queued:
            raise Forbidden(f"{self._max_queued} requests wait already; wait for their outcomes")
        self._journal.add(strategy.id, request, "remote", agent)
        recorded = self._journal.get(strategy.id, request["request_id"])
        assert recorded is not None
        return _view(recorded)

    def agent_outcome(self, agent: str, sid: str, request_id: str) -> dict[str, Any]:
        strategy = self._drafts.owned(sid, agent)
        recorded = self._journal.get(strategy.id, request_id)
        if recorded is None:
            raise NotFound(request_id)
        return _view(recorded)

    def agent_recent(self, agent: str, sid: str) -> list[dict[str, Any]]:
        strategy = self._drafts.owned(sid, agent)
        return [_view(r) for r in self._journal.recent(strategy.id, RECENT)]

    def human_recent(self, sid: str) -> list[dict[str, Any]]:
        strategy = self._drafts.strategy(sid)
        if strategy is None:
            raise NotFound(sid)
        return [_view(r) for r in self._journal.recent(strategy.id, RECENT)]
