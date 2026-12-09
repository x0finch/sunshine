"""Where an agent strategy's order requests and their outcomes are kept across restarts.

The desk asks the journal before it acts, so a request_id is placed at most once and a close,
reprice or cancel finds the open it names, whatever restarted in between. The main database
holds it (`order_requests`, `order_events`, both append-only); a remote strategy's requests
arrive there from the control API, a hosted strategy's from its warden.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Protocol

import psycopg

# The desk's own answers. Every other status comes from the signer's receipts, except
# "placing": the desk took the request up and, where the event carries an order id, signed
# that item and was about to write it.
DECISIONS = frozenset({"submitted", "refused", "canceled"})
# After these, nothing more happens to the order.
SETTLED = frozenset({"refused", "rejected", "filled", "canceled", "expired", "voided"})


@dataclass(frozen=True)
class Event:
    status: str
    detail: str = ""
    order_id: str | None = None
    at: str = ""

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"status": self.status, "at": self.at}
        if self.detail:
            out["detail"] = self.detail
        if self.order_id is not None:
            out["orderId"] = self.order_id
        return out


@dataclass(frozen=True)
class Recorded:
    """A request as it was received, and its events in order."""

    request_id: str
    body: dict[str, Any]
    source: str
    events: list[Event] = field(default_factory=list)

    def decision(self) -> Event | None:
        return next((e for e in self.events if e.status in DECISIONS), None)

    def placing(self) -> bool:
        return any(e.status == "placing" for e in self.events)

    def item(self) -> str | None:
        """The id of the item the desk was about to write for this request, if it got there."""
        return next((e.order_id for e in self.events if e.status == "placing" and e.order_id), None)

    def latest(self) -> Event | None:
        return self.events[-1] if self.events else None


class Journal(Protocol):
    def add(
        self, strategy: str, request: Mapping[str, Any], source: str, agent: str | None = None
    ) -> None:
        """Record a request; one already recorded under its request_id is kept as it was."""

    def get(self, strategy: str, request_id: str) -> Recorded | None: ...

    def append(self, strategy: str, request_id: str, event: Event) -> None: ...

    def waiting(self, strategy: str, source: str) -> list[Recorded]:
        """Requests the desk has not taken up yet, oldest first."""

    def interrupted(self, strategy: str) -> list[Recorded]:
        """Requests the desk took up and recorded no decision for, oldest first."""

    def unsettled(self, strategy: str) -> list[Recorded]:
        """Requests that became an order the signer has not finished with."""

    def reprices(self, strategy: str, parent: str) -> list[Recorded]:
        """Reprice requests naming `parent`, oldest first."""

    def recent(self, strategy: str, limit: int) -> list[Recorded]:
        """The latest requests, newest first."""


class PgJournal:
    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def add(
        self, strategy: str, request: Mapping[str, Any], source: str, agent: str | None = None
    ) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO order_requests (strategy, request_id, body, source, agent) "
                "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (strategy, request_id) DO NOTHING",
                (strategy, request["request_id"], json.dumps(dict(request)), source, agent),
            )

    def get(self, strategy: str, request_id: str) -> Recorded | None:
        with psycopg.connect(self._dsn) as conn:
            row = conn.execute(
                "SELECT body, source FROM order_requests WHERE strategy=%s AND request_id=%s",
                (strategy, request_id),
            ).fetchone()
            if row is None:
                return None
            return Recorded(request_id, row[0], row[1], _events(conn, strategy, request_id))

    def append(self, strategy: str, request_id: str, event: Event) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO order_events (strategy, request_id, status, detail, order_id) "
                "VALUES (%s,%s,%s,%s,%s)",
                (strategy, request_id, event.status, event.detail, event.order_id),
            )

    def waiting(self, strategy: str, source: str) -> list[Recorded]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT r.request_id, r.body FROM order_requests r WHERE r.strategy=%s "
                "AND r.source=%s AND NOT EXISTS (SELECT 1 FROM order_events e "
                "WHERE e.strategy=r.strategy AND e.request_id=r.request_id) "
                "ORDER BY r.pos LIMIT 100",
                (strategy, source),
            ).fetchall()
        return [Recorded(r[0], r[1], source) for r in rows]

    def interrupted(self, strategy: str) -> list[Recorded]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT r.request_id, r.body, r.source FROM order_requests r "
                "WHERE r.strategy=%s AND EXISTS (SELECT 1 FROM order_events e "
                "WHERE e.strategy=r.strategy AND e.request_id=r.request_id "
                "AND e.status='placing') "
                "AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.strategy=r.strategy "
                "AND e.request_id=r.request_id AND e.status = ANY(%s)) ORDER BY r.pos",
                (strategy, sorted(DECISIONS)),
            ).fetchall()
            return [Recorded(r[0], r[1], r[2], _events(conn, strategy, r[0])) for r in rows]

    def unsettled(self, strategy: str) -> list[Recorded]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT r.request_id, r.body, r.source FROM order_requests r "
                "WHERE r.strategy=%s AND EXISTS (SELECT 1 FROM order_events e "
                "WHERE e.strategy=r.strategy AND e.request_id=r.request_id "
                "AND e.status='submitted' AND e.order_id IS NOT NULL "
                "AND e.order_id <> 'DRY-RUN') "
                "AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.strategy=r.strategy "
                "AND e.request_id=r.request_id AND e.status = ANY(%s)) ORDER BY r.pos",
                (strategy, sorted(SETTLED - {"refused"})),
            ).fetchall()
            return [Recorded(r[0], r[1], r[2], _events(conn, strategy, r[0])) for r in rows]

    def reprices(self, strategy: str, parent: str) -> list[Recorded]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT request_id, body, source FROM order_requests WHERE strategy=%s "
                "AND body->'action'->>'kind'='reprice' AND body->'action'->>'parent'=%s "
                "ORDER BY pos",
                (strategy, parent),
            ).fetchall()
            return [Recorded(r[0], r[1], r[2], _events(conn, strategy, r[0])) for r in rows]

    def recent(self, strategy: str, limit: int) -> list[Recorded]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT request_id, body, source FROM order_requests WHERE strategy=%s "
                "ORDER BY pos DESC LIMIT %s",
                (strategy, limit),
            ).fetchall()
            return [Recorded(r[0], r[1], r[2], _events(conn, strategy, r[0])) for r in rows]


def _events(conn: psycopg.Connection[Any], strategy: str, request_id: str) -> list[Event]:
    rows = conn.execute(
        "SELECT status, detail, order_id, at FROM order_events "
        "WHERE strategy=%s AND request_id=%s ORDER BY pos",
        (strategy, request_id),
    ).fetchall()
    return [Event(r[0], r[1], r[2], r[3].isoformat()) for r in rows]
