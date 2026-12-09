"""One JSON object per line over a Unix socket, bounded so a peer cannot exhaust memory."""

from __future__ import annotations

import json
import socket
from typing import Any

MAX_LINE = 64 * 1024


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
