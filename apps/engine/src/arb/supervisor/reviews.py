"""Tells the human on Telegram when an agent asks for a strategy version to be reviewed.

The console stores the request (`enable_requests`) and holds no Telegram token (#72), so the
supervisor reads the new rows and sends one message for each, with a link to the console's
review page when `CONSOLE_URL` is set. How far it has told is a one-row cursor in the main
database, moved before the message is queued: a restart sends nothing twice. Off the order
path: a failure is logged by the caller and the same rows are read again next round.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol

import psycopg

from arb.obs import zh
from arb.supervisor.agents import ManifestStore, stored_manifest

log = logging.getLogger(__name__)

# At most this many messages a round: a burst of requests is spread over a few rounds.
BATCH = 20


@dataclass(frozen=True)
class EnableRequest:
    pos: int
    strategy: str
    manifest: str
    requested_by: str


class ReviewTables(Protocol):
    def after_cursor(self, limit: int) -> list[EnableRequest]:
        """The requests past the cursor, oldest first."""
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
                "SELECT e.pos, e.strategy, e.manifest, e.requested_by FROM enable_requests e "
                "WHERE e.pos > (SELECT pos FROM review_notices) ORDER BY e.pos LIMIT %s",
                (limit,),
            ).fetchall()
        return [EnableRequest(*r) for r in rows]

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
        """Sends one message for each new request; how many it sent."""
        requests = self._tables.after_cursor(BATCH)
        for r in requests:
            text = self._message(r)
            self._tables.advance(r.pos)
            self._send(text)
            log.info(f"review request for {r.strategy} manifest {r.manifest[:12]} sent")
        return len(requests)

    def _message(self, r: EnableRequest) -> str:
        # Shown only, never acted on: a manifest whose hash does not verify is named without
        # its title.
        manifest = stored_manifest(self._manifests, r.manifest)
        title = manifest["title"] if manifest and manifest["id"] == r.strategy else None
        link = None if self._console is None else f"{self._console}/manifest/{r.manifest}"
        return zh.review_requested(r.strategy, title, r.requested_by, link)
