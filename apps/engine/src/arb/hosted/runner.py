"""Runs a hosted strategy's code, inside its confinement (`arb.supervisor.sandbox`).

The code sees its settings and two sockets: orders go to its warden, which runs the gate and
the router and signs the item; HTTPS goes through its egress proxy to the manifest's hosts.
It holds its strategy's read-only key (OKX_API_*) for its own market and account reads, and
nothing else: no item key, no database, no other network.

The bundle's entry is `module:Class`. The class is built with a `Context`; its `on_start()`
runs once and its `on_timer()` every HOSTED_TICK_SECS seconds. An exception ends the process,
and the supervisor restarts it with backoff, halting the strategy if it keeps failing.
"""

from __future__ import annotations

import http.client
import importlib
import json
import os
import socket
import ssl
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from arb.hosted.wire import Lines

SANDBOX = Path(os.environ.get("HOSTED_SANDBOX", "/sandbox"))


class _Tunnelled(http.client.HTTPSConnection):
    """HTTPS to `host` through the egress proxy's Unix socket; TLS is end to end."""

    def __init__(self, host: str, proxy: str, timeout: float) -> None:
        self._tls = ssl.create_default_context()
        super().__init__(host, 443, timeout=timeout, context=self._tls)
        self._proxy = proxy

    def connect(self) -> None:
        raw = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        raw.settimeout(self.timeout)
        raw.connect(self._proxy)
        raw.sendall(f"CONNECT {self.host}:443 HTTP/1.1\r\nHost: {self.host}:443\r\n\r\n".encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = raw.recv(1024)
            if not chunk:
                raise ConnectionError("egress proxy closed the connection")
            head += chunk
        status = head.split(b"\r\n", 1)[0]
        if b" 200 " not in status + b" ":
            raw.close()
            raise PermissionError(f"egress refused {self.host}: {head.decode('latin-1').strip()}")
        self.sock = self._tls.wrap_socket(raw, server_hostname=self.host)


class Context:
    def __init__(self, strategy: str, settings: dict[str, Any], sockets: Path) -> None:
        self.strategy = strategy
        self.settings = settings
        self._orders_path = str(sockets / "orders.sock")
        self._egress_path = str(sockets / "egress.sock")
        self._orders: Lines | None = None

    def submit(
        self, request_id: str, action: dict[str, Any], slot: str | None = None
    ) -> dict[str, Any]:
        """Hand an order request to the warden; returns its outcome.

        `action` is an order request's action (contracts/schemas/order_request.schema.json).
        """
        request: dict[str, Any] = {
            "version": 1,
            "type": "order_request",
            "strategy": self.strategy,
            "request_id": request_id,
            "action": action,
        }
        if slot is not None:
            request["slot"] = slot
        if self._orders is None:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(self._orders_path)
            self._orders = Lines(s)
        self._orders.write({"op": "order", "request": request})
        answer = self._orders.read()
        if not isinstance(answer, dict):
            raise ConnectionError("the warden closed the connection")
        return answer

    def https(
        self,
        method: str,
        url: str,
        headers: dict[str, str] | None = None,
        body: bytes | None = None,
        timeout: float = 10.0,
    ) -> tuple[int, dict[str, str], bytes]:
        parts = urlsplit(url)
        if parts.scheme != "https" or parts.hostname is None or parts.port not in (None, 443):
            raise ValueError("only https:// on port 443")
        conn = _Tunnelled(parts.hostname, self._egress_path, timeout)
        try:
            path = parts.path or "/"
            if parts.query:
                path += f"?{parts.query}"
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            conn.close()

    def log(self, message: str) -> None:
        print(f"{self.strategy}: {message}", flush=True)


def main() -> None:
    strategy = os.environ["ARB_STRATEGY_ID"]
    module_name, _, class_name = os.environ["HOSTED_ENTRY"].partition(":")
    tick = float(os.environ.get("HOSTED_TICK_SECS", "10"))
    settings = json.loads((SANDBOX / "settings.json").read_text())
    # Appended, so the bundle cannot replace a module the runner itself uses.
    sys.path.append(str(SANDBOX / "code"))
    cls = getattr(importlib.import_module(module_name), class_name)
    strategy_object = cls(Context(strategy, settings, SANDBOX / "sock"))
    if hasattr(strategy_object, "on_start"):
        strategy_object.on_start()
    while True:
        time.sleep(tick)
        if hasattr(strategy_object, "on_timer"):
            strategy_object.on_timer()


if __name__ == "__main__":
    main()
