"""Messages to the owner's Telegram. Only out: the engine reads nothing there."""

from __future__ import annotations

import logging
from typing import Any

import httpx

from engine.config import Config
from engine.store import Store, Thing, iso

log = logging.getLogger("engine.notify")
RETRIES = 6


class Notices:
    def __init__(self, store: Store, config: Config, http: httpx.AsyncClient) -> None:
        self._store = store
        self._config = config
        self._http = http

    def say(self, text: str, *, about: str | None = None) -> None:
        """Queues a message. While one about the same thing still waits, the two are one."""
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
            self._report(store.create("notice", id, data))

    def _report(self, t: Thing) -> None:
        shown: dict[str, Any] = {k: t.data[k] for k in ("text", "count", "at")}
        self._store.report("notice", {"id": t.id, "state": t.state, **shown})

    async def run_once(self) -> None:
        now = iso(self._store.now())
        for t in self._store.all("notice", "pending", "retrying"):
            if t.data["due"] <= now:
                await self._send(t)

    async def _send(self, t: Thing) -> None:
        config, store = self._config, self._store
        count = t.data["count"]
        text = t.data["text"] + (f"（{count} 次）" if count > 1 else "")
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
