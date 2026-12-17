"""Tells the human on Telegram when an agent asks for a strategy version to be reviewed.

The console stores the request (`enable_requests`) and holds no Telegram token, so the
supervisor reads the new rows and sends one message for each, with a link to the console's
review page when `CONSOLE_URL` is set. A strategy is named by its newest version's title and
each version by its number in the order they were submitted; when a newer version closes one
still waiting, the human is told they need not look at the older one. How far it has told is
a one-row cursor in the main database, moved before the message is queued: a restart sends
nothing twice. Off the order path: a failure is logged by the caller and the same rows are
read again next round.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

import psycopg

from arb.obs import zh
from arb.supervisor.agents import ManifestStore, stored_manifest, stored_source, version_of

log = logging.getLogger(__name__)

# At most this many messages a round: a burst of requests is spread over a few rounds.
BATCH = 20


@dataclass(frozen=True)
class EnableRequest:
    pos: int
    strategy: str
    manifest: str
    requested_by: str
    # The name a human gave the agent on the console, written there beside the request.
    requester_name: str | None = None


class ReviewTables(Protocol):
    def after_cursor(self, limit: int) -> list[EnableRequest]:
        """The requests past the cursor, oldest first."""
        ...

    def previous(self, strategy: str, pos: int) -> str | None:
        """The manifest the strategy's request before `pos` named; None for its first."""
        ...

    def approved(self, strategy: str) -> str | None:
        """The manifest last approved for the strategy; None before any was."""
        ...

    def advance(self, pos: int) -> None:
        """Moves the cursor to `pos`; never back."""
        ...


class PgReviewTables:
    """`enable_requests` and `review_notices` in the main database, as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def after_cursor(self, limit: int) -> list[EnableRequest]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT e.pos, e.strategy, e.manifest, e.requested_by, e.requester_name "
                "FROM enable_requests e "
                "WHERE e.pos > (SELECT pos FROM review_notices) ORDER BY e.pos LIMIT %s",
                (limit,),
            ).fetchall()
        return [EnableRequest(*r) for r in rows]

    def previous(self, strategy: str, pos: int) -> str | None:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT manifest FROM enable_requests WHERE strategy = %s AND pos < %s "
                "ORDER BY pos DESC LIMIT 1",
                (strategy, pos),
            ).fetchone()
        return None if r is None else str(r[0])

    def approved(self, strategy: str) -> str | None:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT approved_hash FROM strategies WHERE id = %s", (strategy,)
            ).fetchone()
        return None if r is None or r[0] is None else str(r[0])

    def advance(self, pos: int) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE review_notices SET pos = %s, updated_at = now() WHERE pos < %s",
                (pos, pos),
            )


def console_url(value: str | None) -> str | None:
    """The console's base URL from `CONSOLE_URL`, or None when unset or not an http(s) URL."""
    if not value:
        return None
    url = value.strip().rstrip("/")
    return url if url.startswith(("https://", "http://")) else None


class ReviewNotices:
    def __init__(
        self,
        tables: ReviewTables,
        manifests: ManifestStore,
        console: str | None,
        send: Callable[[str], None],
    ) -> None:
        self._tables = tables
        self._manifests = manifests
        self._console = console
        self._send = send

    def tick(self) -> int:
        """Sends the messages for each new request; how many requests it read."""
        requests = self._tables.after_cursor(BATCH)
        for r in requests:
            texts = self._messages(r)
            self._tables.advance(r.pos)
            for text in texts:
                self._send(text)
            log.info(f"review request for {r.strategy} manifest {r.manifest[:12]} told")
        return len(requests)

    def _name(self, strategy: str, order: list[str]) -> str:
        # Shown only, never acted on: a newest manifest whose hash does not verify leaves the
        # strategy named by its id.
        newest = (
            stored_manifest(self._manifests, order[-1]) or stored_source(self._manifests, order[-1])
            if order
            else None
        )
        return newest["title"] if newest and newest["id"] == strategy else strategy

    def _messages(self, r: EnableRequest) -> list[str]:
        order = self._manifests.versions(r.strategy)
        name = self._name(r.strategy, order)
        numbers = version_of(self._manifests, r.strategy, r.manifest)
        if numbers is not None and numbers[0] != numbers[1]:
            # A version a newer one closed already cannot be enabled: nothing to look at.
            return []
        version = None if numbers is None else numbers[0]
        texts = []
        before = self._tables.previous(r.strategy, r.pos)
        closed = None if before is None else version_of(self._manifests, r.strategy, before)
        if (
            version is not None
            and closed is not None
            and closed[0] < version
            and before != self._tables.approved(r.strategy)
        ):
            texts.append(zh.version_overtaken(name, closed[0], version))
        link = None if self._console is None else f"{self._console}/manifest/{r.manifest}"
        texts.append(zh.review_requested(name, version, r.requested_by, r.requester_name, link))
        return texts
