"""A stand-in for OKX's public API, for the self-test and the tests; never part of a service.

A hosted strategy runs in a NautilusTrader node whose OKX data client must connect before the
strategy starts. Where the real venue cannot be used (the self-test in the image, the tests),
this serves the little of OKX V5 that client needs: the instrument list over HTTPS, under a
certificate authority made on the spot, and the public and business WebSockets, which
acknowledge subscriptions and push one quote or index price for each. For the option
seller template run as a hosted strategy it also serves the public REST endpoints that strategy
reads: hourly index candles, the options' tickers, marks and deltas.

The WebSockets are served without TLS (`WS_URL`; port 443 all the same, the only port the
proxy opens). The adapter's WebSocket client accepts only publicly trusted certificates:
at the pinned version it refuses a private authority that the adapter's HTTP client accepts
through SSL_CERT_FILE, and the documentation does not say how to add one.

The egress proxy still does its own checks: the caller gives it this server's `resolve` and
`connect` in place of the venue's public addresses.
"""

from __future__ import annotations

import contextlib
import json
import socket
import ssl
import tempfile
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response
from websockets.sync.server import Server, ServerConnection, serve

HOSTS = ("www.okx.com", "ws.okx.com")
# What the hosted runner is told (HOSTED_OKX_WS_URL) so its streams reach this server.
WS_URL = "ws://ws.okx.com:443"
# The public addresses the proxy is given for the two hosts; `connect` tells them apart.
_HTTP_ADDRESS, _WS_ADDRESS = "8.8.8.8", "8.8.4.4"
FAMILY = "BTC-USD"
INDEX_PRICE = "100000"


def rehearsal_option(today: datetime, strike: str = "100000") -> str:
    """The option the remote agent strategy trades in the local rehearsal.

    `ops/rehearsal/fake-okx.mjs` lists the same ones (`rehearsal_options`): puts that expire
    14 days from `today`.
    """
    return f"{FAMILY}-{(today + timedelta(days=14)):%y%m%d}-{strike}-P"


def rehearsal_options(today: datetime) -> list[str]:
    """Every option the rehearsal's venue lists: the one at the money and one below it."""
    return [rehearsal_option(today, "90000"), rehearsal_option(today)]


def rehearsal_index(today: date) -> Callable[[date], str]:
    """The rehearsal's index: 90000 until today, 100000 today, so spot is above its average
    and the seller template picks the put struck at 90000."""
    return lambda day: INDEX_PRICE if day >= today else "90000"


# The rehearsal's deltas; `ops/rehearsal/fake-okx.mjs` answers the same.
REHEARSAL_DELTAS = {"90000": "-0.2", "100000": "-0.5"}
# OKX's answer for an instrument id it does not list.
UNKNOWN_INSTRUMENT = ("51001", "Instrument ID does not exist")


def _named(name: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])


def _certificates(hosts: Sequence[str]) -> tuple[bytes, bytes, bytes]:
    """A throwaway authority and a server certificate for `hosts`: (CA, certificate, key)."""
    now = datetime.now(UTC)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca = (
        x509.CertificateBuilder()
        .subject_name(_named("sunshine self-test"))
        .issuer_name(_named("sunshine self-test"))
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                key_cert_sign=True,
                crl_sign=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), False)
        .sign(ca_key, hashes.SHA256())
    )
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (
        x509.CertificateBuilder()
        .subject_name(_named(hosts[0]))
        .issuer_name(ca.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(hours=1))
        .not_valid_after(now + timedelta(days=2))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(h) for h in hosts]), False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False
        )
        # Python 3.13 verifies strictly by default and wants these key identifiers.
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), False
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
        .sign(ca_key, hashes.SHA256())
    )
    pem = serialization.Encoding.PEM
    return (
        ca.public_bytes(pem),
        cert.public_bytes(pem),
        key.private_bytes(pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()),
    )


