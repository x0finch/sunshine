"""The engine as it runs, between a stand-in for OKX and one for the frontend. The owner's phone
is played by its keys: a passkey, the trade key and the seal."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import engine.app
import engine.orders
from engine.app import Engine
from engine.config import Config, OwnerKey, ReadKey
from engine.owner import b64url, hash_of
from engine.store import iso
from tests.v3.fake_okx import READ, TRADE, Okx

PACKAGES = Path(__file__).resolve().parents[2] / "packages"
# The pace of a test; what the engine does does not depend on it.
engine.app.SYNC_SECONDS = 0.1
engine.orders.POLL_SECONDS = 0.5
RP, ORIGIN, SIGN = "sunshine.test", "https://console.sunshine.test", "https://sign.sunshine.test"
# A trader that does what its commands say, so a test decides when it proposes.
TRADER = """
import os, time
class Strategy:
    def start(self, ctx):
        ctx.memory["starts"] = ctx.memory.get("starts", 0) + 1
    def tick(self, ctx):
        seen = {"starts": ctx.memory["starts"], "ended": ctx.memory.get("ended", [])}
        ctx.report(pnl=ctx.memory.get("pnl", 0), **seen)
    def order(self, ctx, order):
        ctx.memory.setdefault("ended", []).append([order["id"], order["state"]])
        if order["state"] == "filled":
            ctx.move("bought" if order["kind"] == "open" else "sold")
        self.tick(ctx)
    def command(self, ctx, name, value):
        order = {"instrument": INSTRUMENT, "side": "buy", "size": "1", "price_usd": "5000"}
        if name == "buy":
            ctx.propose("open", order | (value and {"size": value} or {}), "测试", 10)
        elif name == "sell":
            ctx.propose("close", order | {"side": "sell", "size": value or "1"}, "测试", 10)
        elif name == "exit":
            os._exit(3)
        elif name == "hang":
            time.sleep(600)
        elif name == "raise":
            ctx.memory["never"] = True
            raise RuntimeError("坏了")
        elif name == "earn":
            ctx.memory["pnl"] = float(value)
            self.tick(ctx)
        elif name == "try":
            try:
                ctx.log(repr(eval(value)))
            except BaseException as e:
                ctx.log(f"{type(e).__name__}: {e}")
