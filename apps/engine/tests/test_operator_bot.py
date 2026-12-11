"""The operator's bot in the supervisor: what it shows and the rows its buttons write.

Every action is a row the strategies' wardens read (`tests/test_hosted.py` follows a row
from there to an order); the bot itself never reaches a key or an order.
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
    return bot.handle_button(user, "alice", data, GROUP if user != ME else None)


def test_the_overview_shows_each_strategys_own_account_as_its_warden_published_it() -> None:
    rows = Rows()
    rows.published["Agent-001"] = Account(
        NOW - timedelta(seconds=40),
        Decimal("1.23456"),
        Decimal("8.5"),
        (("BTC-USD-261218-90000-P", Decimal(-2)),),
    )
    rows.trading["Agent-002"] = (TradingState.REDUCING, "floating loss")
    page = _bot(rows, "Agent-001", "Agent-002").handle_command(ME, "alice", "/status")
    assert page is not None
    assert "全部策略：<b>正常</b>" in page.text
    assert "Agent-001</b> · 运行中 · BTC-USD-261218-90000-P <code>-2</code>" in page.text
    assert "权益：<code>1.23456</code>　保证金率：<code>8.50</code>　（09:59:20 UTC 读取）" in (
        page.text
    )
    assert "交易状态：<b>只许平仓</b>　账户：还没读到" in page.text


def test_pause_close_and_halt_become_the_rows_the_wardens_read() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001", "Agent-002")
    home = bot.handle_command(ME, "alice", "/status")
    assert home is not None
    page = _press(bot, home, "Agent-001")
    paused = _press(bot, page, "暂停开仓")
    assert rows.pause == {"Agent-001"} and "已暂停开仓" in paused.text
    # A close asks first, then pauses the strategy's opens and leaves a request for its warden.
    ask = _press(bot, paused, "立刻平仓")
    assert rows.closes == []
    done = _press(bot, ask, "确认")
    assert rows.closes == [("Agent-001", "telegram")] and "已发出平仓指令" in done.text
    # A halt is one row for every strategy; only a human on the server moves it back.
    ask = _press(bot, home, "全部停机")
    _press(bot, ask, "确认")
    assert rows.trading["*"] == (TradingState.HALTED, "operator: halt from Telegram")
    assert rows.log == [
        ("alice", "pause Agent-001"),
        ("alice", "close Agent-001"),
        ("alice", "halt"),
    ]


def test_the_group_may_look_and_a_stranger_gets_nothing() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001")
    page = bot.handle_command(MEMBER, "m", "/status", GROUP)
    assert page is not None and "Agent-001" in page.text
    refused = _press(bot, page, "暂停开仓", MEMBER)
    assert refused.notice == "仅管理员可操作" and rows.pause == set()
    assert bot.handle_command(STRANGER, "s", "/status", 12345) is None


def test_a_strategy_put_live_later_appears_and_earlier_pages_still_work() -> None:
    rows = Rows()
    bot = _bot(rows, "Agent-001")
    page = bot.handle_command(ME, "alice", "/status")
    assert page is not None and "Agent-002" not in page.text
    bot.live(["Agent-001", "Agent-002"])
    refreshed = _press(bot, page, "暂停开仓")
    assert rows.pause == {"Agent-001"} and "Agent-001" in refreshed.text
    home = bot.handle_command(ME, "alice", "/status")
    assert home is not None and "Agent-002" in home.text


def test_a_held_pause_can_be_undone_after_the_bot_is_rebuilt() -> None:
    rows = Rows()
    notices: list[str] = []
    bot = OperatorBot(
        rows,
        frozenset({ME}),
        frozenset({GROUP}),
        False,
        lambda: NOW,
        hold=timedelta(seconds=60),
        notify=notices.append,
    )
    bot.live(["Agent-001"])
    page = bot.handle_command(ME, "alice", "/status")
    assert page is not None
    held = _press(bot, page, "暂停开仓")
    assert "60 秒后暂停开仓" in held.text and rows.pause == set()
    bot.live(["Agent-001", "Agent-002"])
    undone = _press(bot, held, "撤销")
    assert "已撤销暂停开仓" in undone.text and rows.pause == set() and notices == []
    assert rows.log == [("alice", "pause Agent-001"), ("alice", "undo pause Agent-001")]
