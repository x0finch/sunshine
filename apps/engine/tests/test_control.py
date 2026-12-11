from __future__ import annotations

import json
import time as clock
from collections.abc import Callable
from dataclasses import replace
from datetime import time, timedelta

import httpx
import pytest

from arb.config import Runtime
from arb.control.service import ControlService, StrategyControl
from arb.control.telegram import TelegramControl, split_message
from arb.control.tunables import InvalidValue, RiskDirection, Tunable, effective
from arb.control.types import Action, Reply, Section, Status, Tool
from arb.core.cycle import DailyCycle, Phase
from arb.core.types import OptionKind
from arb.risk.gate import RiskGate
from arb.risk.limits import RiskLimits
from arb.risk.router import OrderRouter
from arb.store.memory import MemoryStore
from arb.strategies import sma_strike
from tests.fakes import (
    CHASER,
    LIMITS,
    STRATEGY,
    D,
    FakeWorld,
    RecordingEvents,
    contract,
    flat_history,
    quote,
    utc,
)

ME, STRANGER, MEMBER = 111, 999, 555
GROUP = -500
NOW = utc(2026, 11, 27, 12)
BOOT = "b00t"
HELD = "-10 张 <code>BTC-USD-261211-70000-C</code>"
NOTES = ("赌到期前 BTC 不涨过 <code>70,000</code>", "名义 <code>0.1</code> BTC")
TWO_X = replace(LIMITS, max_leverage=D(2))
STOCKS = StrategyControl(
    name="us_stocks",
    title="美股量化",
    tunables=(
        Tunable("per_stock", "单票上限", True, D(100), D(10000), choices=("1000", "2000")),
        Tunable(
            "stop_loss",
            "止损比例",
            False,
            D("0.01"),
            D("0.5"),
            risk=RiskDirection.HIGHER_IS_RISKIER,
        ),
    ),
    defaults={"per_stock": D(2000), "stop_loss": D("0.08")},
    caps={},
    validate=lambda values: None,
)


class Settings:
    params = STRATEGY


class Rig:
    def __init__(
        self,
        limits: RiskLimits = LIMITS,
        extra: tuple[StrategyControl, ...] = (),
        admins: frozenset[int] = frozenset({ME}),
        sections: tuple[Section, ...] = (),
        hold: timedelta = timedelta(0),
    ) -> None:
        self.store = MemoryStore()
        self.notices: list[str] = []
        # Timers the hold started: (seconds, fire, cancelled), fired by hand in tests.
        self.timers: list[list[object]] = []
        self.actions: list[Action] = []
        self.now = NOW
        self.status: Status | None = Status(
            NOW,
            D("0.09996"),
            D("28.55"),
            {"sma_strike": HELD},
            {"sma_strike": NOTES},
            "ACTIVE",
            False,
        )
        self.service = ControlService(
            strategies=[sma_strike.control(Settings(), limits), *extra],  # type: ignore[arg-type]
            store=self.store,
            admins=admins,
            status=lambda: self.status,
            enqueue=self.actions.append,
            now=lambda: self.now,
            boot=BOOT,
            viewer_chats=frozenset({GROUP}),
            sections=sections,
            hold=hold,
            notify=self.notices.append,
            schedule=self.schedule,
        )

    def schedule(self, seconds: float, fire: Callable[[], None]) -> Callable[[], None]:
        timer: list[object] = [seconds, fire, False]
        self.timers.append(timer)
        return lambda: timer.__setitem__(2, True)

    def elapse(self) -> None:
        """The hold runs out for every timer not cancelled."""
        for timer in self.timers:
            fire = timer[1]
            assert callable(fire)
            if not timer[2]:
                fire()

    def cmd(self, text: str, user: int = ME) -> Reply:
        reply = self.service.handle_command(user, "me", text)
        assert reply is not None
        return reply

    def press(self, data: str, user: int = ME) -> Reply:
        return self.service.handle_button(user, "me", f"{BOOT}|{data}")

    def confirm(self, reply: Reply, user: int = ME, verb: str = "ok") -> Reply:
        token = reply.buttons[0][0].data.split("|")[-1]
        return self.press(f"{verb}|{token}", user)

    def leverage(self) -> D:
        return self.service.params("sma_strike")["leverage"]


def labels(reply: Reply) -> list[list[str]]:
    return [[b.text for b in row] for row in reply.buttons]