def _option(symbol: str) -> dict[str, Any]:
    """An option as OKX lists it; contract terms are those of its coin-margined BTC options."""
    _, _, day, strike, kind = symbol.split("-")
    expiry = datetime.strptime(day, "%y%m%d").replace(hour=8, tzinfo=UTC)
    return {
        "instType": "OPTION",
        "instId": symbol,
        "instFamily": FAMILY,
        "uly": FAMILY,
        "category": "1",
        "instCategory": "1",
        "ctMult": "0.01",
        "ctType": "inverse",
        "ctVal": "1",
        "ctValCcy": "BTC",
        "settleCcy": "BTC",
        "baseCcy": "",
        "quoteCcy": "",
        "optType": kind,
        "stk": strike,
        "expTime": str(int(expiry.timestamp() * 1000)),
        "listTime": str(int((expiry - timedelta(days=30)).timestamp() * 1000)),
        "lotSz": "1",
        "minSz": "1",
        "tickSz": "0.0001",
        "maxLmtSz": "1000000",
        "maxMktSz": "5000",
        "lever": "",
        "alias": "",
        "state": "live",
        "ruleType": "normal",
    }


SWAP = {
    "instType": "SWAP",
    "instId": f"{FAMILY}-SWAP",
    "instFamily": FAMILY,
    "uly": FAMILY,
    "category": "1",
    "instCategory": "1",
    "ctMult": "1",
    "ctType": "inverse",
    "ctVal": "100",
    "ctValCcy": "USD",
    "settleCcy": "BTC",
    "baseCcy": "",
    "quoteCcy": "",
    "optType": "",
    "stk": "",
    "expTime": "",
    "listTime": "1535424203000",
    "lotSz": "0.1",
    "minSz": "0.1",
    "tickSz": "0.1",
    "maxLmtSz": "100000000",
    "maxMktSz": "49000",
    "lever": "100",
    "alias": "",
    "state": "live",
    "ruleType": "normal",
}


