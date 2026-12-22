"""Strategies running, each in a process of its own that can fall without the others."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from engine.box import Box, Failed, Gone, Refused
from engine.config import Config
from engine.keys import Keys
from engine.notify import Notices
from engine.orders import Orders
from engine.store import Store, Thing, iso
from engine.venue import GetVenue, NoAnswer
from engine.versions import Versions, in_range

log = logging.getLogger("engine.runs")
CALL_SECONDS = 60
#: How long the owner is kept waiting for what a command came to.
COMMAND_SECONDS = 15
#: After this many falls in a row the owner hears of it once more.
KEEPS_FALLING = 3
MOST_BYTES = 200_000


@dataclass
class Live:
    task: asyncio.Task[None] | None = None
    box: Box | None = None
    #: Set when there is something for the strategy to do before its next tick.
    wake: asyncio.Event = field(default_factory=asyncio.Event)


def _last_line(e: Failed) -> str:
    """What a person can use of an error: the platform's own refusal as it is, else that there
    was one."""
    kind, _, text = str(e).strip().splitlines()[-1].partition(": ")
    return text if kind.split(".")[-1] == "Refused" and text else "它的代码出错了，日志里有详情"


class Runs:
    def __init__(
        self,
        store: Store,
        config: Config,
        versions: Versions,
        orders: Orders,
        notices: Notices,
        keys: Keys,
        venue: GetVenue,
        hide: list[Path],
    ) -> None:
        self._store = store
        self._config = config
        self._versions = versions
        self._orders = orders
        self._notices = notices
        self._keys = keys
        self._checking: asyncio.Task[None] | None = None
        self._came = asyncio.Event()
        self._venue = venue
        self._hide = hide
        self._live: dict[str, Live] = {}

    def get(self, id: str) -> Thing | None:
        return self._store.get("strategy_run", id)

    def report(self, run: Thing) -> None:
        d = run.data
        manifest = d["manifest"]
        switch = self._store.get("opens_switch", run.id)
        health = self._store.get("strategy_health", run.id)
        self._store.report(
            "strategy",
            {
                "id": run.id,
                "state": run.state,
                "opens": "open" if switch is None else switch.state,
                "health": "well" if health is None else health.state,
                "updated_at": d.get("worked_at", ""),
                **{k: manifest[k] for k in ("name", "kind", "trades")},
                **{k: d[k] for k in ("own", "own_label", "version", "params", "report", "keys")},
                "funds": None if d["funds"] is None else d["funds"] | {"now": d["has"]},
                "trouble": self.trouble(run),
            },
        )

    def trouble(self, run: Thing) -> str:
        """What keeps it from trading although it runs, or an empty text."""
        return self._keys.problem(run.data["manifest"], run.data["keys"])

    def key_changed(self, key: str) -> list[str]:
        on = [r for r in self._store.all("strategy_run") if key in r.data["keys"].values()]
        for run in on:
            self.report(run)
        return [r.data["manifest"]["name"] for r in on if r.state != "off"]

    def _move(self, id: str, event: str) -> tuple[str, ...]:
        run = self.get(id)
        assert run is not None
        with self._store.tx():
            effects = self._store.move(run, event) or ()
            self.report(run)
        if "notify" in effects:
            # Said when it first falls and once more when it keeps falling, not every time.
            name, before = run.data["manifest"]["name"], run.data["failures"]
            if before == 0:
                self._notices.say(
                    "strategy",
                    f"{name} 挂了，正在重启",
                    about=f"down:{id}",
                    page=f"/strategies/{id}?tab=logs",
                )
            elif before == KEEPS_FALLING:
                self._notices.say(
                    "strategy",
                    f"{name} 重启后还是会挂，日志里有详情。引擎会继续重试",
                    page=f"/strategies/{id}?tab=logs",
                )
        return effects

    # The lifecycle. Each of these stores the state first and then does what it asks for.

    def switched(self, id: str) -> None:
        """A version became current: run it, whatever ran before."""
        self._act(id, self._move(id, "VERSION_CURRENT"))
        run = self.get(id)
        assert run is not None
        self._notices.say(
            "strategy",
            f"{run.data['manifest']['name']} 已切换到第 {run.data['version'].split('@')[1]} 版",
        )

    def restarted(self) -> None:
        for run in self._store.all("strategy_run"):
            # Still a draft: the version became current just before the engine went down.
            event = "VERSION_CURRENT" if run.state == "draft" else "RESTARTED"
            self._act(run.id, self._move(run.id, event))

    def take_off(self, id: str) -> str:
        effects = self._move(id, "TAKEN_OFF")
        self._orders.withdraw(strategy=id, why="策略下线了")
        self._act(id, effects)
        return "" if effects else "它已经下线了"

    def start(self, id: str) -> str:
        run = self.get(id)
        assert run is not None
        if run.state != "off":
            return "它已经在运行"
        if why := self._keys.problem(run.data["manifest"], run.data["keys"]):
            return why
        self._act(id, self._move(id, "VERSION_CURRENT"))
        return ""

    def _act(self, id: str, effects: tuple[str, ...]) -> None:
        live = self._live.setdefault(id, Live())
        if "start_process" in effects or "replace_process" in effects:
            self._replace(live, self._life(id, live))
        elif "wind_down" in effects:
            self._replace(live, self._end(id, live))
        elif "start_backoff" in effects:
            self._replace(live, self._back_off(id, live))

    def _replace(self, live: Live, work: Any) -> None:
        old = live.task

        async def after_old() -> None:
            if old is not None and old is not asyncio.current_task():
                old.cancel()
                await asyncio.gather(old, return_exceptions=True)
            if live.box is not None:
                await live.box.stop()
                live.box = None
            await work

        live.task = asyncio.create_task(after_old())

    async def _end(self, id: str, live: Live) -> None:
        self._move(id, "EXITED")

    async def _back_off(self, id: str, live: Live) -> None:
        run = self.get(id)
        assert run is not None
        run.data["failures"] += 1
        self._store.save(run)
        await asyncio.sleep(min(300, 2 ** run.data["failures"]))
        self._act(id, self._move(id, "BACKOFF_ENDED"))

    async def _life(self, id: str, live: Live) -> None:
        """One process from its start to its end."""
        run = self.get(id)
        assert run is not None
        manifest = run.data["manifest"]
        event = "EXITED"
        try:
            live.box = await Box.start(
                "strategy",
                self._versions.files(run.data["version"]),
                self._config.data / "packages",
                self._hide,
                self._config.unconfined,
            )
            await self._call(id, live.box, "start")
            self._move(id, "HEARTBEAT")
            loop = asyncio.get_running_loop()
            began = due = loop.time()
            while True:
                live.wake.clear()
                run = self.get(id)
                assert run is not None
                todo = run.data["todo"]
                if not todo:
                    with contextlib.suppress(TimeoutError):
                        async with asyncio.timeout_at(due):
                            await live.wake.wait()
                            continue
                    due = max(due + manifest["every"], loop.time() + 0.5)
                try:
                    method, args = todo[0][:2] if todo else ("tick", [])
                    if todo and not self._try_first(id):
                        continue
                    await self._call(id, live.box, method, *args, first=bool(todo))
                except Failed as e:
                    if todo:
                        self._drop_first(id, _last_line(e))
                    self.write(id, "error", str(e))
                    self._faulty(id)
                if loop.time() - began > 600:
                    self._well(id)
        except Gone as e:
            why = "\n".join((str(e), *(live.box.last_words if live.box else ())))
            self.write(id, "error", why)
            event = "BEAT_LOST" if "in time" in str(e) else "EXITED"
        except (Failed, Refused) as e:
            self.write(id, "error", str(e))
        except OSError as e:
            self.write(id, "error", f"the process could not be started: {e}")
        except Exception as e:
            # A fault of the engine's own: without this the strategy would stand still as running.
            log.exception("strategy %s", id)
            self.write(id, "error", f"the engine failed: {type(e).__name__}: {e}")
        self._act(id, self._move(id, event))

    def _faulty(self, id: str) -> None:
        """Shown at once and told at most once an hour: one that fails and works by turns would
        never be quiet."""
        store, run = self._store, self.get(id)
        health = store.get("strategy_health", id)
        assert run is not None and health is not None
        effects = store.move(health, "FAILED") or ()
        if effects:
            self.report(run)
            # Often it is the venue that takes the key no more, which is said as what it is.
            self._recheck()
        now, told = store.now(), run.data.get("told_faulty_at")
        if "notify" not in effects or (
            told and now - datetime.fromisoformat(told) < timedelta(hours=1)
        ):
            return
        run.data["told_faulty_at"] = iso(now)
        store.save(run)
        self._notices.say(
            "strategy",
            f"{run.data['manifest']['name']} 的代码出错了，日志里有详情",
            about=f"error:{id}",
            page=f"/strategies/{id}?tab=logs",
        )

    def _recheck(self) -> None:
        if self._checking is None or self._checking.done():
            self._checking = asyncio.create_task(self._keys.recheck())

    def _well(self, id: str) -> None:
        run = self.get(id)
        if run is not None and run.data["failures"]:
            run.data["failures"] = 0
            self._store.save(run)

    # One call into the strategy: it sees a snapshot, and what it did is stored whole or not at all.

    def _context(self, run: Thing) -> dict[str, Any]:
        d = run.data
        switch = self._store.get("opens_switch", run.id)
        orders = self._orders.live(run.id)
        return {
            "params": d["params"],
            "memory": d["memory"],
            "state": d["own"],
            "now": self._store.now().isoformat(),
            "opens": switch is None or switch.state == "open",
            "transitions": d["manifest"]["states"]["transitions"],
            "orders": {
                o.id: {"state": o.state, "kind": o.data["kind"], "order": o.data["order"]}
                for o in orders
            },
        }

    def _try_first(self, id: str) -> bool:
        """Counts a try before it is made: what brings the process down is not tried for ever.
        A command is run once at most; how an order ended is told up to three times."""
        run = self.get(id)
        assert run is not None
        first = run.data["todo"][0]
        if first[2] >= (3 if first[0] == "order" else 1):
            self.write(id, "error", f"given up: {first[0]} {str(first[1])[:200]}")
            self._drop_first(id, "它执行到一半挂了")
            return False
        first[2] += 1
        self._store.save(run)
        return True

    def _drop_first(self, id: str, why: str) -> None:
        run = self.get(id)
        assert run is not None
        self._ended(run, False, f"没有做成：{why}")
        self._store.save(run)

    def _ended(self, run: Thing, ok: bool, text: str) -> None:
        """Crosses the first thing off. What came of a command is kept for who asked, across a
        restart too, so that asking again never runs it again."""
        first = run.data["todo"].pop(0)
        if len(first) > 3:
            came = run.data.setdefault("came_of", {})
            came[first[3]] = [ok, text]
            for old in list(came)[:-20]:
                del came[old]
            self._came.set()
            self._came.clear()

    async def _came_of(self, id: str, request: str) -> tuple[bool, str]:
        async def wait() -> tuple[bool, str]:
            while True:
                run = self.get(id)
                assert run is not None
                if found := run.data.get("came_of", {}).get(request):
                    return bool(found[0]), str(found[1])
                await self._came.wait()

        with contextlib.suppress(TimeoutError):
            async with asyncio.timeout(COMMAND_SECONDS):
                return await wait()
        return True, "它收到了，还没有做完。结果看它的页面"

    def _give(self, id: str, method: str, *args: Any, request: str | None = None) -> None:
        """Something for the strategy to do, kept until it has done it, across restarts too."""
        run = self.get(id)
        if run is None or run.state == "off":
            return
        run.data["todo"].append([method, list(args), 0, *([request] if request else [])])
        self._store.save(run)
        live = self._live.get(id)
        if live is not None:
            live.wake.set()

    async def _call(self, id: str, box: Box, method: str, *args: Any, first: bool = False) -> None:
        """`first`: this is the first thing of the strategy's list, crossed off with the answer."""
        run = self.get(id)
        assert run is not None
        prepared: dict[str, dict[str, Any]] = {}

        async def answers(what: str, given: list[Any]) -> Any:
            if what == "read":
                try:
                    venue = await self._venue(run.data["manifest"]["venue"])
                    reader = self._keys.read_key(run.data["keys"]["read"])
                    return await venue.read(given[0], given[1], reader)
                except NoAnswer as e:
                    raise Refused(str(e)) from None
            if what == "propose":
                if prepared:
                    raise Refused("one live order at a time")
                kind, order, why, minutes = given
                made = await self._orders.prepare(id, kind, order, why, minutes)
                prepared[made["id"]] = made
                return made["id"]
            raise Refused(f"no such thing to ask: {what}")

        said = await box.call(
            method, *args, context=self._context(run), answers=answers, seconds=CALL_SECONDS
        )
        try:
            self._store_call(id, said, prepared, first)
        except (KeyError, TypeError, ValueError, Refused) as e:
            self.write(id, "error", f"what {method} did was not stored: {e}")
            self._faulty(id)
            if first:
                self._drop_first(id, "它的代码出错了，日志里有详情")

    def _store_call(
        self, id: str, said: Mapping[str, Any], prepared: dict[str, Any], first: bool
    ) -> None:
        store = self._store
        run = self.get(id)
        assert run is not None
        d, manifest = run.data, run.data["manifest"]
        if len(json.dumps(said["memory"])) > MOST_BYTES or not isinstance(said["memory"], dict):
            raise Refused(f"ctx.memory is a dict of at most {MOST_BYTES} bytes")
        withdrawn: list[str] = []
        with store.tx():
            d["memory"], d["worked_at"] = said["memory"], iso(store.now())
            if first:
                made = next((did[1] for did in said["did"] if did[0] == "propose"), None)
                self._ended(run, True, f"已提出 #{made}，还要你签名" if made else "")
            for did in said["did"][:500]:
                match did:
                    case ["move", event]:
                        self._own(run, event)
                    case ["report", dict() as values]:
                        d["report"] |= values
                    case ["metric", name, int() | float() as value]:
                        if name not in d["metrics"]:
                            raise Refused(f"ui.json shows no metric {name}")
                        if d["funds"] is not None and name == d["funds"]["metric"]:
                            d["has"] = value
                            if d["began"] is None:
                                d["began"] = value
                        at = iso(store.now())
                        store.report(
                            "metric", {"strategy": id, "name": name, "at": at, "value": value}
                        )
                    case ["notify", str() as text]:
                        self._notices.say("alert", f"{manifest['name']}：{text[:500]}")
                    case ["log", str() as text]:
                        self.write(id, "info", text)
                    case ["propose", str() as order]:
                        self._orders.commit(prepared[order])
                    case ["withdraw", str() as order]:
                        withdrawn.append(order)
                    case _:
                        raise Refused(f"nothing the platform knows: {str(did)[:100]}")
            if len(json.dumps(d["report"])) > MOST_BYTES:
                raise Refused(f"a report is at most {MOST_BYTES} bytes")
            store.save(run)
            health = store.get("strategy_health", id)
            if health is not None and health.state == "failing":
                store.move(health, "WORKED")
            if d["began"] is not None:
                version = store.get("package_version", d["version"])
                assert version is not None
                result = round(d["has"] - d["began"], 8)
                if version.data["result"] != result:
                    version.data["result"] = result
                    store.save(version)
                    self._versions.report(version)
            self.report(run)
        for order in withdrawn:
            self._orders.withdraw(strategy=id, id=order, why="策略收回了它")

    def _own(self, run: Thing, event: str) -> None:
        d = run.data
        states = d["manifest"]["states"]
        for t in states["transitions"]:
            if t["on"] == event and d["own"] in t["from"]:
                self._store.record("strategy_own", run.id, event, d["own"], t["to"])
                d["own"], d["own_label"] = t["to"], states["labels"][t["to"]]
                self._store.save(run)
                # Whether another version could take over depends on this state.
                self._versions.report_all(run.id)
                return
        raise Refused(f"{event} from {d['own']} is not declared")

    def write(self, id: str, level: str, text: str) -> None:
        run = self.get(id)
        version = "" if run is None else run.data["version"]
        line = {"strategy": id, "version": version, "at": iso(self._store.now()), "level": level}
        self._store.report("log", {**line, "text": text[:4000]})

    # What comes from outside.

    def order_ended(self, id: str, order: Mapping[str, Any]) -> None:
        self._give(id, "order", dict(order))

    async def command(self, request: str, id: str, name: str, value: Any) -> tuple[bool, str]:
        """A command the owner signed: whether it was done, and what there is to say of it."""
        run = self.get(id)
        if run is not None and name in run.data["manifest"]["commands"]:
            asked = request in run.data.get("came_of", {}) or any(
                request in t[3:] for t in run.data["todo"]
            )
            if not asked:
                if run.state != "running":
                    return False, "它现在没有运行，不能执行"
                self._give(id, "command", name, value, request=request)
            return await self._came_of(id, request)
        why = self._platform_command(id, name)
        return not why, why

    def _platform_command(self, id: str, name: str) -> str:
        store = self._store
        run = self.get(id)
        if run is None:
            return "引擎没有这个策略"
        switch = store.get("opens_switch", id)
        assert switch is not None
        if name in ("pause_open", "resume_open"):
            with store.tx():
                moved = store.move(switch, "PAUSE" if name == "pause_open" else "RESUME")
                self.report(run)
            if name == "pause_open":
                self._orders.withdraw(strategy=id, kind="open", why="你暂停了开仓")
            return "" if moved is not None else "已经是这样了"
        if name == "take_off":
            return self.take_off(id)
        if name == "start":
            return self.start(id)
        return "这个策略没有这个指令"

    def set_params(self, id: str, given: Mapping[str, Any]) -> str:
        """All of them or none: they were signed as one."""
        run = self.get(id)
        if run is None:
            return "引擎没有这个策略"
        declared = run.data["manifest"]["params"]
        for name, value in given.items():
            if name not in declared:
                return f"这个策略没有参数 {name}"
            if not in_range(declared[name], value):
                return f"“{declared[name]['label']}”的这个值不在允许的范围里"
        with self._store.tx():
            run.data["params"] |= given
            self._store.save(run)
            self.report(run)
        labels = "、".join(f"“{declared[name]['label']}”" for name in given)
        self._orders.withdraw(strategy=id, why=f"你改了参数{labels}")
        return ""

    def set_keys(self, id: str, chosen: Mapping[str, Any]) -> str:
        run = self.get(id)
        if run is None:
            return "引擎没有这个策略"
        if why := self._keys.problem(run.data["manifest"], chosen):
            return why
        # What was proposed is to be signed with the key before.
        self._orders.withdraw(strategy=id, why="你换了密钥")
        run = self.get(id)
        assert run is not None
        with self._store.tx():
            run.data["keys"] = {"trade": chosen["trade"], "read": chosen["read"]}
            self._store.save(run)
            self.report(run)
        return ""

    def with_key(self, id: str) -> list[str]:
        """The names of the strategies that run on this key."""
        runs = (r for r in self._store.all("strategy_run") if r.state != "off")
        return [r.data["manifest"]["name"] for r in runs if id in r.data["keys"].values()]

    def tell(self, id: str, sender: str, message: Mapping[str, Any]) -> str:
        """What an agent said to the strategy. Returns why it is not heard, or an empty text."""
        run = self.get(id)
        if run is None or run.state != "running":
            return "this strategy is not running"
        if run.data["manifest"]["kind"] != "agent":
            return "only a strategy of kind agent hears an agent"
        if len(run.data["todo"]) >= 20:
            return "it has not caught up with what it was told before"
        self._give(id, "hear", sender, dict(message))
        return ""

    async def stop(self) -> None:
        tasks = [v.task for v in self._live.values() if v.task is not None]
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for v in self._live.values():
            if v.box is not None:
                await v.box.stop()
