"""Fixed routes out of a remote strategy's network namespace, one Unix socket each.

A remote strategy's host runs in a network namespace of its own with nothing but loopback.
It reaches the venue through the egress proxy (`arb.hosted.egress`, its allowed hosts only),
and the databases through these routes. Each socket leads to exactly one address and port,
chosen by the supervisor from its own configuration (the item store's and the main
database's URLs), never by a manifest or by the process that uses it; what arrives is
relayed byte for byte, so TLS stays end to end.

    python -m arb.hosted.tunnel <socket>=<host>:<port> [...]
"""

from __future__ import annotations

import logging
import os
import socket
import sys
import threading
from dataclasses import dataclass

from arb.hosted.egress import _relay

log = logging.getLogger("arb.hosted.tunnel")
MAX_CONNECTIONS = 32


@dataclass(frozen=True)
class Route:
    path: str
    host: str
    port: int

    @classmethod
    def parse(cls, text: str) -> Route:
        path, sep, target = text.partition("=")
        host, colon, port = target.rpartition(":")
        if not (sep and colon and host and port.isdigit()):
            raise ValueError(f"expected <socket>=<host>:<port>, got {text!r}")
        return cls(path, host.strip("[]"), int(port))

    def arg(self) -> str:
        return f"{self.path}={self.host}:{self.port}"


class Tunnel:
    def __init__(self, route: Route) -> None:
        self._route = route
        self._slots = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def serve(self) -> socket.socket:
        path = self._route.path
        if os.path.exists(path):
            os.unlink(path)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        os.chmod(path, 0o600)
        server.listen(16)
        threading.Thread(target=self._accept, args=(server,), daemon=True).start()
        return server

    def _accept(self, server: socket.socket) -> None:
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, client: socket.socket) -> None:
        with client:
            if not self._slots.acquire(blocking=False):
                log.warning(f"tunnel to {self._route.host}: too many connections")
                return
            try:
                with socket.create_connection(
                    (self._route.host, self._route.port), timeout=10
                ) as upstream:
                    _relay(client, upstream)
            except OSError as e:
                log.warning(f"tunnel to {self._route.host}:{self._route.port}: {e}")
            finally:
                self._slots.release()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    for text in sys.argv[1:]:
        Tunnel(Route.parse(text)).serve()
    threading.Event().wait()


if __name__ == "__main__":
    main()
