"""The engine's side of the item store: it appends signed items and reads receipts.

The signing machine trusts nothing here it cannot verify, and neither does the engine: every
receipt is checked against the signer's public key and the head remembered in the main
database, which whoever edits the item store cannot reach.

An item is the one record of an order. A version 2 item carries the request id of the
request it answers, and the item store takes one item per strategy and request id: whoever
must not place a request twice looks the item up by that id (`ItemClient.find`) and writes
only when there is none.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Protocol

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from arb.items.codec import ChainHead, seal, verify, verify_chain

FINAL = frozenset({"filled", "canceled", "rejected", "expired", "voided"})
# The item store's unique index over (strategy, request_id), apps/signer/src/store/schema.ts.
REQUEST_ID_INDEX = "items_strategy_request_id"


def decimal_text(value: Decimal) -> str:
    """The contract form: no exponent, no trailing zeros."""
    if value < 0:
        raise ValueError(f"negative decimal {value}")
    text = format(value.normalize(), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def timestamp(at: datetime) -> str:
    return at.astimezone(UTC).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True, slots=True)
class Step:
    """One receipt of an item: what the signing machine did, and when."""

    status: str
    at: str
    detail: str = ""


@dataclass(slots=True)
class ItemState:
    """What the receipts say about one item."""

    status: str | None = None
    filled: str = "0"
    avg_price: str | None = None
    detail: str | None = None
    statuses: list[str] = field(default_factory=list)
    steps: list[Step] = field(default_factory=list)

    def never_placed(self) -> bool:
        """The signing machine finished with the item without sending it to the venue."""
        return self.status in ("rejected", "voided", "expired") and "sent" not in self.statuses


@dataclass(frozen=True, slots=True)
class Written:
    """An item this strategy signed, as the item store holds it."""

    id: str
    request_id: str | None
    action: dict[str, Any]
    submitted_at: str = ""


class ItemNotVerified(Exception):
    """A row the item store returned as this strategy's item is not one it signed."""


class DuplicateRequest(Exception):
    """The item store already holds an item of this strategy with this request id."""


class ItemTables(Protocol):
    """Rows are `{"id", "body", "signature", "submitted_at"}`."""

    def max_nonce(self, strategy: str) -> int | None: ...
    def insert_item(self, sealed: Mapping[str, Any], strategy: str, nonce: int) -> None:
        """Raises DuplicateRequest when the strategy already has an item with the request id."""

    def item(self, item_id: str) -> dict[str, Any] | None: ...
    def by_request(self, strategy: str, request_id: str) -> dict[str, Any] | None: ...
    def recent(self, strategy: str, limit: int, kind: str | None) -> list[dict[str, Any]]:
        """The strategy's latest items that carry a request id, newest first."""

    def history(self, strategy: str, limit: int, kind: str | None) -> list[dict[str, Any]]:
        """The strategy's latest items, version 1 ones too, newest first."""

    def replacing(self, strategy: str, parent: str) -> list[dict[str, Any]]:
        """The strategy's reprice items naming `parent`, oldest first."""

    def receipts(self) -> list[dict[str, Any]]: ...
    def known_head(self) -> ChainHead | None: ...
    def remember_head(self, head: ChainHead) -> None: ...


