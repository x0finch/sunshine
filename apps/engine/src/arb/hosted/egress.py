"""The one way out of a hosted strategy's process: an HTTPS CONNECT proxy, default deny.

It listens on a Unix socket in the strategy's directory, the only socket of its kind the
hosted process can reach (its network namespace has no interface). A tunnel is opened only
to a host the supervisor names (the venue's, and those the approved manifest declares), by
name, on port 443. An address literal, any other
port, any other name, and a name that resolves to an address that is not public (loopback,
private, link-local: the machine's own services and the private network) are refused. The
proxy does the DNS lookup, so the hosted process has no DNS of its own. It only relays bytes;
TLS runs end to end between the strategy and the host.

Run by the supervisor as an unprivileged child, one per hosted strategy:
    python -m arb.hosted.egress <socket path> <allowed hosts, comma separated>
"""

from __future__ import annotations

import contextlib
import ipaddress
import logging
import os
import re
import select
import socket
import sys
import threading
from collections.abc import Callable, Iterable
from pathlib import Path

from arb.rehearsal import refuse_outside_rehearsal

log = logging.getLogger("arb.hosted.egress")

PORT = 443
MAX_HEADER = 8 * 1024
MAX_TUNNELS = 32
IDLE_SECS = 300.0
HOST = re.compile(
    r"^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$"
)

Resolve = Callable[[str], list[str]]
Connect = Callable[[str, int], socket.socket]


def check_request(head: str, allowed: Iterable[str]) -> tuple[str, int] | str:
    """The host and port a CONNECT request may reach, or why it may not."""
    first = head.split("\r\n", 1)[0]
    parts = first.split(" ")
    if len(parts) != 3 or parts[0] != "CONNECT" or not parts[2].startswith("HTTP/1."):
        return "only CONNECT is served"
    authority = parts[1]
    if authority.startswith("["):
        return "address literals are refused"
    host, sep, port = authority.rpartition(":")
    if not sep or not port.isdigit():
        return "a port is required"
    if int(port) != PORT:
        return f"port {port} is refused; only {PORT}"
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        return "address literals are refused"
    if not HOST.match(host):
        return "not a host name"
    if host not in set(allowed):
        return f"{host} is not in the manifest's hosts"
    return host, int(port)


def public_addresses(addresses: Iterable[str]) -> list[str]:
    out = []
    for a in addresses:
        try:
            ip = ipaddress.ip_address(a.split("%", 1)[0])
        except ValueError:
            continue
        if ip.is_global and not _embeds_ipv4(ip):
            out.append(a)
    return out


# NAT64 (RFC 6052, RFC 8215): an IPv6 address a gateway turns into the IPv4 address in its
# last 32 bits, which may be a private one. `is_global` is true for the first prefix.
_NAT64 = (ipaddress.ip_network("64:ff9b::/96"), ipaddress.ip_network("64:ff9b:1::/48"))


def _embeds_ipv4(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return ip.version == 6 and any(ip in net for net in _NAT64)


def _resolve(host: str) -> list[str]:
    infos = socket.getaddrinfo(host, PORT, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


def _connect(address: str, port: int) -> socket.socket:
    return socket.create_connection((address, port), timeout=10)


class Egress:
    def __init__(
        self,
        allowed: Iterable[str],
        resolve: Resolve = _resolve,
        connect: Connect = _connect,
    ) -> None:
        self._allowed = frozenset(allowed)
        self._resolve = resolve
        self._connect = connect
        self._slots = threading.BoundedSemaphore(MAX_TUNNELS)

    def serve(self, path: str) -> socket.socket:
        if os.path.exists(path):
            os.unlink(path)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        # The hosted uid is the directory's group: it may connect, nobody else.
        os.chmod(path, 0o660)
        server.listen(16)
        threading.Thread(target=self._accept, args=(server,), daemon=True).start()
        return server

    def _accept(self, server: socket.socket) -> None:
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(conn,), daemon=True).start()

    def handle(self, client: socket.socket) -> None:
        if not self._slots.acquire(blocking=False):
            self._refuse(client, "too many tunnels")
            return
        try:
            self._tunnel(client)
        finally:
            self._slots.release()
            client.close()

    def _refuse(self, client: socket.socket, reason: str) -> None:
        log.warning(f"egress refused: {reason}")
        with contextlib.suppress(OSError):
            client.sendall(f"HTTP/1.1 403 Forbidden\r\nX-Reason: {reason}\r\n\r\n".encode())

    def _tunnel(self, client: socket.socket) -> None:
        client.settimeout(10)
        head = b""
        try:
            while b"\r\n\r\n" not in head:
                chunk = client.recv(1024)
                if not chunk:
                    return
                head += chunk
                if len(head) > MAX_HEADER:
                    self._refuse(client, "header too long")
                    return
        except OSError:
            return
        target = check_request(head.split(b"\r\n\r\n", 1)[0].decode("latin-1"), self._allowed)
        if isinstance(target, str):
            self._refuse(client, target)
            return
        host, port = target
        try:
            addresses = public_addresses(self._resolve(host))
        except OSError as e:
            self._refuse(client, f"{host} did not resolve: {e}")
            return
        if not addresses:
            self._refuse(client, f"{host} resolves to no public address")
            return
        try:
            upstream = self._connect(addresses[0], port)
        except OSError as e:
            self._refuse(client, f"{host} did not answer: {e}")
            return
        log.info(f"egress tunnel to {host}")
        rest = head.split(b"\r\n\r\n", 1)[1]
        with upstream:
            client.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            if rest:
                upstream.sendall(rest)
            _relay(client, upstream)


def _relay(a: socket.socket, b: socket.socket) -> None:
    a.setblocking(True)
    b.setblocking(True)
    peers = {a: b, b: a}
    while True:
        ready, _, _ = select.select(list(peers), [], [], IDLE_SECS)
        if not ready:
            return
        for s in ready:
            try:
                data = s.recv(65536)
            except OSError:
                return
            if not data:
                return
            try:
                peers[s].sendall(data)
            except OSError:
                return


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    path, hosts = sys.argv[1], sys.argv[2]
    if sys.argv[3:4] == ["--stand-in"]:
        egress = stand_in(allowed_hosts(hosts), Path(sys.argv[4]))
    else:
        egress = Egress(allowed_hosts(hosts))
    egress.serve(path)
    threading.Event().wait()


def allowed_hosts(argument: str) -> list[str]:
    return [h for h in argument.split(",") if h]


def stand_in(allowed: Iterable[str], ca_path: Path) -> Egress:
    """A local rehearsal's proxy: the venue's hosts lead to a stand-in, never to OKX.

    The proxy's own checks still run (allowed names, port 443, public addresses); only what
    answers behind the venue's names differs. A live supervisor never starts this.
    """
    refusal = refuse_outside_rehearsal(os.environ, "a stand-in venue")
    if refusal is not None:
        raise SystemExit(refusal)
    from datetime import UTC, datetime

    from arb.hosted import fake_okx

    now = datetime.now(UTC)
    options = fake_okx.rehearsal_options(now)
    okx = fake_okx.FakeOkx(
        options,
        index=fake_okx.rehearsal_index(now.date()),
        deltas={o: fake_okx.REHEARSAL_DELTAS[o.split("-")[3]] for o in options},
    )
    ca_path.write_bytes(okx.ca_pem)
    os.chmod(ca_path, 0o644)
    return Egress(allowed, okx.resolve, okx.connect)


if __name__ == "__main__":
    main()
