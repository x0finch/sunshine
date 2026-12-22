"""Orders: from a strategy's proposal to the venue's last word.

What holds here whatever happens: nothing is sent that the owner did not sign exactly; a signed
request is sent once; no answer is never taken for a no; the limits are the engine's own.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
from collections.abc import Callable, Mapping
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any

from engine.box import Failed, Gone, Refused
from engine.config import Config
from engine.keys import Keys
from engine.notify import Notices
from engine.owner import hash_of
from engine.seal import Seal
from engine.store import Store, Thing, iso
from engine.venue import GetVenue, NoAnswer, ReadKey, Venue

log = logging.getLogger("engine.orders")

OPEN = ("waiting", "recorded", "sent", "checking", "resign")
AT_VENUE = ("recorded", "sent", "checking")
# The venue's clock and ours may differ a little, and a request takes time to arrive.
MARGIN = 5
LONGEST_MINUTES = 24 * 60
POLL_SECONDS = 2.0


def _amount(text: Any) -> Decimal | None:
    try:
        value = Decimal(str(text))
    except InvalidOperation:
        return None
    return value if value.is_finite() else None


class Orders:
    def __init__(
        self,
        store: Store,
        config: Config,
        seal: Seal,
        notices: Notices,
        keys: Keys,
        venue: GetVenue,
        venue_version: GetVenue,
    ) -> None:
        self._store = store
        self._config = config
        self._seal = seal
        self._notices = notices
        self._keys = keys
        self._venue = venue
        self._venue_version = venue_version
        self._tasks: set[asyncio.Task[None]] = set()
        #: Told when an order of a strategy ended.
        self.ended: Callable[[str, Mapping[str, Any]], None] = lambda strategy, order: None
        self.changed: Callable[[], None] = lambda: None

    # The limit.

    def held(self) -> Decimal:
        """The largest loss of everything sent and still held, reserved before sending."""
        orders = self._store.all("order", *AT_VENUE, "filled")
        return sum((Decimal(o.data["loss"]) for o in orders if o.data["holds"]), Decimal(0))

    def _reader(self, o: Thing) -> ReadKey | None:
        """The key it was proposed with, or another of that account once that one is gone."""
        id = o.data["reader"]
        return self._keys.read_key(id) or self._keys.read_key(self._keys.another(id))

    def needs_key(self, id: str) -> bool:
        """Whether an order still has to be looked up, or its position read, with this key."""
        orders = self._store.all("order", *OPEN, "filled")
        ours = (o for o in orders if id in (o.data["reader"], o.data["shown"]["key"]))
        return any(o.state != "filled" or o.data["holds"] for o in ours)

    # A strategy proposes.

    def live(self, strategy: str) -> list[Thing]:
        return [o for o in self._store.all("order", *OPEN) if o.data["strategy"] == strategy]

    async def prepare(
        self, strategy: str, kind: Any, order: Any, why: str, minutes: float
    ) -> dict[str, Any]:
        """Everything of an order but storing it. Raises Refused with why, for the strategy."""
        store = self._store
        run = store.get("strategy_run", strategy)
        assert run is not None
        manifest = run.data["manifest"]
        if not manifest["trades"]:
            raise Refused("这个策略没有下单权限")
        if kind not in ("open", "close"):
            raise Refused('kind is "open" or "close"')
        switch = store.get("opens_switch", strategy)
        if kind == "open" and switch is not None and switch.state == "paused":
            raise Refused("已暂停开仓")
        if self.live(strategy):
            raise Refused("上一张单还没有结束，一次只能有一张")
        if not why.strip() or len(why) > 400:
            raise Refused("要写明理由，1 到 400 个字")
        if not isinstance(order, dict):
            raise Refused("an order is a dict the venue package understands")
        chosen = run.data["keys"]
        if self._keys.problem(manifest, chosen):
            raise Refused("这个策略的密钥不能用了，先给它换一把")
        reader = self._keys.read_key(chosen["read"])
        try:
            venue = await self._venue(manifest["venue"])
            wanted = await venue.ask("needs", order)
            facts = {name: await venue.look(where, reader) for name, where in wanted.items()}
            described = await venue.ask("describe", order, facts)
            if kind == "close":
                loss, position = Decimal(0), await self._closes(venue, order, reader)
            else:
                stated = _amount(await venue.ask("max_loss", order, facts))
                if stated is None or stated <= 0:
                    raise Refused("算不出这张单最多亏多少，不能提")
                loss, position = stated, "开仓"
            at_venue = f"sun{secrets.token_hex(10)}"
            request = await venue.ask("request", order, at_venue, facts)
        except (NoAnswer, Failed, Gone) as e:
            raise Refused(f"交易所没有回应：{str(e)[-300:]}") from None
        problem = venue.request_problem(request)
        if problem is not None:
            raise Refused(problem)
        if loss > self._config.order_limit:
            raise Refused(f"最多亏 ${loss}，超过了单笔上限 ${self._config.order_limit}")
        now = store.now()
        keep = min(max(minutes, 2), LONGEST_MINUTES)
        id = str(store.next("order"))
        shown = {
            "id": id,
            "venue": venue.manifest["name"],
            "key": chosen["trade"],
            "account": self._keys.account_name(chosen["trade"]),
            "strategy": manifest["name"],
            "demo": self._config.demo,
            "algorithm": venue.manifest["algorithm"],
            "window": venue.window,
            "title": str(described["title"])[:120],
            "legs": [
                {k: str(leg[k])[:120] for k in ("side", "name", "size", "price")}
                for leg in described["legs"]
            ],
            "price": str(described["price"])[:120],
            "loss": str(loss),
            "position": position,
            "expires_at": iso(now + timedelta(minutes=keep)),
            "request": request,
        }
        return {
            "id": id,
            "strategy": strategy,
            "version": run.data["version"],
            "venue": venue.version,
            "reader": chosen["read"],
            "kind": kind,
            "order": order,
            "why": why.strip(),
            "shown": shown,
            "hash": hash_of(shown).hex(),
            "created_at": iso(now),
            "note": "",
            "fill": "",
            "window_ends": None,
            "loss": str(loss),
            "holds": False,
            "at_venue": at_venue,
        }

    async def _closes(self, venue: Venue, order: Mapping[str, Any], reader: ReadKey | None) -> str:
        """What the position becomes. Raises when the order would do more than close it."""
        change = _amount(await venue.ask("change", order))
        answer = await venue.look(await venue.ask("position", order), reader)
        held = _amount(await venue.ask("held", order, answer))
        if change is None or held is None:
            raise Refused("读不到现在的持仓")
        if held == 0 or change == 0 or (held > 0) == (change > 0) or abs(change) > abs(held):
            raise Refused(f"平仓数量超过了现在的持仓（{held}）")
        return f"{held.normalize():f} → {(held + change).normalize():f}"

    def commit(self, prepared: dict[str, Any]) -> None:
        with self._store.tx():
            thing = self._store.create("order", prepared["id"], prepared)
            self.report(thing)
            shown = prepared["shown"]
            name = self._name(thing)
            loss = "" if prepared["kind"] == "close" else f"，最多亏 ${shown['loss']}"
            self._notices.say(
                f"{name} 要下单：{shown['title']}，{shown['price']}{loss}。",
                link=f"{self._config.sign_origin}/#{thing.id}",
            )

    def _name(self, order: Thing) -> str:
        run = self._store.get("strategy_run", order.data["strategy"])
        assert run is not None
        return str(run.data["manifest"]["name"])

    def report(self, o: Thing) -> None:
        shown = ("strategy", "version", "kind", "why", "shown", "hash", "created_at", "note")
        data = {k: o.data[k] for k in (*shown, "fill", "window_ends")}
        self._store.report("order", {"id": o.id, "state": o.state, **data})

    def _move(
        self, o: Thing, event: str, guards: Mapping[str, bool] | None = None, **ch: Any
    ) -> tuple[str, ...]:
        """Moves an order, reports it and runs what the move asks for that needs no waiting."""
        store = self._store
        with store.tx():
            before = o.state
            effects = store.move(o, event, guards, **ch)
            if effects is None:
                return ()
            if "release_limit" in effects:
                o.data["holds"] = False
                store.save(o)
            self.report(o)
            title = f"{self._name(o)}：{o.data['shown']['title']}"
            if "ask_for_signature" in effects:
                self._notices.say(
                    f"{title}，没有成交，要再签一次。", link=f"{self._config.sign_origin}/#{o.id}"
                )
            if event == "EXPIRED" and before != o.state:
                self._notices.say(f"{title}，没有签名，过期作废了", page=f"/orders/{o.id}")
            if event == "NO_ANSWER" and before != o.state:
                self._notices.say(
                    f"{title}，发出后交易所没有回复。引擎在查询，不会重发", page=f"/orders/{o.id}"
                )
            if "notify" in effects:
                said = f"已成交，{o.data['fill']}" if o.state == "filled" else "没有成交"
                note = f"（{o.data['note']}）" if o.state != "filled" and o.data["note"] else ""
                self._notices.say(f"{title}，{said}{note}", page=f"/orders/{o.id}")
            if "tell_strategy" in effects:
                told = {k: o.data[k] for k in ("kind", "order", "fill")}
                self.ended(o.data["strategy"], {"id": o.id, "state": o.state, **told})
        if before != o.state:
            log.info("order %s: %s -> %s", o.id, before, o.state)
        if "query_venue" in effects or "query_later" in effects:
            self._watch(o.id)
        self.changed()
        return effects

    # The owner signs.

    async def sign(self, request: Mapping[str, Any], sealed: Mapping[str, str]) -> str:
        """Records and sends what the phone signed. Returns why not, or an empty text."""
        store = self._store
        o = store.get("order", request["target"])
        if o is None:
            return "引擎没有这张订单"
        if o.data.get("signed_by") == request["id"]:
            return ""  # Taken before a restart cut the answer off.
        if o.state not in ("waiting", "resign"):
            return f"这张单现在是“{store.machines.label('order', o.state)}”，不能签名"
        if request["hash"] != o.data["hash"]:
            return "签名的内容和引擎的建议单不一样，没有发送"
        signed_at = datetime.fromisoformat(request["signed_at"])
        try:
            signed = self._seal.open(sealed, bytes.fromhex(o.data["hash"]))
        except Exception:
            return "签名的内容打不开，没有发送"
        venue = await self._venue_version(o.data["venue"])
        algorithm = venue.algorithm
        fits = isinstance(signed, dict) and set(signed) == set(algorithm.headers)
        if not fits or signed[algorithm.stamp] != request["signed_at"]:
            return "签名的格式不对，没有发送"
        if not self._keys.signs(o.data["shown"]["key"], signed[algorithm.name]):
            return "签名用的不是这个策略的交易密钥，没有发送"
        if o.data["kind"] == "close":
            try:
                await self._closes(venue, o.data["order"], self._reader(o))
            except (Refused, NoAnswer, Failed, Gone) as e:
                log.warning("order %s: %s", o.id, e)
                return "现在的持仓和这张平仓单对不上，没有发送"
        # Nothing below waits, so two orders signed at once cannot both take the last of the limit.
        o = store.get("order", o.id)
        assert o is not None
        why = self._refusal(o, signed_at, venue.window)
        ends = signed_at + timedelta(seconds=venue.window)
        if why:
            self._move(o, "SIGNED", {"acceptable": False}, note=why)
            return why
        effects = self._move(
            o,
            "SIGNED",
            {"acceptable": True},
            note="",
            signed_by=request["id"],
            window_ends=iso(ends),
            holds=o.data["kind"] == "open",
        )
        if "send_request" not in effects:
            return "这张单已经不能签名"
        self._run(o.id, self._send(o, venue, signed, signed_at))
        return ""

    def _refusal(self, o: Thing, signed_at: datetime, window: int) -> str:
        store, config = self._store, self._config
        now = store.now()
        stop = store.get("emergency_stop", "engine")
        if stop is None or stop.state == "stopped":
            return "紧急停止中，引擎不发送订单"
        if not config.trading:
            return "引擎没有打开交易（TRADING_ENABLED）"
        if datetime.fromisoformat(o.data["shown"]["expires_at"]) - now < timedelta(seconds=window):
            return f"建议单的剩余时间不够 {window} 秒"
        if abs((now - signed_at).total_seconds()) > window - MARGIN:
            return "签名太旧了，请再签一次"
        if o.data["kind"] == "open":
            switch = store.get("opens_switch", o.data["strategy"])
            if switch is not None and switch.state == "paused":
                return "这个策略暂停了开仓"
            if self.held() + Decimal(o.data["loss"]) > config.total_limit:
                return f"超过总限额 ${config.total_limit}（已占用 ${self.held()}）"
        return ""

    async def _send(self, o: Thing, venue: Venue, signed: Mapping[str, str], at: datetime) -> None:
        answer: dict[str, Any] = {"result": "unknown", "text": ""}
        try:
            raw = await venue.send(o.data["shown"]["request"], signed, at)
            answer = await venue.ask("read_send", raw)
        except NoAnswer as e:
            log.warning("order %s: no answer to sending: %s", o.id, e)
        except Exception as e:
            # Whatever failed here, the request may have arrived.
            log.warning("order %s: the answer could not be read: %s", o.id, type(e).__name__)
        self._move(o, "SEND_DONE")
        result, note = answer.get("result"), str(answer.get("text", ""))[:200]
        if result in ("refused", "expired"):
            self._move(o, "REFUSED", {"signature_expired": result == "expired"}, note=note)
        elif result == "taken":
            await self._look(o)
            if o.state == "sent":
                self._watch(o.id)
        else:
            self._move(o, "NO_ANSWER")

    # Looking an order up, never sending it again.

    async def _look(self, o: Thing) -> None:
        """Asks the venue once what became of the order."""
        ends = datetime.fromisoformat(o.data["window_ends"])
        # Read before asking: "not there" counts only when asked after the window had closed.
        closed = self._store.now() > ends + timedelta(seconds=MARGIN)
        try:
            venue = await self._venue_version(o.data["venue"])
            where = await venue.ask("lookup", o.data["order"], o.data["at_venue"])
            raw = await venue.look(where, self._reader(o))
            found = await venue.ask("read_lookup", raw)
        except Exception as e:
            log.warning("order %s: looking it up failed: %s", o.id, type(e).__name__)
            found = {"result": "unknown"}
        result = found.get("result")
        if result == "filled":
            fill = str(found.get("fill", ""))[:120]
            at = iso(self._store.now())
            self._move(o, "FILL_FOUND", fill=fill, note="", filled_at=at)
        elif result == "canceled":
            self._move(o, "CANCEL_FOUND", note=str(found.get("text", ""))[:200])
        elif o.state == "checking":
            if result == "absent":
                self._move(o, "NOT_FOUND", {"request_window_closed": closed})
            else:
                self._move(o, "QUERY_FAILED")
        elif closed:
            self._move(o, "NO_ANSWER")

    def _run(self, id: str, work: Any) -> None:
        async def guarded() -> None:
            try:
                await work
            except Exception:
                log.exception("order %s", id)

        self._keep(asyncio.create_task(guarded(), name=f"send-{id}"))

    def _watch(self, id: str) -> None:
        """Keeps asking until the order has ended; one watcher per order."""
        if any(t.get_name() == f"watch-{id}" for t in self._tasks):
            return

        async def watch() -> None:
            while True:
                await asyncio.sleep(POLL_SECONDS)
                o = self._store.get("order", id)
                if o is None or o.state not in ("sent", "checking"):
                    return
                try:
                    await self._look(o)
                except Exception:
                    log.exception("order %s", id)

        self._keep(asyncio.create_task(watch(), name=f"watch-{id}"))

    def _keep(self, task: asyncio.Task[None]) -> None:
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    # Everything else that ends an order.

    def reject(self, id: str) -> str:
        o = self._store.get("order", id)
        if o is None:
            return "引擎没有这张订单"
        before = o.state
        if not self._move(o, "REJECTED"):
            return f"这张单现在是“{self._store.machines.label('order', before)}”，不能拒绝"
        return ""

    def withdraw(
        self,
        *,
        strategy: str | None = None,
        kind: str | None = None,
        id: str | None = None,
        venue: str | None = None,
        why: str,
    ) -> int:
        """How many it was."""
        gone = 0
        for o in self._store.all("order", "waiting", "resign"):
            d = o.data
            wanted = (strategy, kind, id, venue)
            if all(
                w is None or w == h
                for w, h in zip(
                    wanted, (d["strategy"], d["kind"], o.id, d["venue"].split("@")[0]), strict=True
                )
            ):
                self._move(o, "WITHDRAWN", note=why)
                gone += 1
        return gone

    def stopped(self) -> None:
        for o in self._store.all("order", "recorded"):
            self._move(o, "STOPPED")

    def lifted(self) -> None:
        """Why the last signature was not taken no longer holds."""
        for o in self._store.all("order", "waiting", "resign"):
            if o.data["note"]:
                o.data["note"] = ""
                self._store.save(o)
                self.report(o)

    def restarted(self) -> None:
        """After a restart nothing is sent again: what may be at the venue is looked up."""
        for o in self._store.all("order", *AT_VENUE):
            self._move(o, "RESTARTED")

    def expire(self) -> None:
        now = self._store.now()
        for o in self._store.all("order", "waiting", "resign"):
            if datetime.fromisoformat(o.data["shown"]["expires_at"]) <= now:
                self._move(o, "EXPIRED")

    async def settle(self) -> None:
        """Gives back the part of the limit that the venue's positions no longer need."""
        together: dict[str, tuple[Venue, list[tuple[Decimal, Thing]]]] = {}
        for o in self._store.all("order", "filled"):
            if not o.data["holds"]:
                continue
            try:
                venue = await self._venue_version(o.data["venue"])
                where = await venue.ask("position", o.data["order"])
                size = _amount(await venue.ask("change", o.data["order"]))
            except Exception as e:
                log.warning("order %s: its position is not known: %s", o.id, type(e).__name__)
                continue
            account = self._keys.account(o.data["reader"])
            place = json.dumps([venue.manifest["id"], account, where], sort_keys=True)
            together.setdefault(place, (venue, []))[1].append((abs(size or Decimal(0)), o))
        for venue, orders in together.values():
            await self._settle(venue, orders)

    async def _settle(self, venue: Venue, orders: list[tuple[Decimal, Thing]]) -> None:
        """All of one instrument. What is left there may be of any of them, so the dearest are
        taken to be the ones still held."""
        now = self._store.now()
        for _, o in orders:
            filled_at = o.data.get("filled_at")
            # The venue may not count a fill this fresh yet.
            if filled_at and now - datetime.fromisoformat(filled_at) < timedelta(seconds=30):
                return
        order = orders[0][1]
        try:
            answer = await venue.look(
                await venue.ask("position", order.data["order"]), self._reader(order)
            )
            held = _amount(await venue.ask("held", order.data["order"], answer))
        except Exception as e:
            log.warning("order %s: its position could not be read: %s", order.id, type(e).__name__)
            return
        if held is None or any(size == 0 for size, _ in orders):
            return
        left = abs(held)
        for size, o in sorted(
            orders, key=lambda x: Decimal(x[1].data["loss"]) / x[0], reverse=True
        ):
            if left <= 0:
                o.data["holds"] = False
                self._store.save(o)
                self.changed()
            left -= size

    async def stop(self) -> None:
        tasks = list(self._tasks)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