def test_tunable_parsing_and_bounds() -> None:
    leverage = sma_strike.TUNABLES[0]
    assert leverage.parse(" 1.5 ") == D("1.5")
    for bad in ("abc", "nan", "0", "3.1", ""):
        with pytest.raises(InvalidValue):
            leverage.parse(bad)
    days = sma_strike.TUNABLES[1]
    assert days.parse("14") == D(14) and days.show(D(14)) == "14"
    with pytest.raises(InvalidValue):
        days.parse("14.5")


def test_a_stored_value_that_no_longer_parses_is_ignored() -> None:
    defaults = {"leverage": D(1)}
    assert effective(sma_strike.TUNABLES[:1], defaults, {"leverage": "99"}) == defaults


def test_strangers_get_silence_for_commands_and_a_notice_for_buttons() -> None:
    rig = Rig()
    assert rig.service.handle_command(STRANGER, "x", "/status") is None
    assert rig.service.handle_command(STRANGER, "x", "/set leverage 0.5") is None
    reply = rig.press("pause|sma_strike", STRANGER)
    assert reply.notice == "无权操作" and reply.text == ""
    assert rig.store.paused() == set() and rig.leverage() == D(1)


def test_group_members_may_read_but_not_change_anything() -> None:
    rig = Rig()
    read = rig.service.handle_command(MEMBER, "m", "/status", GROUP)
    assert read is not None and "<b>📊 当前状态</b>" in read.text and read.buttons
    helped = rig.service.handle_command(MEMBER, "m", "/help", GROUP)
    assert helped is not None and "可用操作" in helped.text
    for verb in ("status", "view|sma_strike", "open"):
        page = rig.service.handle_button(MEMBER, "m", f"{BOOT}|{verb}", GROUP)
        assert page.text, verb

    denied = rig.service.handle_command(MEMBER, "m", "/set leverage 0.5", GROUP)
    assert denied is not None and denied.text == "仅管理员可操作。"
    for data in ("pause|sma_strike", "set|sma_strike|leverage|0.5", "close|sma_strike", "halt"):
        reply = rig.service.handle_button(MEMBER, "m", f"{BOOT}|{data}", GROUP)
        assert reply.notice == "仅管理员可操作" and reply.text == "", data
    assert rig.store.paused() == set() and rig.leverage() == D(1) and rig.actions == []
    assert rig.store.control_log == []


def test_a_member_cannot_confirm_what_an_admin_asked() -> None:
    rig = Rig()
    ask = rig.press("close|sma_strike")
    token = ask.buttons[0][0].data
    assert rig.service.handle_button(MEMBER, "m", token, GROUP).notice == "仅管理员可操作"
    assert rig.actions == []
    rig.confirm(ask)
    assert rig.actions == [Action("close", "sma_strike")]


def test_reading_is_tied_to_the_notification_chat() -> None:
    rig = Rig()
    assert rig.service.handle_command(MEMBER, "m", "/status", MEMBER) is None, "a private chat"
    assert rig.service.handle_command(MEMBER, "m", "/status", -777) is None, "another group"
    assert rig.service.handle_button(MEMBER, "m", f"{BOOT}|status", -777).notice == "无权操作"
    assert rig.cmd("/status").text, "an admin can use the bot from any chat"


# -- pages ------------------------------------------------------------------------------


def test_one_strategy_goes_straight_to_its_page() -> None:
    rig = Rig(TWO_X)
    rig.status = replace(rig.status, dry_run=True)  # type: ignore[type-var]
    reply = rig.cmd("/status")
    for part in (
        "<b>📊 当前状态</b>（演练，不下单）",
        "交易状态：<b>正常</b>",
        "权益：<code>0.09996</code> BTC",
        "保证金率：<code>28.55</code>",
        "<b>均线期权</b> · 运行中",
        f"<b>当前持仓</b>（按开仓时的参数）\n<blockquote>{HELD}\n{NOTES[0]}\n{NOTES[1]}",
        "<b>下次开仓</b>\n<blockquote>杠杆：<code>1</code>（上限 2）",
        "到期目标天数：<code>7</code>",
    ):
        assert part in reply.text, part
    assert labels(reply) == [
        ["杠杆 1", "杠杆 1.5", "杠杆 2"],
        ["⏸ 暂停开仓", "🚪 立刻平仓"],
        ["🔄 刷新", "🛑 全部停机"],
    ]
    assert not reply.edit, "a typed command gets a new message"


