"""The hosted code's end of `orders.sock`: order requests to its warden, and what became of them.

Runs inside the confinement, on the node's event loop. It holds no authority: every message
is a question the warden answers after its own checks. One question at a time, in order.

    {"op": "order", "request": <order request>}  ->  the desk's outcome
    {"op": "status", "request_id": ...}          ->  that order's events: the desk's answer,
                                                     then the signer's receipts
    {"op": "account"}                            ->  equity and positions, as the warden reads
                                                     them with the read-only key
    {"op": "book"}                               ->  the strategy's orders still working, for
                                                     the node to know them again after a restart
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from decimal import Decimal
from typing import Any

from sunshine.wire import MAX_LINE

ANSWER_SECS = 30.0


class LinkDown(Exception):
    """No answer from the warden: whether it acted on the message is not known."""


def decimal_text(value: object) -> str:
    """A number as the contracts write it: plain digits, no exponent, no trailing zeros."""
    return format(Decimal(str(value)).normalize(), "f")


def open_action(instrument: str, side: str, size: object, price: object) -> dict[str, Any]:
    order = {
        "instrument": instrument,
        "side": side,
        "size": decimal_text(size),
        "price": decimal_text(price),
    }
    return {"kind": "open", "order": order}


def close_action(instrument: str, size: object, price: object, side: str = "buy") -> dict[str, Any]:
    return {**open_action(instrument, side, size, price), "kind": "close"}


def reprice_action(parent: str, price: object) -> dict[str, Any]:
    return {"kind": "reprice", "parent": parent, "price": decimal_text(price)}


def cancel_action(parent: str) -> dict[str, Any]:
    return {"kind": "cancel", "parent": parent}


class WardenLink:
    def __init__(self, path: str, strategy: str, answer_secs: float = ANSWER_SECS) -> None:
        self._path = path
        self._strategy = strategy
        self._answer_secs = answer_secs
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._turn: asyncio.Lock | None = None

    async def _ask(self, message: dict[str, Any]) -> dict[str, Any]:
        if self._turn is None:
            # Made on first use: a lock belongs to the loop that is running by then.
            self._turn = asyncio.Lock()
        async with self._turn:
            try:
                async with asyncio.timeout(self._answer_secs):
                    if self._writer is None:
                        self._reader, self._writer = await asyncio.open_unix_connection(
                            self._path, limit=MAX_LINE
                        )
                    assert self._reader is not None
                    self._writer.write(json.dumps(message, separators=(",", ":")).encode() + b"\n")
                    await self._writer.drain()
                    line = await self._reader.readline()
            except (OSError, TimeoutError, ValueError) as e:
                # A late answer on this connection would be read as the next one's.
                await self.close()
                raise LinkDown(f"{type(e).__name__}: {e}") from e
            if not line.endswith(b"\n"):
                await self.close()
                raise LinkDown("the warden closed the connection")
        try:
            answer = json.loads(line)
        except ValueError as e:
            raise LinkDown("the warden's answer is not JSON") from e
        if not isinstance(answer, dict):
            raise LinkDown("the warden's answer is not an object")
        return answer

    async def order(self, request_id: str, action: dict[str, Any]) -> dict[str, Any]:
        """Hand an order request to the warden; the same `request_id` is never placed twice."""
        request = {
            "version": 2,
            "type": "order_request",
            "strategy": self._strategy,
            "request_id": request_id,
            "action": action,
        }
        return await self._ask({"op": "order", "request": request})

    async def status(self, request_id: str) -> list[dict[str, Any]]:
        answer = await self._ask({"op": "status", "request_id": request_id})
        events = answer.get("events")
        return events if isinstance(events, list) else []

    async def account(self, currency: str | None = None) -> dict[str, Any]:
        """Equity in `currency` (the warden's own choice when None) and every position."""
        message = {"op": "account"} if currency is None else {"op": "account", "currency": currency}
        return await self._ask(message)

    async def book(self) -> list[dict[str, Any]]:
        orders = (await self._ask({"op": "book"})).get("orders")
        if not isinstance(orders, list):
            raise LinkDown("the warden could not read the strategy's orders")
        return orders

    async def close(self) -> None:
        writer, self._reader, self._writer = self._writer, None, None
        if writer is not None:
            writer.close()
            with contextlib.suppress(OSError, asyncio.CancelledError):
                await writer.wait_closed()
