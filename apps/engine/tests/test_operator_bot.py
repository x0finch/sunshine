"""The operator's bot in the supervisor: it shows each strategy's account and changes nothing.

Every press of a strategy's command needs a human's passkey on the console (#86), so the bot
has no pause, close or halt of its own; Telegram can render a strategy's commands later from
the same declaration.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from decimal import Decimal

from arb.control.operator_bot import Account, OperatorBot
from arb.control.types import Reply
from arb.core.ports import TradingState
from tests.fakes import utc

NOW = utc(2026, 12, 9, 10)
ME, STRANGER, MEMBER, GROUP = 7, 8, 9, -100


@dataclass
class Rows:
    """The main database's rows the supervisor's role may touch."""

    published: dict[str, Account] = field(default_factory=dict)
    trading: dict[str, tuple[TradingState, str]] = field(default_factory=dict)
    pause: set[str] = field(default_factory=set)
    closes: list[tuple[str, str]] = field(default_factory=list)
    log: list[tuple[str, str]] = field(default_factory=list)

    def accounts(self) -> dict[str, Account]:
        return dict(self.published)

    def states(self) -> dict[str, tuple[TradingState, str]]:
        return dict(self.trading)

    def paused(self) -> set[str]:
        return set(self.pause)

    def set_paused(self, strategy: str, paused: bool) -> None:
        (self.pause.add if paused else self.pause.discard)(strategy)

    def request_close(self, strategy: str, by: str) -> None:
        self.closes.append((strategy, by))

    def halt_all(self, reason: str) -> None:
        self.trading["*"] = (TradingState.HALTED, reason)

    def record_control(self, ts: datetime, user: str, command: str, outcome: str) -> None:
        self.log.append((user, command))


def _bot(rows: Rows, *names: str) -> OperatorBot:
    bot = OperatorBot(rows, frozenset({ME}), frozenset({GROUP}), False, lambda: NOW)
    bot.live(names)
    return bot


def _press(bot: OperatorBot, page: Reply, label: str, user: int = ME) -> Reply:
    data = next(b.data for row in page.buttons for b in row if label in b.text)
    return bot.handle_button(user, "alice", data, GROUP if user != ME else ME)


def _labels(page: Reply) -> list[str]:
    return [b.text for row in page.buttons for b in row]


def test_the_overview_shows_each_strategys_own_account_as_its_warden_published_it() -> None:
    rows = Rows()
    rows.published["Agent-001"] = Account(
        NOW - timedelta(seconds=40),
        Decimal("1.23456"),
        Decimal("8.5"),
        (("BTC-USD-261218-90000-P", Decimal(-2)),),
    )
    page = _bot(rows, "Agent-001", "Agent-002").handle_command(ME, "alice", "/status", ME)
    assert page is not None
    assert "Agent-001</b> · 运行中 · BTC-USD-261218-90000-P <code>-2</code>" in page.text
    assert "权益：<code>1.23456</code>　保证金率：<code>8.50</code>　（09:59:20 UTC 读取）" in (
        page.text
    )
    assert "账户：还没读到" in page.text
    # No engine state to show (#86).
    assert "全部策略" not in page.text and "交易状态" not in page.text


def test_the_operator_may_look_but_the_bot_offers_no_pause_close_or_halt() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001", "Agent-002")
    home = bot.handle_command(ME, "alice", "/status", ME)
    assert home is not None
    page = _press(bot, home, "Agent-001")
    for shown in (home, page):
        assert not any(w in t for t in _labels(shown) for w in ("暂停", "平仓", "停机"))
    for typed in ("/pause Agent-001", "/close Agent-001", "/halt"):
        answer = bot.handle_command(ME, "alice", typed, ME)
        assert answer is not None and "仅管理员可操作" in answer.text
    assert rows.pause == set() and rows.closes == [] and rows.trading == {}
    assert rows.log == []


def test_the_group_may_look_and_a_stranger_gets_nothing() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001")
    page = bot.handle_command(MEMBER, "m", "/status", GROUP)
    assert page is not None and "Agent-001" in page.text
    assert bot.handle_command(STRANGER, "s", "/status", 12345) is None


def test_a_strategy_put_live_later_appears_and_earlier_pages_still_work() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001")
    page = bot.handle_command(ME, "alice", "/status", ME)
    assert page is not None and "Agent-002" not in page.text
    bot.live(["Agent-001", "Agent-002"])
    refreshed = _press(bot, page, "刷新")
    assert "Agent-001" in refreshed.text and refreshed.notice == "已刷新"
    home = bot.handle_command(ME, "alice", "/status", ME)
    assert home is not None and "Agent-002" in home.text
