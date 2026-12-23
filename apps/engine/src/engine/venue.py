"""The venues: their packages say what to send and how to read it; the engine alone sends."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from urllib.parse import urlencode, urlsplit

import httpx

from engine.box import Box, Refused
from engine.config import Config
from engine.store import iso


@dataclass(frozen=True)
class ReadKey:
    key: str = field(repr=False)
    secret: str = field(repr=False)
    passphrase: str = field(repr=False)


# The fixed ways to sign, the same as the phone's (apps/console/src/sign/algorithms.ts). A venue
# package names one and never brings its own.
def _okx(key: ReadKey, at: datetime, method: str, path: str, body: str) -> dict[str, str]:
    stamp = iso(at)
    mac = hmac.new(key.secret.encode(), (stamp + method + path + body).encode(), hashlib.sha256)
    return {
        "OK-ACCESS-KEY": key.key,
        "OK-ACCESS-SIGN": base64.b64encode(mac.digest()).decode(),
        "OK-ACCESS-TIMESTAMP": stamp,
        "OK-ACCESS-PASSPHRASE": key.passphrase,
    }


def _okx_deadline(at: datetime, seconds: int) -> dict[str, str]:
    # OKX does not process an order after this moment, whatever became of the answer.
    return {"expTime": str(int(at.timestamp() * 1000) + seconds * 1000)}


@dataclass(frozen=True)
class Algorithm:
    headers: tuple[str, ...]
    stamp: str
    #: The header that names the key.
    name: str
    sign: Callable[[ReadKey, datetime, str, str, str], dict[str, str]]
    deadline: Callable[[datetime, int], dict[str, str]]
    demo: Mapping[str, str]


ALGORITHMS = {
    "okx-hmac-sha256": Algorithm(
        headers=(
            "OK-ACCESS-KEY",
            "OK-ACCESS-SIGN",
            "OK-ACCESS-TIMESTAMP",
            "OK-ACCESS-PASSPHRASE",
        ),
        stamp="OK-ACCESS-TIMESTAMP",
        name="OK-ACCESS-KEY",
        sign=_okx,
        deadline=_okx_deadline,
        demo={"x-simulated-trading": "1"},
    )
}
# OKX answers the default client's user agent with 403.
AGENT = {"user-agent": "Mozilla/5.0 (compatible; sunshine)"}


class NoAnswer(Exception):
    """Nothing usable came back; what became of the request is unknown."""


class Venue:
    def __init__(
        self,
        config: Config,
        http: httpx.AsyncClient,
        version: str,
        manifest: Mapping[str, Any],
        box: Box,
        now: Callable[[], datetime],
    ) -> None:
        self.version = version
        self.manifest = manifest
        self.box = box
        self._config = config
        self._http = http
        self._now = now
        self.algorithm = ALGORITHMS[manifest["algorithm"]]
        given = config.venue_urls.get(manifest["id"])
        self._base = given or manifest["demo" if config.demo else "live"].rstrip("/")

    @property
    def window(self) -> int:
        return int(self.manifest["window"])

    async def ask(self, function: str, *args: Any) -> Any:
        """A function of the package. Raises Refused with the package's own reason."""
        return (await self.box.call(function, *args, seconds=10))["value"]

    def _allowed(self, path: str, among: str) -> bool:
        plain = path.startswith("/") and ".." not in path and "//" not in path and "\\" not in path
        clean = plain and urlsplit(path).path == path and "%" not in path
        return clean and any(
            path == p or path.startswith(p if p.endswith("/") else p + "/")
            for p in self.manifest[among]
        )

    async def read(self, path: str, query: Mapping[str, str], key: ReadKey | None) -> Any:
        """A GET the package's manifest allows; a private one with this read-only key."""
        private = self._allowed(path, "private")
        if not private and not self._allowed(path, "public"):
            raise Refused(f"{self.manifest['id']} does not allow reading {path}")
        full = path + (f"?{urlencode(query)}" if query else "")
        if not private:
            return await self.fetch(full, {})
        if key is None:
            raise Refused(f"no read-only key to read {path} with")
        return await self.fetch(full, self.algorithm.sign(key, self._now(), "GET", full, ""))

    async def fetch(self, full: str, signed: Mapping[str, str]) -> Any:
        headers = {**AGENT, **signed}
        if self._config.demo:
            headers |= self.algorithm.demo
        try:
            r = await self._http.get(self._base + full, headers=headers, timeout=10)
            if r.status_code >= 500:
                raise NoAnswer(f"{r.status_code} from {self.manifest['id']}")
            return r.json()
        except (httpx.HTTPError, ValueError) as e:
            raise NoAnswer(f"{type(e).__name__} from {self.manifest['id']}") from None

    async def look(self, where: Mapping[str, Any], key: ReadKey | None) -> Any:
        query = {k: str(v) for k, v in where["query"].items()}
        return await self.read(where["path"], query, key)

    def request_problem(self, request: Any) -> str | None:
        """Why a request the package built may not be sent; the engine's own check."""
        if not isinstance(request, dict) or set(request) != {"method", "path", "body"}:
            return "the venue package built no request"
        if request["method"] != "POST" or request["path"] not in self.manifest["orders"]:
            return f"orders may not go to {request['method']} {request['path']}"
        try:
            json.loads(request["body"])
        except (TypeError, ValueError):
            return "the request body is not JSON"
        return None

    async def send(
        self, request: Mapping[str, str], signed: Mapping[str, str], at: datetime
    ) -> Any:
        """Sends what the phone signed, once. Raises NoAnswer when it may have arrived."""
        headers = {**AGENT, "content-type": "application/json", **signed}
        headers |= self.algorithm.deadline(at, self.window)
        if self._config.demo:
            headers |= self.algorithm.demo
        try:
            r = await self._http.post(
                self._base + request["path"],
                content=request["body"].encode(),
                headers=headers,
                timeout=10,
                follow_redirects=False,
            )
            if r.status_code >= 500:
                raise NoAnswer(f"{r.status_code}")
            return r.json()
        except (httpx.HTTPError, ValueError) as e:
            raise NoAnswer(type(e).__name__) from None


GetVenue = Callable[[str], Awaitable[Venue]]
