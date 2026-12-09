"""One JSON object per line over a Unix socket, bounded so a peer cannot exhaust memory.

Spoken on a strategy's `orders.sock`, whose server is the process that holds the strategy's
gate, router and item key: the warden of a hosted strategy (its code is the client) or the
host of a remote one (the control API is the client).

    {"op": "order", "request": <order request>}  ->  the desk's outcome
    {"op": "status", "request_id": ...}          ->  that order and its events, from receipts
    {"op": "recent"}                             ->  the strategy's latest orders
    {"op": "account"}                            ->  equity, positions and placed opens
"""

from __future__ import annotations

import json
import os
import socket
from typing import Any

MAX_LINE = 64 * 1024
# The desk's own answers to a request; every later event of an order is a signer's receipt.
DECISIONS = frozenset({"submitted", "refused", "canceled"})
# Not an outcome: the item store did not answer, so nothing is known to be placed. The same
# request sent again is safe, because an item is found by its request id before one is written.
RETRY = "retry"


def remote_socket(strategy: str) -> str:
    """Where a remote strategy's host listens for the control API.

    The directory belongs to the uid both run under and nobody else may enter it; hosted
    code, under a uid of its own, also has `/run` hidden from it.
    """
    base = os.environ.get("REMOTE_SOCK_DIR", "/run/sunshine/remote")
    return os.path.join(base, f"{strategy}.sock")


def ask(path: str, message: Any, timeout: float) -> Any:
    """One question on a strategy's socket and its answer; raises OSError or WireError."""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(path)
        lines = Lines(s)
        lines.write(message)
        answer = lines.read()
    if answer is None:
        raise WireError("the connection closed before an answer")
    return answer


class WireError(Exception):
    pass


class Lines:
    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock
        self._buf = b""

    def read(self) -> Any | None:
        """The next object, or None when the peer closed the connection."""
        while b"\n" not in self._buf:
            if len(self._buf) > MAX_LINE:
                raise WireError("line too long")
            chunk = self._sock.recv(65536)
            if not chunk:
                return None
            self._buf += chunk
        line, self._buf = self._buf.split(b"\n", 1)
        if len(line) > MAX_LINE:
            raise WireError("line too long")
        try:
            return json.loads(line)
        except ValueError as e:
            raise WireError("not JSON") from e

    def write(self, value: Any) -> None:
        self._sock.sendall(json.dumps(value, separators=(",", ":")).encode() + b"\n")
