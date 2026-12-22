"""The key library. A read-only key is kept as the phone sealed it and opened only to read; a
trade key never comes here: the phone proves it with one signed question the engine passes on."""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Callable, Mapping
from typing import Any

from engine.box import Failed, Gone, Refused
from engine.notify import Notices
from engine.owner import hash_of
from engine.seal import Seal
from engine.store import Store, Thing
from engine.venue import GetVenue, NoAnswer, ReadKey, Venue

log = logging.getLogger("engine.keys")
ROLES = {"trade": "交易", "read": "只读"}


def fingerprint(api_key: str) -> str:
    return hashlib.sha256(api_key.encode()).hexdigest()


class Keys:
    def __init__(self, store: Store, seal: Seal, notices: Notices, venue: GetVenue) -> None:
        self._store = store
        self._seal = seal
        self._notices = notices
        self._venue = venue
        #: Why a key cannot go, with those that go too: what still uses it. Set by the engine.
        self.used: Callable[[str, set[str]], str] = lambda id, going: ""
        #: Tells the strategies on a key that it changed, and gives their names. Set by the engine.
        self.changed: Callable[[str], list[str]] = lambda id: []

    def _report(self, k: Thing) -> None:
        shown = ("name", "role", "venue", "account", "account_name", "main", "label", "reason")
        data = {name: k.data[name] for name in shown}
        self._store.report("key", {"id": k.id, "state": k.state, **data})

    def report_all(self) -> None:
        for k in self._store.all("exchange_key"):
            self._report(k)

    # Adding.

    async def add(self, r: Mapping[str, Any], sealed: Mapping[str, str] | None) -> str:
        """Takes a key in after the venue said what it is. Returns why not, or an empty text."""
        store = self._store
        k = store.get("exchange_key", r["target"])
        if k is not None and k.state != "checking":
            return "" if k.state == "usable" else k.data["reason"]
        if k is None:
            data = {name: r[name] for name in ("name", "role", "venue")}
            blank = {"account": "", "account_name": "", "main": False, "label": "", "reason": ""}
            k = store.create("exchange_key", r["target"], {**data, **blank, "sealed": None})
        found: dict[str, Any] = {}
        try:
            why = self._taken(k.data["name"], k.id) if k.data["name"] else ""
            if not why:
                why, found = await self._check(k, r, sealed or {})
        except NoAnswer as e:
            log.warning("key %s: %s", k.id, e)
            broken = "does not run" in str(e) or "no approved version" in str(e)
            why = "交易所包不能用，先换一个版本" if broken else "交易所没有回应，请重新添加"
        except (Refused, Failed, Gone, KeyError, TypeError, ValueError) as e:
            log.warning("key %s: %s", k.id, type(e).__name__)
            why, found = "交易所包看不懂这把密钥的回应", {}
        with store.tx():
            if why:
                store.move(k, "REFUSED", reason=why, sealed=None)
            else:
                store.move(k, "CONFIRMED", **found)
            self._report(k)
        return why

    async def _who(self, venue: Venue, raw: Any) -> dict[str, Any]:
        """Whose key it is, or that the venue refuses it for good. Anything else is no answer."""
        said: dict[str, Any] = await venue.ask("read_identity", raw)
        if "unknown" in said:
            raise NoAnswer(f"the venue said {str(said['unknown'])[:80]} of the key")
        return said

    def _taken(self, name: str, id: str) -> str:
        for k in self._store.all("exchange_key", "checking", "usable"):
            if k.id != id and k.data["name"] == name:
                return f"已经有一把叫“{name}”了，换个名字"
        return ""

    async def _check(
        self, k: Thing, r: Mapping[str, Any], sealed: Mapping[str, str]
    ) -> tuple[str, dict[str, Any]]:
        venue = await self._venue(k.data["venue"])
        # Bound to this key's own entry, so a sealed key cannot be moved to another role.
        bound = hash_of({"key": k.id, "role": k.data["role"], "venue": k.data["venue"]})
        try:
            opened = self._seal.open(sealed, bound)
        except Exception:
            return "密钥的内容打不开，请重新添加", {}
        path = venue.manifest["identity"]
        if k.data["role"] == "read":
            read_key = ReadKey(**opened)
            raw = await venue.read(path, {}, read_key)
            api_key = read_key.key
        else:
            headers = venue.algorithm.headers
            if set(opened) != set(headers) or opened[venue.algorithm.stamp] != r["signed_at"]:
                return "签名的格式不对，请重新添加", {}
            raw = await venue.fetch(path, opened)
            api_key = opened[venue.algorithm.name]
        said = await self._who(venue, raw)
        if said.get("refused"):
            return str(said["refused"])[:200], {}
        may, main = set(said["can"]), bool(said["main"])
        if k.data["role"] == "read" and may != {"read"}:
            return "这把密钥不只能读，请换一把只读的", {}
        if k.data["role"] == "trade":
            if "withdraw" in may:
                return "这把密钥可以提币，请去掉提币权限", {}
            if "trade" not in may:
                return "这把密钥不能交易", {}
            if not said["bound"]:
                return "这把密钥没有绑定 IP，请绑定引擎的出口 IP", {}
        mark = fingerprint(api_key)
        account = str(said["account"])
        for other in self._store.all("exchange_key", "usable", "dead"):
            if other.data.get("mark") == mark and other.data["role"] == k.data["role"]:
                return f"密钥库里已经有这把了，叫“{other.data['name']}”", {}
        label = str(said.get("label", "")).strip()[:40]
        return "", {
            "name": k.data["name"] or self._name(label, k),
            "account": account,
            "account_name": self._account_name(venue.manifest["id"], account),
            "main": main,
            "label": label,
            "mark": mark,
            "sealed": dict(sealed) if k.data["role"] == "read" else None,
        }

    def _name(self, label: str, k: Thing) -> str:
        """For a key the owner did not name: the venue's own name, or its role and a number."""
        if label and not self._taken(label, k.id):
            return label
        role, n = ROLES[k.data["role"]], 1
        while self._taken(f"{role} {n}", k.id):
            n += 1
        return f"{role} {n}"

    def _account_name(self, venue: str, account: str) -> str:
        for k in self._store.all("exchange_key", "usable", "dead"):
            if (k.data["venue"], k.data["account"]) == (venue, account):
                return str(k.data["account_name"])
        return ""

    def restarted(self) -> None:
        """What was being checked was signed for a moment that has passed."""
        for k in self._store.all("exchange_key", "checking"):
            with self._store.tx():
                self._store.move(k, "REFUSED", reason="引擎重启了，请重新添加", sealed=None)
                self._report(k)

    # Using.

    def read_key(self, id: str | None) -> ReadKey | None:
        k = None if id is None else self._store.get("exchange_key", id)
        if k is None or k.state != "usable" or k.data["sealed"] is None:
            return None
        bound = hash_of({"key": k.id, "role": k.data["role"], "venue": k.data["venue"]})
        return ReadKey(**self._seal.open(k.data["sealed"], bound))

    def account(self, id: str) -> str:
        k = self._store.get("exchange_key", id)
        return "" if k is None else str(k.data["account"])

    def account_name(self, id: str) -> str:
        """What the owner calls the account, or its number at the venue."""
        k = self._store.get("exchange_key", id)
        return "" if k is None else str(k.data["account_name"] or k.data["account"])

    def another(self, id: str, besides: set[str]) -> str | None:
        """A usable read-only key of the same account, other than these."""
        k = self._store.get("exchange_key", id)
        if k is None:
            return None
        return next(
            (
                o.id
                for o in self._store.all("exchange_key", "usable")
                if o.id not in besides
                and o.data["role"] == "read"
                and (o.data["venue"], o.data["account"]) == (k.data["venue"], k.data["account"])
            ),
            None,
        )

    def signs(self, id: str, api_key: str) -> bool:
        """Whether this is the trade key the library knows by that entry."""
        k = self._store.get("exchange_key", id)
        return k is not None and k.state == "usable" and k.data["mark"] == fingerprint(api_key)

    def problem(self, manifest: Mapping[str, Any], chosen: Mapping[str, Any]) -> str:
        """Why a strategy cannot run on these keys, or an empty text."""
        accounts = set()
        for role, word in ROLES.items():
            id = chosen.get(role)
            if id is None:
                if manifest["trades"]:
                    return f"要选一把{word}密钥"
                continue
            k = self._store.get("exchange_key", id)
            if k is None or k.state != "usable" or k.data["role"] != role:
                return f"{word}密钥不能用，换一把"
            if k.data["venue"] != manifest["venue"]:
                return f"{word}密钥不是这个交易所的"
            accounts.add(k.data["account"])
        if chosen.get("trade") is not None and not manifest["trades"]:
            return "这个策略没有下单权限，不需要交易密钥"
        return "两把密钥要来自同一个账户" if len(accounts) > 1 else ""

    # Looking after them.

    def rename(self, target: str, name: str) -> str:
        """A key by its id, or an account as `account:<venue>:<its number at the venue>`."""
        store = self._store
        if target.startswith("account:"):
            keys, field = self._of(target), "account_name"
        else:
            one = store.get("exchange_key", target)
            keys, field = [] if one is None else [one], "name"
            if why := self._taken(name, target):
                return why
        with store.tx():
            for k in keys:
                k.data[field] = name
                store.save(k)
                self._report(k)
        return "" if keys else "密钥库里没有这一项"

    def _of(self, account: str) -> list[Thing]:
        _, venue, number = account.split(":", 2)
        return [
            k
            for k in self._store.all("exchange_key", "usable", "dead")
            if (k.data["venue"], k.data["account"]) == (venue, number)
        ]

    def remove(self, target: str) -> str:
        """A key, or every key of an account: all of them or none."""
        one = None if target.startswith("account:") else self._store.get("exchange_key", target)
        keys = self._of(target) if target.startswith("account:") else [one] if one else []
        if not keys:
            return "密钥库里没有这一项"
        for k in keys:
            # A dead one reads nothing any more, so nothing but a strategy can still need it.
            if why := self.used(k.id, {k.id for k in keys}):
                return why
        with self._store.tx():
            for k in keys:
                if self._store.move(k, "REMOVED", sealed=None) is None:
                    return "这把密钥已经不在了"
                self._report(k)
        return ""

    async def recheck(self) -> None:
        """Asks the venue about the keys the engine can ask with; no answer changes nothing."""
        for k in self._store.all("exchange_key", "usable"):
            key = self.read_key(k.id)
            if key is None:
                continue
            try:
                venue: Venue = await self._venue(k.data["venue"])
                raw = await venue.read(venue.manifest["identity"], {}, key)
                said = await self._who(venue, raw)
            except (NoAnswer, Refused, Failed, Gone) as e:
                log.warning("key %s: %s", k.id, type(e).__name__)
                continue
            if why := said.get("refused"):
                with self._store.tx():
                    self._store.move(k, "VENUE_REFUSED", reason=str(why)[:200])
                    self._report(k)
                    names = "、".join(self.changed(k.id))
                    hit = f"。{names} 要换一把才能继续下单" if names else ""
                    self._notices.say(
                        "key", f"密钥“{k.data['name']}”失效了：{why}{hit}", page="/keys"
                    )