def test_several_strategies_start_at_an_overview() -> None:
    rig = Rig(extra=(STOCKS,))
    rig.store.set_paused("us_stocks", True)
    reply = rig.cmd("/status")
    assert f"<b>均线期权</b> · 运行中 · {HELD}" in reply.text
    assert "<b>美股量化</b> · ⏸ 已暂停 · 无持仓" in reply.text
    assert "杠杆" not in reply.text, "parameters live on the strategy page"
    assert labels(reply) == [["均线期权", "美股量化"], ["🔄 刷新", "🛑 全部停机"]]


def test_opening_a_strategy_page_and_going_back_edit_in_place() -> None:
    rig = Rig(extra=(STOCKS,))
    page = rig.press("view|us_stocks")
    assert page.edit and "<b>美股量化</b> · 运行中" in page.text
    assert "单票上限：<code>2000</code>" in page.text and "止损比例：<code>0.08</code>" in page.text
    assert "均线期权" not in page.text
    assert labels(page) == [
        ["单票上限 1000", "单票上限 2000"],
        ["⏸ 暂停开仓", "🚪 立刻平仓"],
        ["← 返回", "🔄 刷新"],
    ]
    back = rig.press("status")
    assert back.edit and labels(back)[0] == ["均线期权", "美股量化"]
    assert rig.press("view|gone").alert


def test_an_action_refreshes_the_page_it_was_pressed_on() -> None:
    rig = Rig(extra=(STOCKS,))
    reply = rig.press("pause|us_stocks")
    assert reply.edit and "<b>美股量化</b> · ⏸ 已暂停开仓" in reply.text
    assert labels(reply)[1][0] == "▶️ 恢复开仓"
    assert reply.notice == "美股量化：已暂停开仓，现有持仓不受影响。"
    assert rig.store.paused() == {"us_stocks"} and not rig.service.is_paused("sma_strike")

    reply = rig.press("set|us_stocks|per_stock|1000")
    assert "单票上限：<code>1000</code>" in reply.text
    assert rig.service.params("us_stocks")["per_stock"] == D(1000)
    assert rig.leverage() == D(1), "strategies do not share parameters"


def test_every_button_fits_the_platform_limit() -> None:
    rig = Rig(extra=(STOCKS,))
    pages = [rig.cmd("/status"), rig.press("view|sma_strike"), rig.press("view|us_stocks")]
    pages.append(rig.press("close|us_stocks"))
    data = [b.data for page in pages for row in page.buttons for b in row]
    assert data and all(len(d.encode()) <= 64 for d in data)


def test_status_before_any_account_data() -> None:
    rig = Rig()
    rig.status = None
    reply = rig.cmd("/start")
    assert "还没读到" in reply.text and reply.buttons


def test_the_button_under_notifications_opens_a_new_message() -> None:
    rig = Rig()
    assert labels(Reply(buttons=rig.service.keyboard())) == [["📊 查看状态与操作"]]
    reply = rig.service.handle_button(ME, "me", rig.service.keyboard()[0][0].data)
    assert not reply.edit and "<b>📊 当前状态</b>" in reply.text


# -- set values against the values in use -----------------------------------------------


def test_a_change_is_marked_until_the_next_open_uses_it() -> None:
    rig = Rig(TWO_X)
    rig.service.snapshot("sma_strike")
    rig.service.record_open("sma_strike")
    page = rig.cmd("/status").text
    assert "杠杆 1 · 到期目标天数 7 · 最短到期天数 4 · 最长到期天数 14 · 价差上限 0.25" in page
    assert "与当前持仓不同" not in page

    rig.confirm(rig.press("set|sma_strike|leverage|2"))
    page = rig.cmd("/status").text
    assert "杠杆 1 · 到期目标天数 7" in page, "the open position keeps what it was opened with"
    assert "杠杆：<code>2</code>（上限 2） ← 与当前持仓不同" in page
    assert page.count("与当前持仓不同") == 1, "only the changed parameter is marked"

    rig.service.snapshot("sma_strike")
    rig.service.record_open("sma_strike")
    page = rig.cmd("/status").text
    assert "杠杆 2 · 到期目标天数 7" in page and "与当前持仓不同" not in page


def test_an_open_records_the_values_the_decision_started_with() -> None:
    rig = Rig()
    rig.service.snapshot("sma_strike")
    rig.cmd("/set leverage 0.5")  # changed while the order is still being worked
    rig.service.record_open("sma_strike")
    assert rig.store.open_params()["sma_strike"]["leverage"] == "1"
    assert "杠杆 <code>1</code> · 到期目标天数 <code>7</code>" in rig.service.describe_used(
        "sma_strike"
    )


