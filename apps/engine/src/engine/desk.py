"""What the owner asked, taken once each and answered."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime
from typing import Any

from engine.config import Config
from engine.keys import Keys
from engine.notify import Notices
from engine.orders import Orders
from engine.owner import PLAIN, SIGNED, TOLD, signed_by_owner
from engine.runs import Runs
from engine.store import Store, Thing
from engine.venue import NoAnswer
from engine.versions import Versions

log = logging.getLogger("engine.desk")


class Done(str):
    """An answer that says what was done, not why it was not."""


class Desk:
    def __init__(
        self,
        store: Store,
        config: Config,
        versions: Versions,
        runs: Runs,
        orders: Orders,
        notices: Notices,
        keys: Keys,
        try_venue: Callable[[str], Awaitable[object]],
        changed: Callable[[], None],
    ) -> None:
        self._store = store
        self._config = config
        self._versions = versions
        self._runs = runs
        self._orders = orders
        self._notices = notices
        self._keys = keys
        self._try_venue = try_venue
        self._changed = changed
        self._tasks: set[asyncio.Task[None]] = set()

    async def take(self, given: Mapping[str, Any]) -> None:
        id = str(given["request"]["id"])
        known = self._store.get("command", id)
        if known is None:
            await self._start(self._store.create("command", id, {**given, "answer": ""}))
        elif known.state != "received":
            self._answer(known)

    async def restarted(self) -> None:
        for c in self._store.all("command", "received"):
            self._store.move(c, "RESTARTED")
            await self._start(c)

    async def _start(self, c: Thing) -> None:
        """One request after the other, but a strategy at work on a command holds up no other."""
        if c.data["request"]["kind"] != "command":
            return await self._run(c)
        task = asyncio.create_task(self._run(c), name=f"command-{c.id}")
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def stop(self) -> None:
        tasks = list(self._tasks)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _run(self, c: Thing) -> None:
        request, assertion = c.data["request"], c.data["assertion"]
        kind = request["kind"]
        if datetime.fromisoformat(request["expires_at"]) <= self._store.now():
            event, why = "EXPIRED", "引擎收到时已经过期"
        elif kind not in PLAIN | SIGNED | TOLD:
            event, why = "INVALID", "引擎不认识这个请求"
        elif kind in SIGNED and not signed_by_owner(request, assertion, self._config):
            log.error("request %s (%s) is not signed by the owner", c.id, kind)
            event, why = "INVALID", "引擎没有认出管理员的通行密钥"
        else:
            try:
                why = await self._do(request, c.data["sealed"])
            except Exception:
                log.exception("request %s (%s)", c.id, kind)
                why = "引擎处理时出错了，日志里有详情"
            event = "INVALID" if why and not isinstance(why, Done) else "DONE"
        # What the phone sealed is needed no more once the request was answered.
        self._store.move(c, event, answer=why, sealed=None, assertion=None)
        self._answer(c)

    def _answer(self, c: Thing) -> None:
        data = {"id": c.id, "ok": c.state == "applied", "text": c.data["answer"]}
        self._store.report("answer", data)

    async def _do(self, r: Mapping[str, Any], sealed: Mapping[str, str] | None) -> str:
        target = r["target"]
        match r["kind"]:
            case "sign_order":
                return await self._orders.sign(r, sealed or {})
            case "reject_order":
                return self._orders.reject(target)
            case "approve":
                if why := await self._cannot_start(target, r["hash"]):
                    return why
                return self._versions.decide(target, "APPROVED", r["hash"], r["keys"])
            case "roll_back":
                return self._versions.decide(target, "ROLL_BACK", r["hash"])
            case "reject_version":
                return self._versions.drop(target, "REJECTED")
            case "ban":
                return self._versions.drop(target, "BANNED")
            case "command":
                ok, text = await self._runs.command(r["id"], target, r["name"], r["value"])
                return Done(text) if ok else text
            case "add_key":
                return await self._keys.add(r, sealed)
            case "set_params":
                return self._runs.set_params(target, r["params"])
            case "set_keys":
                return self._runs.set_keys(target, r["keys"])
            case "rename":
                return self._keys.rename(target, r["name"])
            case "remove_key":
                return self._keys.remove(target)
            case "tell":
                return self._runs.tell(target, r["from"], r["message"])
            case "stop" | "lift":
                return self._stop(r["kind"])
        return "引擎不认识这个请求"

    async def _cannot_start(self, id: str, hash: str) -> str:
        """A venue nobody can use takes every strategy on it down, so it has to start first."""
        package = self._store.package(id)
        thing = self._store.get("package_version", id)
        if package is None or thing is None or package["hash"] != hash:
            return ""
        if thing.data["type"] != "venue" or thing.state != "submitted" or thing.data["fault"]:
            return ""
        try:
            await self._try_venue(id)
        except NoAnswer as e:
            log.warning("%s does not start: %s", id, e)
            return "这个版本启动不了，没有切换。引擎日志里有详情"
        return ""

    def _stop(self, kind: str) -> str:
        thing = self._store.get("emergency_stop", "engine")
        assert thing is not None
        if self._store.move(thing, "STOP" if kind == "stop" else "LIFT") is None:
            return "已经是这样了"
        if kind == "stop":
            self._orders.stopped()
        else:
            self._orders.lifted()
        self._notices.say(
            "alert", "紧急停止：引擎不再发送任何订单" if kind == "stop" else "已解除紧急停止"
        )
        self._changed()
        return ""
