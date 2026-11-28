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
HTTP_BAD_REQUEST = 400
HTTP_TOO_MANY = 429
MAX_RETRY_AFTER_SECS = 30
MAX_MESSAGE_CHARS = 4096
MENU = [
    {"command": "status", "description": "查看状态和操作按钮"},
    {"command": "help", "description": "可调参数和用法"},
]


def split_message(text: str, limit: int = MAX_MESSAGE_CHARS) -> list[str]:
    """Break a message at line ends so each part fits Telegram's size limit."""
    parts: list[str] = []
    current = ""
    for line in text.split("\n"):
        while len(line) > limit:
            if current:
                parts.append(current)
                current = ""
            parts.append(line[:limit])
            line = line[limit:]
        candidate = f"{current}\n{line}" if current else line
        if len(candidate) > limit:
            parts.append(current)
            current = line
        else:
            current = candidate
    if current or not parts:
        parts.append(current)
    return parts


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
        if response.status_code == HTTP_TOO_MANY:
            # Telegram says how long to back off; honour it once, then give up.
            wait = response.json().get("parameters", {}).get("retry_after", 1)
            self._stop.wait(min(float(wait), MAX_RETRY_AFTER_SECS))
            response = self._client.post(f"{self._base}/{method}", json=payload)
        if (
            response.status_code == HTTP_BAD_REQUEST
            and method == "editMessageText"
            and "not modified" in response.json().get("description", "")
        ):
            # Refreshing a page whose content did not change is refused; that is fine.
            return None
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
            message = query.get("message")
            reply = self._service.handle_button(
                sender["id"],
                _name(sender),
                query.get("data", ""),
                message["chat"]["id"] if message else None,
            )
            self._call(
                "answerCallbackQuery",
                callback_query_id=query["id"],
                text=reply.notice,
                show_alert=reply.alert,
            )
            if reply.text and message:
                self._send(message["chat"]["id"], reply, message.get("message_id"))
            return
        message = update.get("message") or {}
        text = message.get("text", "")
        sender = message.get("from")
        if not text.startswith("/") or not sender:
            return
        if time.time() - message.get("date", 0) > MAX_COMMAND_AGE_SECS:
            log.info("ignored a stale command")
            return
        answer = self._service.handle_command(
            sender["id"], _name(sender), text, message["chat"]["id"]
        )
        if answer is not None and answer.text:
            self._send(message["chat"]["id"], answer)

    def _send(self, chat_id: int, reply: Reply, on_message: int | None = None) -> None:
        parts = split_message(reply.text)
        markup = {"reply_markup": inline_keyboard(reply.buttons)} if reply.buttons else {}
        common = {"chat_id": chat_id, "parse_mode": "HTML", "disable_web_page_preview": True}
        if reply.edit and on_message is not None and len(parts) == 1:
            # An empty keyboard is sent on purpose: it removes the buttons of the old page.
            self._call(
                "editMessageText",
                message_id=on_message,
                text=parts[0],
                reply_markup=inline_keyboard(reply.buttons),
                **common,
            )
            return
        for index, part in enumerate(parts):
            last = index == len(parts) - 1
            self._call("sendMessage", text=part, **common, **(markup if last else {}))


def _name(sender: dict[str, Any]) -> str:
    return f"{sender.get('username') or sender.get('first_name') or ''}#{sender['id']}"
