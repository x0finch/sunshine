"""The platform's interface for a hosted strategy: the one package of the service its code sees.

A hosted strategy is a NautilusTrader strategy; its lifecycle is the framework's own
callbacks (`on_start`, `on_stop`). It may extend the platform with commands a human presses,
and report itself with `report()` (`sunshine.commands`, contracts/schemas/report.schema.json);
pause, resume and close are commands every strategy inherits. Beside its orders, which leave
through its node's execution client, its warden offers it these, each asked over its own
socket and answered after the warden's own checks:

- `recall` and `remember`: its own storage across restarts, its rows only;
- `notify`: a short text for the human, rate-limited and length-capped, shown as coming from
  the strategy's code, never as one of the platform's alerts;
- `account` and `items`: the subaccount as the warden read it from the venue just now, and
  the strategy's latest orders with the signing machine's receipts.

Inside the strategy's confinement nothing else of the service is on disk
(`arb.supervisor.sandbox`): the code may import NautilusTrader, the standard library, the
installed libraries, this package and its own bundle. The rest of this package is the runner
that starts the strategy's node and speaks to its warden.

A data source is hosted code that only reads and reports (`sunshine.source`): a plain class
with `read()`, run without a node. It uses `recall`, `remember`, `notify` and `account` (when
it was enabled with a read-only key) as a strategy does, and has no orders, so no `items`.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sunshine.wire import ask

__all__ = [
    "INTERFACE_VERSION",
    "MAX_TEXT",
    "Market",
    "MemoryUnavailable",
    "VenueUnread",
    "account",
    "items",
    "notify",
    "recall",
    "remember",
]

# What this package offers hosted code. An entry class may state the version it was written
# for as its own `INTERFACE_VERSION`; it does not start under an older interface. 3 added the
# data source (`sunshine.source`).
INTERFACE_VERSION = 3


@dataclass(frozen=True)
class Market:
    """What a strategy trades, declared as its class's `MARKET`.

    Its node loads these instruments, its account is read in `currency`, and each of its
    orders opens unless it is reduce-only, which closes: on either side.

    A strategy that declares none is one written before this declaration: its node loads the
    options and the perpetual of the platform's first family, and its sells open and its buys
    close.
    """

    # The venue's instrument types (`OPTION`, `SWAP`, `FUTURES`, `SPOT`) and the families of
    # them to load (`ETH-USDT`).
    instrument_types: Sequence[str]
    families: Sequence[str]
    currency: str


# The longest notice the warden takes.
MAX_TEXT = 1000
ANSWER_SECS = 5.0


def _socket() -> str:
    return str(Path(os.environ.get("HOSTED_SANDBOX", "/sandbox")) / "sock" / "orders.sock")


def _ask(message: dict[str, Any]) -> dict[str, Any]:
    answer = ask(_socket(), message, ANSWER_SECS)
    if not isinstance(answer, dict):
        raise RuntimeError("平台的应答格式不对")
    return answer


def _why(answer: dict[str, Any], otherwise: str = "平台没有照办") -> str:
    """Why the warden did not do what was asked, in words a strategy can pass on to the human."""
    if answer.get("detail"):
        return str(answer["detail"])
    return f"平台出错（{answer['error']}）" if answer.get("error") else otherwise


class MemoryUnavailable(Exception):
    """The strategy's memory cannot be read now: do not act as if it said nothing."""


def recall(key: str) -> str | None:
    """What this strategy remembered under `key`, or None; raises when it cannot be told."""
    answer = _ask({"op": "state", "key": key})
    if "error" in answer or answer.get("status") == "refused":
        raise MemoryUnavailable(_why(answer))
    value = answer.get("value")
    return value if isinstance(value, str) else None


def remember(key: str, value: str | None) -> None:
    """Keep `value` under `key` across restarts (None forgets it); raises when not kept."""
    answer = _ask({"op": "state", "key": key, "value": value})
    if not answer.get("stored"):
        raise MemoryUnavailable(_why(answer))


def notify(text: str) -> bool:
    """Send the human a short text, marked as this strategy's; False when refused."""
    return bool(_ask({"op": "notify", "text": text}).get("sent"))


class VenueUnread(Exception):
    """The warden could not read the venue's account just now: nothing is known of it."""


def account(currency: str | None = None) -> dict[str, Any]:
    """The subaccount's equity (in `currency`; the platform's first family's coin when None)
    and every position, as the warden read them from the venue just now; raises VenueUnread
    when that read failed, so an empty list always means flat."""
    answer = _ask(
        {"op": "account"} if currency is None else {"op": "account", "currency": currency}
    )
    if "error" in answer or answer.get("detail") or not isinstance(answer.get("positions"), list):
        raise VenueUnread(_why(answer, "应答里没有持仓"))
    return answer


def items() -> dict[str, dict[str, Any]]:
    """This strategy's latest items by id, each with its receipts as its warden reads them
    (the `recent` call); raises when the warden does not answer."""
    orders = _ask({"op": "recent"}).get("orders")
    if not isinstance(orders, list):
        raise RuntimeError("平台应答里的订单不是列表")
    return {str(o["order_id"]): o for o in orders if isinstance(o, dict) and "order_id" in o}