class PgItemTables:
    """Item store through the engine's account; the head copy lives in the main database."""

    def __init__(self, item_store_dsn: str, main_dsn: str | None) -> None:
        self._items = item_store_dsn
        self._main = main_dsn

    def max_nonce(self, strategy: str) -> int | None:
        with psycopg.connect(self._items) as conn:
            row = conn.execute(
                "SELECT max(nonce) FROM items WHERE strategy = %s", (strategy,)
            ).fetchone()
        return None if row is None or row[0] is None else int(row[0])

    def insert_item(self, sealed: Mapping[str, Any], strategy: str, nonce: int) -> None:
        try:
            with psycopg.connect(self._items) as conn:
                conn.execute(
                    "INSERT INTO items (id, strategy, nonce, body, signature) "
                    "VALUES (%s,%s,%s,%s,%s)",
                    (
                        sealed["id"],
                        strategy,
                        nonce,
                        json.dumps(sealed["body"]),
                        sealed["signature"],
                    ),
                )
        except psycopg.errors.UniqueViolation as e:
            if e.diag.constraint_name == REQUEST_ID_INDEX:
                raise DuplicateRequest(sealed["body"].get("request_id")) from e
            raise

    def _rows(self, where: str, params: tuple[Any, ...]) -> list[dict[str, Any]]:
        with psycopg.connect(self._items) as conn:
            rows = conn.execute(
                f"SELECT id, body, signature, submitted_at FROM items WHERE {where}", params
            ).fetchall()
        return [
            {"id": r[0], "body": r[1], "signature": r[2], "submitted_at": timestamp(r[3])}
            for r in rows
        ]

    def item(self, item_id: str) -> dict[str, Any] | None:
        rows = self._rows("id = %s", (item_id,))
        return rows[0] if rows else None

    def by_request(self, strategy: str, request_id: str) -> dict[str, Any] | None:
        rows = self._rows("strategy = %s AND request_id = %s", (strategy, request_id))
        return rows[0] if rows else None

    def recent(self, strategy: str, limit: int, kind: str | None) -> list[dict[str, Any]]:
        return self._rows(
            "strategy = %s AND request_id IS NOT NULL "
            "AND (%s::text IS NULL OR body->'action'->>'kind' = %s) ORDER BY pos DESC LIMIT %s",
            (strategy, kind, kind, limit),
        )

    def history(self, strategy: str, limit: int, kind: str | None) -> list[dict[str, Any]]:
        return self._rows(
            "strategy = %s AND (%s::text IS NULL OR body->'action'->>'kind' = %s) "
            "ORDER BY pos DESC LIMIT %s",
            (strategy, kind, kind, limit),
        )

    def replacing(self, strategy: str, parent: str) -> list[dict[str, Any]]:
        return self._rows(
            "strategy = %s AND body->'action'->>'kind' = 'reprice' "
            "AND body->'action'->>'parent' = %s ORDER BY pos",
            (strategy, parent),
        )

    def receipts(self) -> list[dict[str, Any]]:
        with psycopg.connect(self._items) as conn:
            rows = conn.execute("SELECT id, body, signature FROM receipts ORDER BY seq").fetchall()
        return [{"id": r[0], "body": r[1], "signature": r[2]} for r in rows]

    def known_head(self) -> ChainHead | None:
        if self._main is None:
            return None
        with psycopg.connect(self._main) as conn:
            row = conn.execute("SELECT seq, id FROM receipt_head").fetchone()
        return None if row is None else ChainHead(int(row[0]), row[1])

    def remember_head(self, head: ChainHead) -> None:
        if self._main is None:
            return
        # Several strategy processes share the head; it only ever moves forward.
        with psycopg.connect(self._main) as conn:
            conn.execute(
                "INSERT INTO receipt_head (singleton, seq, id) VALUES (true, %s, %s) "
                "ON CONFLICT (singleton) DO UPDATE SET seq = EXCLUDED.seq, id = EXCLUDED.id, "
                "updated_at = now() WHERE receipt_head.seq < EXCLUDED.seq",
                (head.seq, head.id),
            )