"""


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def trader(**changes: Any) -> dict[str, str]:
    from tests.v3.fake_okx import expiries

    names = ("buy", "sell", "exit", "hang", "raise", "earn", "try")
    manifest = {
        "type": "strategy",
        "id": "trader",
        "name": "试单",
        "kind": "code",
        "trades": True,
        "venue": "okx",
        "every": 1,
        "params": {"size": {"label": "大小", "default": 1, "options": [1, 2, 3]}},
        "commands": {n: {"label": n, "text": n} for n in names},
        "metrics": {},
        "states": {
            "initial": "flat",
            "labels": {"flat": "空仓", "holding": "持仓中"},
            "transitions": [
                {"from": ["flat"], "on": "bought", "to": "holding"},
                {"from": ["holding"], "on": "sold", "to": "flat"},
            ],
        },
        "carries": {"flat": "flat", "holding": "holding"},
    }
    code = f'INSTRUMENT = "BTC-USD-{expiries()[2]}-100000-C"\n' + TRADER
    code += changes.pop("code", "")
    page = {"root": "p", "elements": {"p": {"type": "Stack"}}}
    return {
        "strategy.py": code,
        "manifest.json": json.dumps(manifest | changes),
        "ui.json": json.dumps(page),
    }


def folder(name: str) -> dict[str, str]:
    files = (PACKAGES / name).iterdir()
    return {f.name: f.read_text() for f in files if f.suffix in (".py", ".json")}


class Frontend:
    """What the engine talks to: it hands over what waits and keeps what it is told."""

    def __init__(self) -> None:
        self.down = False
        #: The next answers are lost after the frontend stored what came.
        self.lose = 0
        self.requests: list[dict[str, Any]] = []
        self.packages: list[dict[str, Any]] = []
        self.uploads: dict[int, dict[str, Any]] = {}
        self.records: dict[tuple[str, str], dict[str, Any]] = {}
        self.authorized = True
        front = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None: ...

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers["content-length"]))
                front.authorized &= self.headers["authorization"] == "Bearer engine-token"
                body = b"" if front.down else json.dumps(front.sync(json.loads(raw))).encode()
                if not front.down and front.lose > 0:
                    front.lose -= 1
                    self.close_connection = True
                    return
                self.send_response(503 if front.down else 200)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def sync(self, body: dict[str, Any]) -> dict[str, Any]:
        for u in body["uploads"]:
            self.uploads[u["rev"]] = u
            key = (u["kind"], u["data"].get("id", ""))
            if u["rev"] >= self.records.get(key, {"rev": 0})["rev"]:
                self.records[key] = u
        answered = {u["data"]["id"] for u in self.uploads.values() if u["kind"] == "answer"}
        return {
            "now": iso(datetime.now(UTC)),
            "requests": [r for r in self.requests if r["request"]["id"] not in answered],
            "packages": [p for p in self.packages if p["seq"] > body["after"]][:5],
        }

    def of(self, kind: str) -> list[dict[str, Any]]:
        return [u["data"] for _, u in sorted(self.uploads.items()) if u["kind"] == kind]

    def record(self, kind: str, id: str) -> dict[str, Any]:
        return self.records[(kind, id)]["data"]


class Stage:
    def __init__(self, tmp: Path, **config: Any) -> None:
        self.okx, self.front = Okx(), Frontend()
        self._shift = timedelta(0)
        self._passkey = ec.generate_private_key(ec.SECP256R1())
        self._credential = b64(os.urandom(16))
        spki = self._passkey.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        self.config = Config(
            **{
                "data": tmp / "engine",
                "url": self.front.url,
                "token": "engine-token",
                "owner": (OwnerKey(self._credential, b64(spki)),),
                "rp_id": RP,
                "origin": ORIGIN,
                "sign_origin": SIGN,
                "total_limit": Decimal(120),
                "order_limit": Decimal(100),
                "trading": True,
                "read_keys": {"okx": ReadKey(*READ)},
                "venue_urls": {"okx": self.okx.url},
                "telegram_url": self.okx.url,
                "telegram_token": "bot-token",
                "telegram_chat": "1",
                # Confining takes root; the test of the confinement itself always has it.
                "unconfined": os.getuid() != 0,
            }
            | config
        )
        self.http = httpx.AsyncClient()
        self.engine: Engine | None = None
        self._task: Any = None

    @property
    def shift(self) -> timedelta:
        """How far everyone's clock is ahead."""
        return self._shift

    @shift.setter
    def shift(self, value: timedelta) -> None:
        self._shift, self.okx.ahead = value, value.total_seconds()

    def now(self) -> datetime:
        return datetime.now(UTC) + self.shift

    # The engine's life.

    async def up(self) -> Engine:
        import asyncio

        self.engine = Engine(self.config, self.http, self.now)
        self._task = asyncio.create_task(self.engine.run())
        return self.engine

    async def crash(self) -> None:
        """Ends the engine as a power cut would: nothing is said to anyone, storage as it is."""
        import asyncio

        assert self.engine is not None
        self._task.cancel()
        await asyncio.gather(self._task, return_exceptions=True)
        await self.engine.close()

    async def close(self) -> None:
        if self.engine is not None:
            await self.crash()
        await self.http.aclose()
        self.okx.close()
        self.front.server.shutdown()

    async def until(self, what: Callable[[], Any], seconds: float = 20) -> Any:
        import asyncio

        end = time.monotonic() + seconds
        while True:
            try:
                value = what()
            except KeyError:
                value = None
            if value:
                return value
            assert time.monotonic() < end, f"did not happen in {seconds}s"
            await asyncio.sleep(0.05)

    # The agent.

    def submit(self, files: dict[str, str], base: str = "") -> str:
        package = json.loads(files["manifest.json"])["id"]
        n = 1 + sum(p["package"] == package for p in self.front.packages)
        self.front.packages.append(
            {
                "seq": len(self.front.packages) + 1,
                "id": f"{package}@{n}",
                "package": package,
                "n": n,
                "hash": hash_of(files).hex(),
                "author": "claude",
                "base": base,
                "note": "测试",
                "created_at": iso(self.now()),
                "files": files,
            }
        )
        return f"{package}@{n}"

    # The owner.

    def passkey(self, request: dict[str, Any], origin: str) -> dict[str, str]:
        auth = hashlib.sha256(RP.encode()).digest() + b"\x05\0\0\0\0"
        client = json.dumps(
            {"type": "webauthn.get", "challenge": b64(hash_of(request)), "origin": origin}
        ).encode()
        signed = auth + hashlib.sha256(client).digest()
        return {
            "credentialId": self._credential,
            "authenticatorData": b64(auth),
            "clientDataJson": b64(client),
            "signature": b64(self._passkey.sign(signed, ec.ECDSA(hashes.SHA256()))),
        }

    def request(self, kind: str, target: str, **more: Any) -> dict[str, Any]:
        expires = iso(self.now() + timedelta(seconds=100))
        return {
            "id": str(uuid.uuid4()),
            "kind": kind,
            "target": target,
            "expires_at": expires,
        } | more

    async def ask(self, kind: str, target: str, **more: Any) -> dict[str, Any]:
        r = self.request(kind, target, **more)
        plain = kind in ("reject_order", "reject_version", "ban", "stop")
        return await self.send(r, None if plain else self.passkey(r, ORIGIN))

    async def send(self, r: dict[str, Any], assertion: Any, sealed: Any = None) -> dict[str, Any]:
        self.front.requests.append({"request": r, "assertion": assertion, "sealed": sealed})
        return await self.answer(r["id"])

    async def answer(self, id: str) -> dict[str, Any]:
        found = lambda: next((a for a in self.front.of("answer") if a["id"] == id), None)  # noqa: E731
        return dict(await self.until(found))

    async def approve(self, version: str, kind: str = "approve") -> dict[str, Any]:
        await self.until(lambda: self.front.record("version", version))
        hash = next(p["hash"] for p in self.front.packages if p["id"] == version)
        return await self.ask(kind, version, hash=hash)

    def signature(
        self, order: dict[str, Any], tamper: Callable[[dict[str, Any]], None] = lambda r: None
    ) -> tuple[Any, Any, Any]:
        """What the phone makes of an order: it signs exactly what it shows."""
        shown = json.loads(json.dumps(order["shown"]))
        tamper(shown)
        at, req = iso(self.now()), shown["request"]
        key, secret, phrase = TRADE
        mac = hmac.new(
            secret.encode(),
            (at + req["method"] + req["path"] + req["body"]).encode(),
            hashlib.sha256,
        )
        headers = {
            "OK-ACCESS-KEY": key,
            "OK-ACCESS-SIGN": base64.b64encode(mac.digest()).decode(),
            "OK-ACCESS-TIMESTAMP": at,
            "OK-ACCESS-PASSPHRASE": phrase,
        }
        content = hash_of(shown)
        own = ec.generate_private_key(ec.SECP256R1())
        seal = b64url(self.front.record("engine", "")["seal_key"])
        shared = own.exchange(
            ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), seal)
        )
        aes = HKDF(hashes.SHA256(), 32, b"", b"sunshine signed request").derive(shared)
        iv = os.urandom(12)
        point = own.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        sealed = {
            "key": b64(point),
            "iv": b64(iv),
            "data": b64(AESGCM(aes).encrypt(iv, json.dumps(headers).encode(), content)),
        }
        r = self.request("sign_order", order["id"], hash=content.hex(), signed_at=at)
        return r, self.passkey(r, SIGN), sealed

    async def sign(self, order: dict[str, Any]) -> dict[str, Any]:
        return await self.send(*self.signature(order))

    # Shorthands.

    async def order(self, state: str, seconds: float = 20) -> dict[str, Any]:
        """The newest order, once it is in this state."""

        def newest() -> Any:
            ids = [int(id) for kind, id in self.front.records if kind == "order"]
            o = self.front.record("order", str(max(ids))) if ids else None
            return o if o and o["state"] == state else None

        return dict(await self.until(newest, seconds))

    async def trading(self) -> None:
        """The engine up with OKX and the trader running."""
        await self.up()
        for files in (folder("okx"), trader()):
            assert (await self.approve(self.submit(files)))["ok"]
        await self.until(lambda: self.front.record("strategy", "trader")["state"] == "running")

    async def buy(self, size: str | None = None) -> dict[str, Any]:
        assert (await self.ask("command", "trader", name="buy", value=size))["ok"]
        return await self.order("waiting")


def play(tmp: Path, scene: Callable[[Stage], Awaitable[None]], **config: Any) -> None:
    import asyncio

    async def run() -> None:
        stage = Stage(tmp, **config)
        try:
            await scene(stage)
        finally:
            await stage.close()

    asyncio.run(run())
