"""Inside the confinement: a loopback port that is the egress proxy's Unix socket.

The framework's venue adapters, and ordinary HTTP clients, take a proxy as a TCP address
only (`proxy_url`, `HTTPS_PROXY`); the hosted process's one way out is a Unix socket. This
relays every connection made to 127.0.0.1 on its port to that socket, byte for byte.

It holds no authority and decides nothing: the proxy outside the confinement still opens a
tunnel only to a manifest host on port 443. The loopback it listens on exists only in the
strategy's own network namespace, so nothing but the strategy's processes can reach it.

One thread serves every connection, so tunnels do not count against the process limit.
"""

from __future__ import annotations

import contextlib
import selectors
import socket
import threading

BUFFER = 65536
# A peer that takes nothing for this long loses its connection instead of stalling the rest.
SEND_SECS = 20.0


class Relay:
    def __init__(self, egress_path: str) -> None:
        self._egress_path = egress_path
        self._selector = selectors.DefaultSelector()
        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._peers: dict[socket.socket, socket.socket] = {}

    def start(self) -> int:
        """Listen on a free loopback port and serve in the background; returns the port."""
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(32)
        self._selector.register(self._server, selectors.EVENT_READ)
        threading.Thread(target=self._serve, name="egress-relay", daemon=True).start()
        port: int = self._server.getsockname()[1]
        return port

    def close(self) -> None:
        with contextlib.suppress(OSError):
            self._server.close()

    def _serve(self) -> None:
        while True:
            try:
                ready = self._selector.select()
            except OSError:
                return
            for key, _ in ready:
                sock = key.fileobj
                assert isinstance(sock, socket.socket)
                if sock is self._server:
                    self._accept()
                elif sock in self._peers:
                    self._forward(sock)

    def _accept(self) -> None:
        try:
            client, _ = self._server.accept()
        except OSError:
            return
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            upstream.connect(self._egress_path)
        except OSError:
            client.close()
            upstream.close()
            return
        for a, b in ((client, upstream), (upstream, client)):
            a.settimeout(SEND_SECS)
            self._peers[a] = b
            self._selector.register(a, selectors.EVENT_READ)

    def _forward(self, source: socket.socket) -> None:
        target = self._peers[source]
        try:
            data = source.recv(BUFFER)
            if data:
                target.sendall(data)
                return
        except OSError:
            pass
        for s in (source, target):
            self._peers.pop(s, None)
            with contextlib.suppress(KeyError, ValueError, OSError):
                self._selector.unregister(s)
            s.close()
