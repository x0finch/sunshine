from __future__ import annotations

import logging
import queue
import re
import threading
from html import unescape
from typing import Any

import httpx

from arb.control.telegram import inline_keyboard
from arb.control.types import Keyboard

log = logging.getLogger(__name__)

TELEGRAM_API = "https://api.telegram.org"
HTTP_TIMEOUT_SECS = 10.0
MAX_QUEUED = 500
HTTP_BAD_REQUEST = 400
TAG = re.compile(r"</?(?:b|i|u|s|code|pre)>")


class Outbox:
    """Sends Telegram messages and heartbeat pings from one background thread.

    Notifications must never block or break the trading loop, so sends are queued,
    failures are logged without the URL (it carries the bot token), and a full queue
    drops the newest message.
    """

    def __init__(self, telegram_token: str | None, telegram_chat_id: str | None) -> None:
        self._token = telegram_token
        self._chat_id = telegram_chat_id
        self._queue: queue.Queue[tuple[str, str, Keyboard] | None] = queue.Queue(maxsize=MAX_QUEUED)
        self._thread = threading.Thread(target=self._drain, name="outbox", daemon=True)
        self._client = httpx.Client(timeout=HTTP_TIMEOUT_SECS)

    def start(self) -> None:
        self._thread.start()

    def close(self, timeout_secs: float = 10.0) -> None:
        self._queue.put(None)
        self._thread.join(timeout_secs)
        self._client.close()

    def message(self, text: str, buttons: Keyboard = ()) -> None:
        self._put(("telegram", text, buttons))

    def ping(self, url: str | None) -> None:
        if url:
            self._put(("ping", url, ()))

    def _put(self, item: tuple[str, str, Keyboard]) -> None:
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            log.warning("outbox full, dropping a %s", item[0])

    def _drain(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                return
            kind, payload, buttons = item
            try:
                self._send(kind, payload, buttons)
            except httpx.HTTPError as exc:
                log.warning("%s send failed: %s", kind, type(exc).__name__)

    def _send(self, kind: str, payload: str, buttons: Keyboard = ()) -> None:
        if kind == "ping":
            self._client.get(payload).raise_for_status()
            return
        if not self._token or not self._chat_id:
            log.info("telegram not configured: %s", payload)
            return
        url = f"{TELEGRAM_API}/bot{self._token}/sendMessage"
        body: dict[str, Any] = {
            "chat_id": self._chat_id,
            "text": payload,
            "disable_web_page_preview": True,
        }
        if buttons:
            body["reply_markup"] = inline_keyboard(buttons)
        response = self._client.post(url, json=body | {"parse_mode": "HTML"})
        if response.status_code == HTTP_BAD_REQUEST:
            # Telegram refuses a message whose markup it cannot parse. The content
            # matters more than the styling, so send it again as plain text.
            plain = unescape(TAG.sub("", payload))
            response = self._client.post(url, json=body | {"text": plain})
        response.raise_for_status()
