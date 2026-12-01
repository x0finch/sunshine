"""A read-only status page for paper strategies.

A paper strategy has nothing an operator may change, so its bot only shows what each
strategy last published. Strategies publish from the trading thread; the bot reads from
its own.
"""

from __future__ import annotations

import threading

from arb.control.types import Button, Keyboard, Reply

TITLE = "<b>📊 当前状态（模拟盘）</b>"
EMPTY = "程序刚启动，还没有数据，请稍后点刷新。"
READ_ONLY = "模拟盘只能查看，不能操作。"
OPEN = "paper|open"
REFRESH = "paper|refresh"
COMMANDS = ("start", "status", "help")


class StatusBoard:
    """The latest status text of each strategy, by name."""

    def __init__(self) -> None:
        self._pages: dict[str, str] = {}
        self._lock = threading.Lock()

    def publish(self, name: str, text: str) -> None:
        with self._lock:
            self._pages[name] = text

    def pages(self) -> list[str]:
        with self._lock:
            return list(self._pages.values())


class PaperControl:
    """Answers status questions from the chats allowed to look. Strangers get nothing."""

    def __init__(self, board: StatusBoard, viewer_chats: frozenset[int]) -> None:
        self._board = board
        self._viewer_chats = viewer_chats

    def keyboard(self) -> Keyboard:
        """The single button placed under notifications."""
        return ((Button("📊 查看状态", OPEN),),)

    def page(self) -> Reply:
        pages = self._board.pages() or [EMPTY]
        text = "\n\n".join([TITLE, *pages])
        return Reply(text=text, buttons=((Button("🔄 刷新", REFRESH),),))

    def handle_command(
        self, user_id: int, user: str, text: str, chat_id: int | None = None
    ) -> Reply | None:
        if chat_id not in self._viewer_chats:
            return None
        verb = text.strip().split()[0].lstrip("/").split("@")[0].lower()
        return self.page() if verb in COMMANDS else Reply(text=READ_ONLY)

    def handle_button(
        self, user_id: int, user: str, data: str, chat_id: int | None = None
    ) -> Reply:
        if chat_id not in self._viewer_chats:
            return Reply(notice="无权操作")
        page = self.page()
        if data == REFRESH:
            return Reply(text=page.text, buttons=page.buttons, edit=True, notice="已刷新")
        # Any other button, including one left over from an earlier bot, opens the page.
        return page
