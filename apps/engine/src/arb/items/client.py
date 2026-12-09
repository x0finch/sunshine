"""The engine's side of the item store: it appends signed items and reads receipts.

The signing machine trusts nothing here it cannot verify, and neither does the engine: every
receipt is checked against the signer's public key and the head remembered in the main
database, which whoever edits the item store cannot reach.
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


def decimal_text(value: Decimal) -> str:
    """The contract form: no exponent, no trailing zeros."""
    if value < 0:
        raise ValueError(f"negative decimal {value}")
    text = format(value.normalize(), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def timestamp(at: datetime) -> str:
    return at.astimezone(UTC).replace(microsecond=0).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(slots=True)
class ItemState:
    """What the receipts say about one item."""

    status: str | None = None
    filled: str = "0"
    avg_price: str | None = None
    detail: str | None = None
    statuses: list[str] = field(default_factory=list)


class ItemNotVerified(Exception):
    """A row in the item store under one of our ids is not the item this strategy signed."""


class ItemTables(Protocol):
    def max_nonce(self, strategy: str) -> int | None: ...
    def insert_item(self, sealed: Mapping[str, Any], strategy: str, nonce: int) -> None: ...
    def item(self, item_id: str) -> dict[str, Any] | None: ...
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
        with psycopg.connect(self._items) as conn:
            conn.execute(
                "INSERT INTO items (id, strategy, nonce, body, signature) VALUES (%s,%s,%s,%s,%s)",
                (sealed["id"], strategy, nonce, json.dumps(sealed["body"]), sealed["signature"]),
            )

    def item(self, item_id: str) -> dict[str, Any] | None:
        with psycopg.connect(self._items) as conn:
            row = conn.execute(
                "SELECT id, body, signature FROM items WHERE id = %s", (item_id,)
            ).fetchone()
        return None if row is None else {"id": row[0], "body": row[1], "signature": row[2]}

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
        last = tables.max_nonce(strategy)
        self._next_nonce = 0 if last is None else last + 1
        self._before_write: Callable[[str], None] | None = None

    def before_write(self, hook: Callable[[str], None]) -> None:
        """Call `hook` with each item's id after it is signed and before it is written.

        Whoever must know after a crash whether an item was written keeps the id first: the
        id is the hash of the body, so it names that item and no other. If the hook raises,
        the item is not written.
        """
        self._before_write = hook

    def written(self, item_id: str) -> dict[str, Any] | None:
        """The action of an item this strategy wrote, or None when the store does not hold it.

        Raises when the store cannot be read, or holds under that id something this
        strategy's key did not sign.
        """
        row = self._tables.item(item_id)
        if row is None:
            return None
        if row["id"] != item_id or not verify(row, self._key.public_key()):
            raise ItemNotVerified(f"item {item_id[:12]} in the item store does not verify")
        return dict(row["body"]["action"])

    def submit(self, action: Mapping[str, Any]) -> str:
        nonce = self._next_nonce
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
            body["slot"] = self._slot
        sealed = seal(body, self._key)
        if self._before_write is not None:
            self._before_write(str(sealed["id"]))
        self._tables.insert_item(sealed, self._strategy, nonce)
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
            fill = body.get("fill")
            if fill is not None:
                state.filled, state.avg_price = fill["size"], fill["avg_price"]
        return states