class ItemClient:
    """Submits one strategy's items and reads what the signing machine did with them."""

    def __init__(
        self,
        tables: ItemTables,
        strategy: str,
        key: Ed25519PrivateKey,
        receipt_key: Ed25519PublicKey,
        env: str,
        subaccount: str,
        ttl: timedelta = timedelta(minutes=15),
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
        slot: str | None = None,
    ) -> None:
        self._tables = tables
        self._strategy = strategy
        self._key = key
        self._receipt_key = receipt_key
        self._env = env
        self._subaccount = subaccount
        self._ttl = ttl
        self._now = now
        # A strategy registered by a manifest signs version 2 items naming its trade slot.
        self._slot = slot
        # Read again from the store before the next item whenever a write's fate is unknown.
        self._next_nonce: int | None = None
        self._read_nonce()

    def _read_nonce(self) -> int:
        last = self._tables.max_nonce(self._strategy)
        self._next_nonce = 0 if last is None else last + 1
        return self._next_nonce

    def _own(self, row: Mapping[str, Any]) -> Written:
        """`row` as this strategy's item; raises unless its own key signed exactly that."""
        body = row.get("body")
        if (
            not isinstance(body, dict)
            or body.get("strategy") != self._strategy
            or not verify(row, self._key.public_key())
        ):
            raise ItemNotVerified(
                f"item {str(row.get('id'))[:12]} in the item store does not verify"
            )
        return Written(
            str(row["id"]),
            body.get("request_id"),
            dict(body["action"]),
            row.get("submitted_at", ""),
        )

    def find(self, request_id: str) -> Written | None:
        """The item this strategy wrote for `request_id`, or None when it wrote none.

        Raises when the store cannot be read, or holds under that request id something this
        strategy's key did not sign.
        """
        row = self._tables.by_request(self._strategy, request_id)
        if row is None:
            return None
        written = self._own(row)
        if written.request_id != request_id:
            raise ItemNotVerified(f"item {written.id[:12]} answers another request")
        return written

    def recent(self, limit: int, kind: str | None = None) -> list[Written]:
        """This strategy's latest items that answer a request, newest first."""
        return [self._own(r) for r in self._tables.recent(self._strategy, limit, kind)]

    def history(self, limit: int, kind: str | None = None) -> list[Written]:
        """This strategy's latest items, newest first, with those signed before request ids
        (version 1, as the built-in strategy's present path writes them)."""
        return [self._own(r) for r in self._tables.history(self._strategy, limit, kind)]

    def replacing(self, parent: str) -> list[Written]:
        """This strategy's reprices of the order `parent`, oldest first."""
        return [self._own(r) for r in self._tables.replacing(self._strategy, parent)]

    def submit(self, action: Mapping[str, Any], request_id: str | None = None) -> str:
        """Sign and write one item; raises DuplicateRequest when `request_id` has one already."""
        if self._slot is not None and request_id is None:
            raise ValueError("a version 2 item needs the request id it answers")
        nonce = self._read_nonce() if self._next_nonce is None else self._next_nonce
        body: dict[str, Any] = {
            "version": 1 if self._slot is None else 2,
            "type": "item",
            "strategy": self._strategy,
            "nonce": nonce,
            "expires_at": timestamp(self._now() + self._ttl),
            "env": self._env,
            "subaccount": self._subaccount,
            "action": dict(action),
        }
        if self._slot is not None:
            # Version 1 has no such field: a strategy registered that way keeps none.
            body["slot"] = self._slot
            body["request_id"] = request_id
        sealed = seal(body, self._key)
        try:
            self._tables.insert_item(sealed, self._strategy, nonce)
        except BaseException:
            # It may have been written all the same (a lost connection): the store says.
            self._next_nonce = None
            raise
        self._next_nonce = nonce + 1
        return str(sealed["id"])

    def states(self) -> dict[str, ItemState]:
        """Every item's state from a verified chain; raises ChainBroken if it does not verify."""
        receipts = self._tables.receipts()
        head = verify_chain(receipts, self._receipt_key, self._tables.known_head())
        if head is not None:
            self._tables.remember_head(head)
        states: dict[str, ItemState] = {}
        for receipt in receipts:
            body = receipt["body"]
            item = body.get("item")
            if item is None:
                continue
            state = states.setdefault(item, ItemState())
            state.status = body["status"]
            state.statuses.append(body["status"])
            state.detail = body.get("detail")
            detail = body.get("detail") or ""
            fill = body.get("fill")
            if fill is not None:
                state.filled, state.avg_price = fill["size"], fill["avg_price"]
                # The cumulative fill, in the form the hosted node's client reads back.
                detail = detail or f"{fill['size']} at {fill['avg_price']}"
            state.steps.append(Step(body["status"], body["ts"], detail))
        return states