def test_no_position_and_unrecorded_positions_show_no_marker() -> None:
    rig = Rig()
    rig.cmd("/set leverage 0.5")
    page = rig.cmd("/status").text
    assert "（按开仓时的参数）" in page and "与当前持仓不同" not in page, "opened before recording"

    rig.service.record_open("sma_strike")
    rig.status = replace(rig.status, positions={}, notes={})  # type: ignore[type-var]
    page = rig.cmd("/status").text
    assert "<b>当前持仓</b>：无" in page and "与当前持仓不同" not in page


# -- changes ----------------------------------------------------------------------------


def test_lowering_risk_applies_at_once_and_is_logged() -> None:
    rig = Rig()
    reply = rig.press("set|sma_strike|leverage|0.5")
    assert reply.notice == "均线期权：杠杆 1 → 0.5。下次开仓生效，现有持仓不变。"
    assert "杠杆：<code>0.5</code>（上限 1）" in reply.text
    assert rig.leverage() == D("0.5")
    assert rig.store.control_log[-1][2] == "set sma_strike leverage 0.5"


def test_raising_risk_needs_a_second_press_by_the_same_person() -> None:
    rig = Rig(TWO_X)
    ask = rig.press("set|sma_strike|leverage|2")
    assert "风险会增加" in ask.text and not ask.edit and rig.leverage() == D(1)
    assert labels(ask) == [["✅ 确认", "取消"]]

    rig.service._admins = frozenset({ME, 222})
    assert rig.confirm(ask, user=222).notice == "无权操作"
    assert rig.leverage() == D(1)

    done = rig.confirm(ask)
    assert done.edit and done.buttons == (), "the question becomes its own result"
    assert "杠杆 1 → <b>2</b>" in done.text and rig.leverage() == D(2)
    assert rig.confirm(ask).notice == "确认已过期，请重新操作", "a confirmation works once"


def test_confirmation_expires_and_can_be_cancelled() -> None:
    rig = Rig(TWO_X)
    ask = rig.press("set|sma_strike|leverage|2")
    rig.now = NOW + timedelta(seconds=61)
    late = rig.confirm(ask)
    assert late.edit and "未执行" in late.text
    ask = rig.press("set|sma_strike|leverage|2")
    cancelled = rig.confirm(ask, verb="no")
    assert cancelled.text == "已取消。" and cancelled.edit
    assert rig.leverage() == D(1)


def test_risk_cap_cannot_be_exceeded() -> None:
    rig = Rig()  # cap is 1.0
    assert "不能超过风控上限 1" in rig.cmd("/set leverage 2").text
    pressed = rig.press("set|sma_strike|leverage|2")
    assert pressed.alert and pressed.text == "" and "不能超过风控上限 1" in pressed.notice
    assert rig.leverage() == D(1)
    # A value stored before the cap was lowered is clipped when read.
    rig.store.set_param_override("sma_strike", "leverage", "2")
    assert rig.leverage() == D(1)


def test_invalid_input_changes_nothing() -> None:
    rig = Rig()
    cases = {
        "/set leverage abc": "必须是数字",
        "/set leverage 9": "必须在 0.1 到 3 之间",
        "/set target_days 2": "必须在 3 到 45 之间",
        "/set min_days 10": "最短到期天数 ≤ 到期目标天数",
        "/set nothing 1": "没有这个参数",
        "/set leverage": "用法",
        "/bogus": "不认识这个指令",
    }
    for text, expected in cases.items():
        assert expected in rig.cmd(text).text, text
    assert rig.store.param_overrides() == {} and rig.store.control_log == []


def test_a_strategy_must_be_named_once_there_are_several() -> None:
    rig = Rig(extra=(STOCKS,))
    assert "请指明策略" in rig.cmd("/pause").text
    assert rig.store.paused() == set()
    rig.cmd("/pause us_stocks")
    assert rig.store.paused() == {"us_stocks"}


def test_typed_set_with_and_without_the_strategy_name_and_reset() -> None:
    rig = Rig()
    rig.cmd("/set target_days 10")
    rig.cmd("/set@my_bot sma_strike max_days 20")
    values = rig.service.params("sma_strike")
    assert values["target_days"] == D(10) and values["max_days"] == D(20)
    assert "到期目标天数 10 → <b>7</b>" in rig.cmd("/reset target_days").text
    assert rig.service.params("sma_strike")["target_days"] == D(7)
    assert "target_days" not in rig.store.param_overrides()["sma_strike"]


def test_pause_and_resume_persist_in_the_store() -> None:
    rig = Rig()
    assert "已暂停开仓" in rig.cmd("/pause").text
    assert rig.service.is_paused("sma_strike") and rig.store.paused() == {"sma_strike"}
    rig.press("resume|sma_strike")
    assert not rig.service.is_paused("sma_strike")