class FakeOkx:
    def __init__(
        self,
        options: Sequence[str],
        bid: str = "0.0150",
        ask: str = "0.0160",
        index: Callable[[date], str] = lambda _day: INDEX_PRICE,
        deltas: Mapping[str, str] | None = None,
    ) -> None:
        self._options = [_option(symbol) for symbol in options]
        self._bid, self._ask = bid, ask
        # The index on each day, for its hourly candles; and each option's delta.
        self._index = index
        self._deltas = dict(deltas or {})
        ca, cert, key = _certificates(HOSTS)
        # What a client must trust to accept this server as the venue.
        self.ca_pem = ca
        self._dir = tempfile.TemporaryDirectory(prefix="fake-okx-")
        chain = Path(self._dir.name) / "chain.pem"
        chain.write_bytes(cert + key)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(chain)
        self._https: Server = serve(
            self._stream, "127.0.0.1", 0, ssl=context, process_request=self._http, compression=None
        )
        self._ws: Server = serve(self._stream, "127.0.0.1", 0, compression=None)
        # What the data client subscribed to, as (channel, instrument or family).
        self.subscribed: list[tuple[str, str]] = []
        for server in (self._https, self._ws):
            threading.Thread(target=server.serve_forever, daemon=True).start()

    def resolve(self, host: str) -> list[str]:
        """For the egress proxy: the public address of each of the venue's hosts."""
        return [_WS_ADDRESS if host == "ws.okx.com" else _HTTP_ADDRESS]

    def connect(self, address: str, port: int) -> socket.socket:
        """For the egress proxy: behind the venue's addresses are this server's listeners."""
        server = self._ws if address == _WS_ADDRESS else self._https
        return socket.create_connection(server.socket.getsockname(), timeout=10)

    def close(self) -> None:
        self._https.shutdown()
        self._ws.shutdown()
        self._dir.cleanup()

    def _http(self, connection: ServerConnection, request: Request) -> Response | None:
        url = urlsplit(request.path)
        if url.path.startswith("/ws/"):
            return None
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        data: list[Any] = []
        symbol = query.get("instId")
        known = {o["instId"] for o in self._options} | {FAMILY, SWAP["instId"]}
        if symbol is not None and symbol not in known:
            # As OKX does: an id it does not list (a venue suffix, a typo) is an error.
            return self._answer(*UNKNOWN_INSTRUMENT, [])
        if url.path == "/api/v5/public/instruments":
            kind = query.get("instType", "")
            data = self._options if kind == "OPTION" else [SWAP] if kind == "SWAP" else []
            data = [o for o in data if symbol is None or o["instId"] == symbol]
        elif url.path == "/api/v5/market/history-index-candles":
            data = self._candles(query.get("after"), int(query.get("limit", "100")))
        elif url.path == "/api/v5/market/index-tickers":
            data = [{"instId": FAMILY, "idxPx": self._index(datetime.now(UTC).date())}]
        else:
            data = self._market(url.path, symbol)
        return self._answer("0", "", data)

    @staticmethod
    def _answer(code: str, msg: str, data: list[Any]) -> Response:
        body = json.dumps({"code": code, "msg": msg, "data": data}).encode()
        headers = Headers(
            [
                ("Content-Type", "application/json"),
                ("Content-Length", str(len(body))),
                ("Connection", "close"),
            ]
        )
        return Response(200, "OK", headers, body)

    def _candles(self, after: str | None, limit: int) -> list[list[str]]:
        """Hourly index candles, newest first, for the last 40 days; `after` pages back."""
        newest = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
        end = newest if after is None else datetime.fromtimestamp(int(after) / 1000, UTC)
        if after is not None:
            end -= timedelta(hours=1)
        rows: list[list[str]] = []
        at = end
        while len(rows) < limit and at > newest - timedelta(days=40):
            price = self._index(at.date())
            rows.append([str(int(at.timestamp() * 1000)), price, price, price, price, "1"])
            at -= timedelta(hours=1)
        return rows

    def _market(self, path: str, symbol: str | None) -> list[dict[str, str]]:
        """Book, mark and delta of the listed options, as the public REST endpoints give them."""
        ts = str(int(time.time() * 1000))
        rows = []
        for option in self._options:
            name = option["instId"]
            if symbol is not None and name != symbol:
                continue
            if path in ("/api/v5/market/tickers", "/api/v5/market/ticker"):
                rows.append({"instId": name, "bidPx": self._bid, "askPx": self._ask, "ts": ts})
            elif path == "/api/v5/public/mark-price":
                mark = str((Decimal(self._bid) + Decimal(self._ask)) / 2)
                rows.append({"instId": name, "markPx": mark, "ts": ts})
            elif path == "/api/v5/public/opt-summary" and name in self._deltas:
                rows.append({"instId": name, "deltaBS": self._deltas[name], "ts": ts})
        return rows

    def _stream(self, connection: ServerConnection) -> None:
        with contextlib.suppress(ConnectionClosed):
            for raw in connection:
                if raw == "ping":
                    connection.send("pong")
                    continue
                message = json.loads(raw)
                for arg in message.get("args", []):
                    ack = {"event": message["op"], "arg": arg, "connId": "fake"}
                    connection.send(json.dumps(ack))
                    if message["op"] != "subscribe":
                        continue
                    name = arg.get("instId") or arg.get("instType") or ""
                    self.subscribed.append((arg["channel"], name))
                    push = self._push(arg)
                    if push is not None:
                        connection.send(json.dumps({"arg": arg, "data": [push]}))

    def _push(self, arg: dict[str, str]) -> dict[str, Any] | None:
        ts = str(int(time.time() * 1000))
        if arg["channel"] == "bbo-tbt":
            return {
                "asks": [[self._ask, "10", "0", "1"]],
                "bids": [[self._bid, "10", "0", "1"]],
                "ts": ts,
                "seqId": 1,
            }
        if arg["channel"] == "index-tickers":
            return {
                "instId": arg["instId"],
                "idxPx": INDEX_PRICE,
                "high24h": INDEX_PRICE,
                "low24h": INDEX_PRICE,
                "open24h": INDEX_PRICE,
                "sodUtc0": INDEX_PRICE,
                "sodUtc8": INDEX_PRICE,
                "ts": ts,
            }
        return None
