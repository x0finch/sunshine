"""Messages to the owner. The console sends them to his Telegram; the engine only hands them over,
once each, with everything else it tells the console."""

from __future__ import annotations

import re
from typing import Literal

from engine.config import Config
from engine.store import Store, iso

Topic = Literal["order", "code", "strategy", "alert", "key"]
#: What Telegram would make a link of: with a scheme, or a bare name with an ending.
ADDRESS = re.compile(
    r"[a-z][a-z0-9+.-]*://\S+|(?<![\w.])(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?(?:/\S*)?", re.IGNORECASE
)


class Notices:
    def __init__(self, store: Store, config: Config) -> None:
        self._store = store
        self._config = config

    def say(
        self,
        topic: Topic,
        text: str,
        *,
        about: str | None = None,
        page: str = "",
        asks: bool = False,
    ) -> None:
        """Hands over a message, with the page of the console that shows what it is about.
        One that `asks` for a decision waits among the approvals, so the console does not list it
        as news; Telegram gets it like any other.
        Those `about` the same thing that still wait to be sent become one."""
        # A strategy or an agent wrote part of it, and a link of theirs could pass for the one
        # where to sign.
        text = ADDRESS.sub("（网址已去掉）", text)
        if page:
            text = f"{text} {self._config.origin}{page}"
        store = self._store
        with store.tx():
            said = {"topic": topic, "asks": asks, "text": text, "about": about}
            id = f"n{store.next('notice')}"
            store.report("notice", {"id": id, **said, "at": iso(store.now())})