def test_close_and_halt_need_confirmation_then_queue_an_action() -> None:
    rig = Rig()
    ask = rig.press("close|sma_strike")
    assert "立刻买回全部持仓" in ask.text and rig.actions == []
    rig.confirm(ask)
    assert rig.actions == [Action("close", "sma_strike")] and rig.service.is_paused("sma_strike")

    ask = rig.cmd("/halt")
    assert "恢复只能在服务器上操作" in ask.text
    rig.confirm(ask)
    assert rig.actions[-1] == Action("halt")


def test_with_a_hold_pause_waits_and_then_takes_effect() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    ask = rig.cmd("/pause")
    assert "10 秒后暂停开仓" in ask.text and labels(ask) == [["↩️ 撤销"]]
    assert not rig.service.is_paused("sma_strike") and rig.timers[0][0] == 10
    rig.elapse()
    assert rig.service.is_paused("sma_strike")
    assert rig.notices == ["✅ 均线期权：已暂停开仓，现有持仓不受影响。"]
    assert [c[2:] for c in rig.store.control_log] == [
        ("pause sma_strike", "held"),
        ("pause sma_strike", "applied"),
    ]
    # Too late to undo: the button says so and changes nothing.
    late = rig.confirm(ask, verb="undo")
    assert late.alert and late.notice == "已生效或已撤销" and rig.service.is_paused("sma_strike")


def test_a_held_action_that_fails_when_its_hold_ends_is_told_to_the_operator() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    rig.cmd("/pause")

    def unreachable(name: str, paused: bool) -> None:
        raise ConnectionError("strategy_pause unreachable")

    rig.store.set_paused = unreachable  # type: ignore[method-assign]
    rig.elapse()
    assert rig.notices == ["⚠️ 均线期权：暂停开仓未能执行：strategy_pause unreachable"]
    assert [c[2:] for c in rig.store.control_log] == [("pause sma_strike", "held")]


def test_an_undo_in_the_hold_cancels_the_action_and_is_recorded() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    rig.cmd("/pause")
    rig.elapse()
    ask = rig.press("resume|sma_strike")
    assert "10 秒后恢复开仓" in ask.text
    undone = rig.confirm(ask, verb="undo")
    assert undone.edit and "已撤销恢复开仓" in undone.text and rig.timers[1][2] is True
    rig.elapse()
    assert rig.service.is_paused("sma_strike") and len(rig.notices) == 1
    assert rig.store.control_log[-1][2:] == ("undo resume sma_strike", "undone")


def test_with_a_hold_close_is_confirmed_then_held() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    ask = rig.press("close|sma_strike")
    held = rig.confirm(ask)
    assert "10 秒后平仓并暂停开仓" in held.text and rig.actions == []
    assert not rig.service.is_paused("sma_strike")
    rig.elapse()
    assert rig.actions == [Action("close", "sma_strike")] and rig.service.is_paused("sma_strike")


def test_halt_does_not_wait_for_the_hold() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    rig.confirm(rig.cmd("/halt"))
    assert rig.actions == [Action("halt")] and rig.timers == []


def test_a_member_cannot_undo() -> None:
    rig = Rig(hold=timedelta(seconds=10))
    ask = rig.cmd("/pause")
    refused = rig.confirm(ask, user=MEMBER, verb="undo")
    assert refused.notice == "无权操作" and rig.timers[0][2] is False


def test_buttons_from_before_a_restart_are_refused() -> None:
    rig = Rig()
    reply = rig.service.handle_button(ME, "me", "old1|pause|sma_strike")
    assert reply.notice.startswith("按钮已过期") and rig.store.paused() == set()
    assert rig.service.handle_button(ME, "me", "garbage").notice.startswith("按钮已过期")


def test_help_lists_every_tunable_of_every_strategy() -> None:
    reply = Rig(extra=(STOCKS,)).cmd("/help")
    for tunable in (*sma_strike.TUNABLES, *STOCKS.tunables):
        assert f"<code>{tunable.key}</code> {tunable.label}" in reply.text


# -- the daily cycle honours the control state ------------------------------------------

DAY = utc(2026, 11, 2)
PUT = contract(utc(2026, 11, 6), 92000, OptionKind.PUT)


