from __future__ import annotations

import logging
import threading
import time
from typing import Any

import httpx

from arb.control.service import ControlService
from arb.control.types import Keyboard, Reply

log = logging.getLogger(__name__)

API = "https://api.telegram.org"
POLL_TIMEOUT_SECS = 25
# A command older than this was typed while the service was down; acting on it now
# would surprise the operator.
MAX_COMMAND_AGE_SECS = 120
RETRY_SECS = 5
CONFLICT_RETRY_SECS = 30
HTTP_CONFLICT = 409
MENU = [
    {"command": "status", "description": "查看状态和操作按钮"},
    {"command": "help", "description": "可调参数和用法"},
]


def inline_keyboard(buttons: Keyboard) -> dict[str, Any]:
    return {
        "inline_keyboard": [
            [{"text": b.text, "callback_data": b.data} for b in row] for row in buttons
        ]
    }


class TelegramControl:
    """Receives operator commands by long polling, so no inbound port is ever opened.

    Runs on its own thread and only talks to the control service; a Telegram outage
    costs remote control and nothing else. One bot token can have only one poller, so
    each deployed app needs its own bot.
    """

    def __init__(self, token: str, service: ControlService) -> None:
        self._base = f"{API}/bot{token}"
        self._service = service
        self._client = httpx.Client(timeout=POLL_TIMEOUT_SECS + 10)
        self._offset: int | None = None
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="telegram-control", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        self._client.close()

    def _call(self, method: str, **payload: Any) -> Any:
        response = self._client.post(f"{self._base}/{method}", json=payload)
        response.raise_for_status()
        return response.json().get("result")

    def _run(self) -> None:
        try:
            self._call("setMyCommands", commands=MENU)
        except httpx.HTTPError as exc:
            log.warning("could not register the command menu: %s", type(exc).__name__)
        while not self._stop.is_set():
            try:
                self.poll_once()
            except httpx.HTTPStatusError as exc:
                conflict = exc.response.status_code == HTTP_CONFLICT
                log.warning("telegram poll failed: HTTP %s", exc.response.status_code)
                self._stop.wait(CONFLICT_RETRY_SECS if conflict else RETRY_SECS)
            except httpx.HTTPError as exc:
                # The exception text can contain the request URL, which holds the token.
                log.warning("telegram poll failed: %s", type(exc).__name__)
                self._stop.wait(RETRY_SECS)
            except Exception:
                log.exception("telegram control failed on an update")
                self._stop.wait(RETRY_SECS)

    def poll_once(self) -> None:
        payload: dict[str, Any] = {
            "timeout": POLL_TIMEOUT_SECS,
            "allowed_updates": ["message", "callback_query"],
        }
        if self._offset is not None:
            payload["offset"] = self._offset
        for update in self._call("getUpdates", **payload) or []:
            # Confirm before acting: a crash mid-update must not replay the command.
            self._offset = update["update_id"] + 1
            self._handle(update)

    def _handle(self, update: dict[str, Any]) -> None:
        if "callback_query" in update:
            query = update["callback_query"]
            sender = query["from"]
            reply = self._service.handle_button(sender["id"], _name(sender), query.get("data", ""))
            self._call("answerCallbackQuery", callback_query_id=query["id"], text=reply.notice)
            message = query.get("message")
            if reply.text and message:
                self._send(message["chat"]["id"], reply)
            return
        message = update.get("message") or {}
        text = message.get("text", "")
        sender = message.get("from")
        if not text.startswith("/") or not sender:
            return
        if time.time() - message.get("date", 0) > MAX_COMMAND_AGE_SECS:
            log.info("ignored a stale command")
            return
        answer = self._service.handle_command(sender["id"], _name(sender), text)
        if answer is not None and answer.text:
            self._send(message["chat"]["id"], answer)

    def _send(self, chat_id: int, reply: Reply) -> None:
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "text": reply.text,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if reply.buttons:
            payload["reply_markup"] = inline_keyboard(reply.buttons)
        self._call("sendMessage", **payload)


def _name(sender: dict[str, Any]) -> str:
    return f"{sender.get('username') or sender.get('first_name') or ''}#{sender['id']}"
