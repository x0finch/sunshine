"""Order requests in, `OrderIntent`s out: the trusted side of a strategy that is not ours.

A hosted strategy's code (and, in batch 5, a remote strategy's agent) sends order requests
(contracts/schemas/order_request.schema.json). The desk runs in the strategy's warden, the
process that holds its item key; it turns each request into an `OrderIntent` for that
strategy's `OrderRouter`, so the order passes the same gate as any other and is signed here.
The code that sent it never holds the gate, the router or the key.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Protocol

from arb.core.types import Intent, OptionContract, OrderIntent
from arb.items.contracts import order_request_problems, trade_slots
from arb.risk.gate import Rejection
from arb.risk.router import Routed


class Router(Protocol):
    def submit(self, intent: OrderIntent, now: datetime) -> Routed | Rejection: ...
    def cancel(self, order_id: str) -> None: ...


@dataclass(frozen=True)
class Outcome:
    request_id: str
    status: str  # "submitted", "refused" or "canceled"
    detail: str = ""
    order_id: str | None = None

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"request_id": self.request_id, "status": self.status}
        if self.detail:
            out["detail"] = self.detail
        if self.order_id is not None:
            out["order_id"] = self.order_id
        return out


class OrderDesk:
    def __init__(
        self,
        manifest: Mapping[str, Any],
        router: Router,
        contract: Callable[[str], OptionContract | None],
        venue: str,
        now: Callable[[], datetime],
    ) -> None:
        self._manifest = manifest
        self._router = router
        # Contract terms from the venue's instrument definition, keyed by the venue's id.
        self._contract = contract
        self._venue = venue
        self._now = now
        # One trade slot per desk: its items name it, and the signer holds its key.
        self.slot = trade_slots(manifest)[0]
        self._seen: dict[str, Outcome] = {}
        # The open request behind each order: a close or cancel names it by request id.
        self._opens: dict[str, tuple[str, OptionContract]] = {}

    def handle(self, request: Any) -> Outcome:
        rid = request.get("request_id") if isinstance(request, dict) else None
        rid = rid if isinstance(rid, str) else ""
        problems = order_request_problems(request)
        if problems:
            return Outcome(rid, "refused", f"not an order request: {problems[0]}")
        assert isinstance(request, dict)
        # The same request again is answered with its first outcome, never placed twice.
        if rid in self._seen:
            return self._seen[rid]
        outcome = self._decide(request)
        self._seen[rid] = outcome
        return outcome

    def _decide(self, request: dict[str, Any]) -> Outcome:
        rid = request["request_id"]
        if request["strategy"] != self._manifest["id"]:
            return Outcome(rid, "refused", f"this desk is {self._manifest['id']}'s")
        slot = request.get("slot")
        if slot is not None and slot != self.slot:
            return Outcome(rid, "refused", f"this strategy trades through slot {self.slot} only")
        action = request["action"]
        kind = action["kind"]
        if kind == "open":
            return self._order(rid, action["order"], None)
        parent = self._opens.get(action["parent"])
        if parent is None:
            return Outcome(rid, "refused", f"no open request {action['parent']} on record")
        if kind == "close":
            return self._order(rid, action["order"], parent[1])
        if kind == "cancel":
            self._router.cancel(parent[0])
            return Outcome(rid, "canceled", order_id=parent[0])
        return Outcome(rid, "refused", "reprice is not supported yet")

    def _order(self, rid: str, order: Mapping[str, str], opened: OptionContract | None) -> Outcome:
        contract = self._contract(order["instrument"])
        if contract is None:
            return Outcome(rid, "refused", f"{order['instrument']} is not a listed option")
        if opened is not None and opened.instrument_id != contract.instrument_id:
            return Outcome(rid, "refused", "a close must be on the instrument its parent opened")
        # The risk layer takes sell opens and buy closes only; anything else it refuses.
        intent = Intent.SELL_OPEN if opened is None else Intent.BUY_CLOSE
        side = "sell" if opened is None else "buy"
        if order["side"] != side:
            return Outcome(rid, "refused", f"the risk layer allows only {side} here")
        routed = self._router.submit(
            OrderIntent(
                rid,
                intent,
                dataclasses.replace(
                    contract, instrument_id=f"{contract.instrument_id}.{self._venue}"
                ),
                Decimal(order["size"]),
                Decimal(order["price"]),
            ),
            self._now(),
        )
        if isinstance(routed, Rejection):
            return Outcome(rid, "refused", f"risk gate: {routed.rule}: {routed.detail}")
        if opened is None:
            self._opens[rid] = (routed.order_id, contract)
        return Outcome(rid, "submitted", "dry run" if routed.dry_run else "", routed.order_id)