def cycle_rig(store: MemoryStore, service: ControlService) -> tuple[DailyCycle, FakeWorld]:
    world = FakeWorld(now=DAY)
    world.history_rows = flat_history(DAY.date(), last="130000")
    world.add(quote(PUT, "-0.25"))
    world.touch(DAY)
    events = RecordingEvents()
    router = OrderRouter(RiskGate(LIMITS, world, store, lambda: True), world, store, events, False)
    cycle = DailyCycle(
        STRATEGY, CHASER, world, router, store, events,
        check_time=time(8, 0), catchup=timedelta(hours=6),
        params_source=lambda: sma_strike.resolve(STRATEGY, service.params("sma_strike")),
        paused=lambda: service.is_paused("sma_strike"),
    )  # fmt: skip
    return cycle, world


def test_a_changed_leverage_sizes_the_next_open() -> None:
    rig = Rig()
    rig.cmd("/set leverage 0.5")
    cycle, world = cycle_rig(rig.store, rig.service)
    cycle.on_clock(DAY)
    assert world.submitted[0][1].contracts == D(50)


def test_an_open_that_fills_reports_it_and_a_close_does_not() -> None:
    rig = Rig()
    cycle, world = cycle_rig(rig.store, rig.service)
    opened: list[int] = []
    cycle._on_opened = lambda: opened.append(1)
    cycle.on_clock(DAY)
    order_id = world.submitted[0][0]
    world.fill(PUT, D(-30))
    cycle.on_order_filled(order_id, D(30), DAY)
    assert opened == [], "still working the rest"
    cycle.on_order_filled(order_id, D(70), DAY)
    assert opened == [1]

    rig = Rig()
    cycle, world = cycle_rig(rig.store, rig.service)
    cycle._on_opened = lambda: opened.append(2)
    world.history_rows = flat_history(DAY.date(), last="70000")
    world.fill(PUT, D(-100))
    cycle.on_clock(DAY)
    cycle.on_order_filled(world.submitted[0][0], D(100), DAY)
    assert opened == [1]


def test_pause_blocks_opening_but_not_closing() -> None:
    rig = Rig()
    rig.press("pause|sma_strike")
    cycle, world = cycle_rig(rig.store, rig.service)
    cycle.on_clock(DAY)
    assert world.submitted == []
    record = rig.store.decisions[DAY.date()]
    assert record.action == "SKIP" and "paused" in record.reason

    rig2 = Rig()
    rig2.press("pause|sma_strike")
    cycle, world = cycle_rig(rig2.store, rig2.service)
    world.history_rows = flat_history(DAY.date(), last="70000")  # under the 92000 put strike
    world.fill(PUT, D(-100))
    cycle.on_clock(DAY)
    assert cycle.phase is Phase.CLOSING and world.submitted[0][1].intent.value == "BUY_CLOSE"


# -- Telegram transport -----------------------------------------------------------------


class FakeTelegram:
    def __init__(self, updates: list[dict]) -> None:
        self.updates = updates
        self.calls: list[tuple[str, dict]] = []
        self.failures: dict[str, list[httpx.Response]] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        method = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content)
        self.calls.append((method, body))
        if self.failures.get(method):
            return self.failures[method].pop(0)
        result = self.updates if method == "getUpdates" else True
        if method == "getUpdates":
            self.updates = []
        return httpx.Response(200, json={"ok": True, "result": result})

    def sent(self, method: str) -> list[dict]:
        return [body for name, body in self.calls if name == method]


def bot_with(updates: list[dict]) -> tuple[TelegramControl, FakeTelegram, Rig]:
    rig, fake = Rig(), FakeTelegram(updates)
    bot = TelegramControl("TOKEN", rig.service)
    bot._client = httpx.Client(transport=httpx.MockTransport(fake))
    return bot, fake, rig


def message(update_id: int, text: str, user: int = ME, chat: int = -500, age: int = 0) -> dict:
    return {
        "update_id": update_id,
        "message": {
            "text": text,
            "date": int(clock.time()) - age,
            "from": {"id": user, "username": "me"},
            "chat": {"id": chat},
        },
    }


def press(update_id: int, data: str, user: int = ME) -> dict:
    return {
        "update_id": update_id,
        "callback_query": {
            "id": f"q{update_id}",
            "from": {"id": user, "first_name": "x"},
            "data": f"{BOOT}|{data}",
            "message": {"chat": {"id": -500}, "message_id": 42},
        },
    }


