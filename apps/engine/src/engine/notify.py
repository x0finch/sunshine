"""Messages to the owner's Telegram. Only out: the engine reads nothing there."""

from __future__ import annotations

import logging
import re
from typing import Any, Literal

import httpx

from engine.config import Config
from engine.store import Store, Thing, iso

log = logging.getLogger("engine.notify")
RETRIES = 6
Topic = Literal["order", "code", "strategy", "alert", "key"]
#: What Telegram would make a link of: with a scheme, or a bare name with an ending.
ADDRESS = re.compile(
    r"[a-z][a-z0-9+.-]*://\S+|(?<![\w.])(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:/\S*)?", re.IGNORECASE
)


class Notices:
    def __init__(self, store: Store, config: Config, http: httpx.AsyncClient) -> None:
        self._store = store
        self._config = config
        self._http = http

    def say(
        self,
        topic: Topic,
        text: str,
        *,
        about: str | None = None,
        page: str = "",
        asks: bool = False,
    ) -> None:
        """Queues a message, with what it is about and the page of the console that shows it.
        One that `asks` for a decision waits among the approvals, so the console does not list it
        as news; Telegram gets it like any other.
        While one about the same thing still waits, the two are one."""
        # A strategy or an agent wrote part of it, and a link of theirs could pass for the one
        # where to sign.
        text = ADDRESS.sub("（网址已去掉）", text)
        if page:
            text = f"{text} {self._config.origin}{page}"
        store = self._store
        with store.tx():
            if about is not None:
                for t in store.all("notice", "pending"):
                    if t.data["about"] == about:
                        store.move(t, "REPEATED")
                        self._report(t)
                        text, count = t.data["text"], t.data["count"] + 1
                        break
                else:
                    count = 1
            else:
                count = 1
            id = f"n{store.next('notice')}"
            at = iso(store.now())
            data = {"text": text, "about": about, "count": count, "tries": 0, "at": at, "due": at}
            data |= {"topic": topic, "asks": asks}
            self._report(store.create("notice", id, data))

    def _report(self, t: Thing) -> None:
        shown: dict[str, Any] = {k: t.data[k] for k in ("topic", "asks", "text", "count", "at")}
        self._store.report("notice", {"id": t.id, "state": t.state, **shown})

    async def run_once(self) -> None:
        now = iso(self._store.now())
        for t in self._store.all("notice", "pending", "retrying"):
            if t.data["due"] <= now:
                await self._send(t)

    async def _send(self, t: Thing) -> None:
        config, store = self._config, self._store
        count = t.data["count"]
        text = (f"（{count} 次）" if count > 1 else "") + t.data["text"]
        ok = False
        if config.telegram_token:
            url = f"{config.telegram_url}/bot{config.telegram_token}/sendMessage"
            try:
                r = await self._http.post(
                    url, json={"chat_id": config.telegram_chat, "text": text}, timeout=10
                )
                ok = r.status_code == 200
            except httpx.HTTPError as e:
                # The address holds the bot's token, so only the kind of failure is logged.
                log.warning("Telegram: %s", type(e).__name__)
        with store.tx():
            if ok:
                store.move(t, "ACCEPTED")
            else:
                tries = t.data["tries"] + 1
                wait = min(600, 5 * 4 ** (tries - 1))
                due = iso(
                    store.now().fromtimestamp(store.now().timestamp() + wait, store.now().tzinfo)
                )
                store.move(t, "ERROR", {"tries_left": tries < RETRIES}, tries=tries, due=due)
            self._report(t)
