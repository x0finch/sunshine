"""The engine put together: one process, one thread, connecting out and opening no port."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import json
import logging
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

import engine
from engine.box import Box
from engine.config import Config
from engine.desk import Desk
from engine.keys import Keys
from engine.machine import Machines
from engine.notify import Notices
from engine.orders import Orders
from engine.owner import b64url
from engine.runs import Runs
from engine.seal import Seal
from engine.store import Store
from engine.venue import NoAnswer, Venue
from engine.versions import Versions

log = logging.getLogger("engine")
SYNC_SECONDS = 1.5
MOST_UPLOADS, MOST_BYTES = 300, 700_000


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class Engine:
    def __init__(
        self,
        config: Config,
        http: httpx.AsyncClient,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        for key in config.owner:
            b64url(key.spki)
        config.data.mkdir(parents=True, exist_ok=True, mode=0o711)
        self.config = config
        self._http = http
        self._now = now
        self.store = Store(config.data / "engine.db", Machines(config.contracts), now)
        self._seal = Seal(config.data / "seal.key")
        # Package code never sees the engine's own code, contracts or data.
        self._hide = [Path(engine.__file__).resolve().parents[1], config.contracts, config.data]
        self._venues: dict[str, asyncio.Task[Venue]] = {}
        self.notices = Notices(self.store, config, http)
        self.keys = Keys(self.store, self._seal, self.notices, self.venue)
        self.versions = Versions(self.store, config.contracts, self.keys)
        self.orders = Orders(
            self.store,
            config,
            self._seal,
            self.notices,
            self.keys,
            self.venue,
            self.venue_version,
        )
        self.runs = Runs(
            self.store,
            config,
            self.versions,
            self.orders,
            self.notices,
            self.keys,
            self.venue,
            self._hide,
        )
        self.desk = Desk(
            self.store,
            config,
            self.versions,
            self.runs,
            self.orders,
            self.notices,
            self.keys,
            self.venue_version,
            self.report,
        )
        self.versions.switched = self.runs.switched
        self.versions.submitted = self._submitted
        self.keys.used = self._key_used
        self.keys.changed = self.runs.key_changed
        self.versions.withdrawn = self._withdrawn
        self.orders.ended = self.runs.order_ended
        self.orders.changed = self.report
        self._backoff = 0.0

    def _withdrawn(self, package: str, type_: str) -> None:
        if type_ == "venue":
            gone = self.orders.withdraw(venue=package, why="交易所包换了版本")
            if gone:
                self.notices.say(f"交易所包换了版本，{gone} 张还没签名的单作废了", page="/orders")
        else:
            self.orders.withdraw(strategy=package, why="策略换了版本")

    def _submitted(self, id: str, what: str, author: str, note: str) -> None:
        self.notices.say(f"{author} 提交了 {what}，等你审核：{note}", page=f"/versions/{id}")

    def _key_used(self, id: str) -> str:
        if names := self.runs.with_key(id):
            return f"{'、'.join(names)} 还在用它，先给它换一把"
        # An open order was made for this trade key; to look one up, any key of its account will do.
        k = self.store.get("exchange_key", id)
        if k is None or k.state == "dead" or not self.orders.needs_key(id):
            return ""
        if k.data["role"] == "read" and self.keys.another(id):
            return ""
        return "还有订单或持仓要用它查询，等它们结束"

    # Venues, each package's code in a process of its own.

    async def venue(self, package: str) -> Venue:
        version = self.versions.current(package)
        if version is None:
            raise NoAnswer(f"no approved version of the venue {package}")
        return await self.venue_version(version)

    async def venue_version(self, version: str) -> Venue:
        task = self._venues.get(version)
        if task is not None and task.done():
            broken = task.cancelled() or task.exception() is not None
            if broken or task.result().box.ended_already:
                task = None
        if task is None:
            task = self._venues[version] = asyncio.create_task(self._start_venue(version))
        try:
            return await asyncio.shield(task)
        except NoAnswer:
            raise
        except Exception as e:
            raise NoAnswer(f"the venue package {version} does not run: {str(e)[-300:]}") from None

    async def _start_venue(self, version: str) -> Venue:
        manifest = self.versions.manifest(version)
        box = await Box.start(
            "venue",
            self.versions.files(version),
            self.config.data / "packages",
            self._hide,
            self.config.unconfined,
        )
        return Venue(self.config, self._http, version, manifest, box, self._now)

    # The link to the frontend.

    def report(self) -> None:
        stop = self.store.get("emergency_stop", "engine")
        assert stop is not None
        self.store.report(
            "engine",
            {
                "stop": stop.state,
                "total_limit": str(self.config.total_limit),
                "held": str(self.orders.held()),
                "demo": self.config.demo,
                "seal_key": _b64(self._seal.public()),
                "version": "3",
            },
        )

    async def sync(self) -> bool:
        """One exchange with the frontend. False when it did not take place."""
        uploads = self.store.take_uploads(MOST_UPLOADS, MOST_BYTES)
        body = json.dumps({"after": self.store.last_package(), "uploads": uploads})
        try:
            r = await self._http.post(
                f"{self.config.url}/engine/sync",
                content=body.encode(),
                headers={
                    "authorization": f"Bearer {self.config.token}",
                    "content-type": "application/json",
                },
                timeout=20,
            )
            if r.status_code != 200:
                raise ValueError(f"the frontend answered {r.status_code}")
            answer: dict[str, Any] = r.json()
            packages, requests = answer["packages"], answer["requests"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
            log.warning("sync: %s", e if isinstance(e, ValueError) else type(e).__name__)
            self.store.uploads("ERROR")
            return False
        self.store.uploads("CONFIRMED")
        for p in packages:
            self.versions.receive(p)
        for r_ in requests:
            await self.desk.take(r_)
        return True

    # Running.

    async def begin(self) -> None:
        """What a restart means, before anything new is taken."""
        self.store.uploads("RESTARTED")
        if self.store.get("emergency_stop", "engine") is None:
            self.store.create("emergency_stop", "engine", {})
        for n in self.store.all("notice", "pending", "retrying"):
            self.store.move(n, "RESTARTED")
        self.report()
        # The owner compares this with what the phone shows when the trade key is put in.
        mark = hashlib.sha256(self._seal.public()).hexdigest()[:16]
        log.info(
            "fingerprint of this engine: %s", " ".join(mark[i : i + 4] for i in range(0, 16, 4))
        )
        self.orders.restarted()
        self.keys.restarted()
        self.runs.restarted()
        await self.desk.restarted()

    async def _every(self, seconds: float, work: Callable[[], Any]) -> None:
        while True:
            try:
                result = work()
                if asyncio.iscoroutine(result):
                    await result
            except Exception:
                log.exception("%s", getattr(work, "__qualname__", work))
            await asyncio.sleep(seconds)

    async def _keep_syncing(self) -> None:
        while True:
            try:
                ok = await self.sync()
            except Exception:
                log.exception("sync")
                ok = False
            self._backoff = 0 if ok else min(15, max(1, self._backoff * 2))
            busy = ok and self.store.waiting_uploads() > 0
            await asyncio.sleep(0.2 if busy else SYNC_SECONDS + self._backoff)

    async def _beat(self) -> None:
        if self.config.heartbeat_url:
            with contextlib.suppress(httpx.HTTPError):
                await self._http.get(self.config.heartbeat_url, timeout=10)

    async def run(self) -> None:
        await self.begin()
        async with asyncio.TaskGroup() as group:
            group.create_task(self._keep_syncing())
            group.create_task(self._every(1, self.notices.run_once))
            group.create_task(self._every(1, self.orders.expire))
            group.create_task(self._every(30, self.orders.settle))
            group.create_task(self._every(300, self.keys.recheck))
            group.create_task(self._every(60, self._beat))

    async def close(self) -> None:
        await self.desk.stop()
        await self.runs.stop()
        await self.orders.stop()
        for task in self._venues.values():
            with contextlib.suppress(Exception):
                await (await task).box.stop()
        self.store.close()