def test_a_command_in_a_group_is_answered_there_in_html_with_buttons() -> None:
    bot, fake, _ = bot_with([message(7, "/status")])
    bot.poll_once()
    sent = fake.sent("sendMessage")[0]
    assert sent["chat_id"] == -500 and sent["parse_mode"] == "HTML"
    assert "<b>📊 当前状态</b>" in sent["text"]
    assert sent["reply_markup"]["inline_keyboard"][0][0]["text"] == "杠杆 1"
    bot.poll_once()
    assert fake.sent("getUpdates")[1]["offset"] == 8


def test_stale_commands_and_strangers_are_ignored() -> None:
    bot, fake, rig = bot_with(
        [
            message(1, "/pause", age=600),
            message(2, "/pause", user=STRANGER, chat=-777),
            message(3, "hello"),
        ]
    )
    bot.poll_once()
    assert fake.sent("sendMessage") == [] and rig.store.paused() == set()


def test_the_transport_passes_the_chat_so_members_can_read() -> None:
    bot, fake, rig = bot_with(
        [message(1, "/status", user=MEMBER), press(2, "pause|sma_strike", MEMBER)]
    )
    bot.poll_once()
    assert "<b>📊 当前状态</b>" in fake.sent("sendMessage")[0]["text"]
    assert fake.sent("answerCallbackQuery")[0]["text"] == "仅管理员可操作"
    assert rig.store.paused() == set()


def test_a_button_press_edits_the_page_instead_of_sending_a_new_message() -> None:
    bot, fake, rig = bot_with(
        [press(1, "pause|sma_strike", STRANGER), press(2, "pause|sma_strike")]
    )
    bot.poll_once()
    answers = fake.sent("answerCallbackQuery")
    assert [a["text"] for a in answers] == [
        "仅管理员可操作",
        "均线期权：已暂停开仓，现有持仓不受影响。",
    ]
    assert fake.sent("sendMessage") == []
    edit = fake.sent("editMessageText")[0]
    assert edit["message_id"] == 42 and edit["chat_id"] == -500
    assert "⏸ 已暂停开仓" in edit["text"]
    assert rig.store.paused() == {"sma_strike"}


def test_a_confirmation_is_a_new_message_and_an_error_is_a_popup() -> None:
    bot, fake, _ = bot_with([press(1, "close|sma_strike"), press(2, "set|sma_strike|leverage|2")])
    bot.poll_once()
    assert len(fake.sent("sendMessage")) == 1 and "立刻买回" in fake.sent("sendMessage")[0]["text"]
    assert fake.sent("editMessageText") == []
    popup = fake.sent("answerCallbackQuery")[1]
    assert popup["show_alert"] is True and "不能超过风控上限" in popup["text"]


def test_refreshing_an_unchanged_page_is_not_an_error() -> None:
    bot, fake, _ = bot_with([press(1, "status")])
    unchanged = {"ok": False, "description": "Bad Request: message is not modified"}
    fake.failures["editMessageText"] = [httpx.Response(400, json=unchanged)]
    bot.poll_once()
    assert len(fake.sent("editMessageText")) == 1


def test_rate_limit_waits_as_told_then_retries() -> None:
    bot, fake, _ = bot_with([message(1, "/help")])
    waits: list[float] = []
    bot._stop.wait = lambda seconds=None: waits.append(seconds) or False  # type: ignore[method-assign]
    limited = {"ok": False, "parameters": {"retry_after": 7}}
    fake.failures["sendMessage"] = [httpx.Response(429, json=limited)]
    bot.poll_once()
    assert waits == [7.0] and len(fake.sent("sendMessage")) == 2


def test_long_messages_are_split_at_line_ends() -> None:
    assert split_message("a\nb", 10) == ["a\nb"]
    assert split_message("aaaa\nbbbb\ncccc", 9) == ["aaaa\nbbbb", "cccc"]
    assert split_message("x" * 25, 10) == ["x" * 10, "x" * 10, "x" * 5]
    assert split_message("", 10) == [""]

    bot, fake, _ = bot_with([])
    text = "\n".join(["line"] * 2000)
    bot._send(1, Reply(text=text, buttons=bot._service.keyboard(), edit=True), on_message=42)
    sent = fake.sent("sendMessage")
    assert len(sent) > 1 and all(len(part["text"]) <= 4096 for part in sent)
    assert "\n".join(part["text"] for part in sent) == text
    assert [("reply_markup" in part) for part in sent] == [False] * (len(sent) - 1) + [True]
    assert fake.sent("editMessageText") == [], "too long to fit the edited message"


def test_a_read_only_runtime_keeps_its_operators_as_viewers_only() -> None:
    env = {"TELEGRAM_ADMIN_IDS": "42", "TELEGRAM_CHAT_ID": "-100"}
    with pytest.MonkeyPatch.context() as patch:
        for name, value in env.items():
            patch.setenv(name, value)
        runtime = Runtime.from_env().read_only()

    assert runtime.telegram_admin_ids == frozenset()
    # The group, and the operator's direct chat, whose id is the operator's own.
    assert runtime.telegram_viewer_chats == frozenset({-100, 42})


def test_a_service_without_operators_offers_only_what_a_viewer_can_press() -> None:
    rig = Rig(admins=frozenset())
    page = rig.service.handle_command(MEMBER, "m", "/status", GROUP)
    assert page is not None
    verbs = {button.data.split("|")[1] for row in page.buttons for button in row}
    assert verbs == {"view"}
    assert rig.service.keyboard()[0][0].text == "📊 查看状态"

    several = Rig(admins=frozenset(), extra=(STOCKS,))
    overview = several.service.handle_command(MEMBER, "m", "/status", GROUP)
    assert overview is not None
    verbs = {button.data.split("|")[1] for row in overview.buttons for button in row}
    assert verbs == {"view", "status"}


def advisor(answer=lambda: "three collars") -> Section:  # type: ignore[no-untyped-def]
    return Section(
        "collar",
        "collar page",
        lambda: "<b>collar</b> · quiet",
        lambda: ["<b>collar advisor</b>", "nothing today"],
        (Tool("offers", "collars", answer),),
    )


def find(reply: Reply, text: str):  # type: ignore[no-untyped-def]
    return next(b for row in reply.buttons for b in row if b.text == text)


def test_without_sections_one_strategy_still_opens_on_its_own_page() -> None:
    page = Rig().cmd("/status")
    assert "下次开仓" in page.text


def test_with_sections_the_home_page_is_a_short_overview() -> None:
    rig = Rig(sections=(advisor(),))
    page = rig.cmd("/status")
    assert "<b>collar</b> · quiet" in page.text
    assert "nothing today" not in page.text and "下次开仓" not in page.text
    assert find(page, "collar page") and find(page, "均线期权")


def test_a_section_opens_on_its_own_page_with_its_tools_and_a_way_back() -> None:
    rig = Rig(sections=(advisor(),))
    page = rig.service.handle_button(ME, "me", find(rig.cmd("/status"), "collar page").data)
    assert page.edit and page.text == "<b>collar advisor</b>\nnothing today"
    assert find(page, "collars")
    home = rig.service.handle_button(ME, "me", find(page, "← 返回").data)
    assert "<b>collar</b> · quiet" in home.text


def test_the_strategy_page_has_a_way_back_when_there_are_sections() -> None:
    rig = Rig(sections=(advisor(),))
    page = rig.press("view|sma_strike")
    assert "下次开仓" in page.text and "nothing today" not in page.text
    assert find(page, "← 返回")


def test_a_tool_answers_in_a_new_message_and_changes_nothing() -> None:
    asked: list[int] = []

    def answer() -> str:
        asked.append(1)
        return "three collars"

    rig = Rig(sections=(advisor(answer),))
    reply = rig.press("ask|collar|offers")
    assert reply.text == "three collars" and not reply.edit
    assert asked == [1]
    assert rig.actions == [] and rig.store.control_log == []


def test_a_viewer_may_open_a_section_and_press_its_tool_and_a_stranger_may_not() -> None:
    rig = Rig(sections=(advisor(),))
    page = rig.service.handle_button(MEMBER, "them", f"{BOOT}|section|collar", chat_id=GROUP)
    assert "nothing today" in page.text
    viewer = rig.service.handle_button(MEMBER, "them", f"{BOOT}|ask|collar|offers", chat_id=GROUP)
    assert viewer.text == "three collars"
    stranger = rig.service.handle_button(STRANGER, "them", f"{BOOT}|ask|collar|offers")
    assert stranger.text == ""


def test_an_unknown_section_or_tool_is_refused() -> None:
    rig = Rig(sections=(advisor(),))
    assert rig.press("section|other").alert
    assert rig.press("ask|collar|other").alert
    assert rig.press("ask|other|offers").alert


def test_a_read_only_bot_keeps_the_section_and_tool_buttons() -> None:
    rig = Rig(admins=frozenset(), sections=(advisor(),))
    page = rig.service.handle_command(MEMBER, "them", "/status", chat_id=GROUP)
    assert page is not None and find(page, "collar page")
    inside = rig.service.handle_button(MEMBER, "them", f"{BOOT}|section|collar", chat_id=GROUP)
    assert find(inside, "collars") and find(inside, "← 返回")
