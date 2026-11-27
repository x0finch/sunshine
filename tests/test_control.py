from __future__ import annotations

import json
import time as clock
from dataclasses import replace
from datetime import time, timedelta

import httpx
import pytest

from arb.control.service import ControlService
from arb.control.telegram import TelegramControl
from arb.control.tunables import InvalidValue, effective
from arb.control.types import Action, Reply, Status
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

ME, STRANGER = 111, 999
NOW = utc(2026, 11, 27, 12)
BOOT = "b00t"


class Settings:
    params = STRATEGY


class Rig:
    def __init__(self, limits: RiskLimits = LIMITS) -> None:
        self.store = MemoryStore()
        self.actions: list[Action] = []
        self.now = NOW
        self.status: Status | None = Status(NOW, D("0.09996"), D("28.55"), None, "ACTIVE", False)
        self.service = ControlService(
            strategies=[sma_strike.control(Settings(), limits)],  # type: ignore[arg-type]
            store=self.store,
            admins=frozenset({ME}),
            status=lambda: self.status,
            enqueue=self.actions.append,
            now=lambda: self.now,
            boot=BOOT,
        )

    def cmd(self, text: str, user: int = ME) -> Reply | None:
        return self.service.handle_command(user, "me", text)

    def press(self, data: str, user: int = ME) -> Reply:
        return self.service.handle_button(user, "me", f"{BOOT}|{data}")

    def confirm(self, reply: Reply, user: int = ME, verb: str = "ok") -> Reply:
        token = reply.buttons[0][0].data.split("|")[-1]
        return self.press(f"{verb}|{token}", user)

    def leverage(self) -> D:
        return self.service.params("sma_strike")["leverage"]


TWO_X = replace(LIMITS, max_leverage=D(2))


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
    values = effective(sma_strike.TUNABLES[:1], defaults, {"leverage": "99"})
    assert values == defaults


def test_strangers_get_silence_for_commands_and_a_notice_for_buttons() -> None:
    rig = Rig()
    assert rig.cmd("/status", STRANGER) is None
    assert rig.cmd("/set leverage 0.5", STRANGER) is None
    reply = rig.press("pause|sma_strike", STRANGER)
    assert reply.notice == "无权操作" and reply.text == ""
    assert rig.store.paused() == set() and rig.leverage() == D(1)


def test_status_is_chinese_html_with_buttons() -> None:
    rig = Rig(TWO_X)
    rig.status = Status(NOW, D("0.09996"), D("28.55"), "-10 张 <code>X</code>", "ACTIVE", True)
    reply = rig.cmd("/status")
    assert reply is not None
    for part in (
        "<b>📊 当前状态</b>（演练，不下单）",
        "交易状态：<b>正常</b>",
        "权益：<code>0.09996</code> BTC",
        "保证金率：<code>28.55</code>",
        "持仓：-10 张 <code>X</code>",
        "<b>均线期权</b> · 运行中",
        "杠杆：<code>1</code>（上限 2）",
        "到期目标天数：<code>7</code>",
    ):
        assert part in reply.text, part
    labels = [[b.text for b in row] for row in reply.buttons]
    assert labels == [
        ["杠杆 1", "杠杆 1.5", "杠杆 2"],
        ["⏸ 暂停开仓", "🚪 立刻平仓"],
        ["🔄 刷新", "🛑 全部停机"],
    ]
    assert all(len(b.data.encode()) <= 64 for row in reply.buttons for b in row)


def test_status_before_any_account_data() -> None:
    rig = Rig()
    rig.status = None
    reply = rig.cmd("/start")
    assert reply is not None and "还没读到" in reply.text and reply.buttons


def test_lowering_risk_applies_at_once_and_is_logged() -> None:
    rig = Rig()
    reply = rig.press("set|sma_strike|leverage|0.5")
    assert "杠杆 1 → <b>0.5</b>" in reply.text and "下次开仓生效" in reply.text
    assert rig.leverage() == D("0.5")
    assert rig.store.control_log[-1][2] == "set sma_strike leverage 0.5"
    assert "杠杆：<code>0.5</code>" in rig.cmd("/status").text  # type: ignore[union-attr]
    assert "✎" in rig.cmd("/status").text  # type: ignore[union-attr]


def test_raising_risk_needs_a_second_press_by_the_same_person() -> None:
    rig = Rig(TWO_X)
    ask = rig.press("set|sma_strike|leverage|2")
    assert "风险会增加" in ask.text and rig.leverage() == D(1)
    assert [b.text for b in ask.buttons[0]] == ["✅ 确认", "取消"]

    rig.service._admins = frozenset({ME, 222})
    assert rig.confirm(ask, user=222).notice == "无权操作"
    assert rig.leverage() == D(1)

    done = rig.confirm(ask)
    assert "杠杆 1 → <b>2</b>" in done.text and rig.leverage() == D(2)
    assert rig.confirm(ask).notice == "确认已过期，请重新操作", "a confirmation works once"


def test_confirmation_expires_and_can_be_cancelled() -> None:
    rig = Rig(TWO_X)
    ask = rig.press("set|sma_strike|leverage|2")
    rig.now = NOW + timedelta(seconds=61)
    assert rig.confirm(ask).notice == "确认已过期，请重新操作"
    ask = rig.press("set|sma_strike|leverage|2")
    assert rig.confirm(ask, verb="no").text == "已取消。"
    assert rig.leverage() == D(1)


def test_risk_cap_cannot_be_exceeded() -> None:
    rig = Rig()  # cap is 1.0
    reply = rig.cmd("/set leverage 2")
    assert reply is not None and "不能超过风控上限 1" in reply.text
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
        reply = rig.cmd(text)
        assert reply is not None and expected in reply.text, text
    assert rig.store.param_overrides() == {} and rig.store.control_log == []


def test_typed_set_with_and_without_the_strategy_name_and_reset() -> None:
    rig = Rig()
    rig.cmd("/set target_days 10")
    rig.cmd("/set@my_bot sma_strike max_days 20")
    values = rig.service.params("sma_strike")
    assert values["target_days"] == D(10) and values["max_days"] == D(20)
    assert "到期目标天数 10 → <b>7</b>" in rig.cmd("/reset target_days").text  # type: ignore[union-attr]
    assert rig.service.params("sma_strike")["target_days"] == D(7)
    assert "target_days" not in rig.store.param_overrides()["sma_strike"]


def test_pause_and_resume_persist_in_the_store() -> None:
    rig = Rig()
    assert "已暂停开仓" in rig.press("pause|sma_strike").text
    assert rig.service.is_paused("sma_strike") and rig.store.paused() == {"sma_strike"}
    status = rig.cmd("/status")
    assert status is not None and "⏸ 已暂停开仓" in status.text
    assert status.buttons[1][0].text == "▶️ 恢复开仓"
    rig.press("resume|sma_strike")
    assert not rig.service.is_paused("sma_strike")


def test_close_and_halt_need_confirmation_then_queue_an_action() -> None:
    rig = Rig()
    ask = rig.press("close|sma_strike")
    assert "立刻买回全部持仓" in ask.text and rig.actions == []
    rig.confirm(ask)
    assert rig.actions == [Action("close", "sma_strike")] and rig.service.is_paused("sma_strike")

    ask = rig.cmd("/halt")
    assert ask is not None and "恢复只能在服务器上操作" in ask.text
    rig.confirm(ask)
    assert rig.actions[-1] == Action("halt")


def test_buttons_from_before_a_restart_are_refused() -> None:
    rig = Rig()
    reply = rig.service.handle_button(ME, "me", "old1|pause|sma_strike")
    assert reply.notice.startswith("按钮已过期") and rig.store.paused() == set()
    assert rig.service.handle_button(ME, "me", "garbage").notice.startswith("按钮已过期")


def test_help_lists_every_tunable() -> None:
    reply = Rig().cmd("/help")
    assert reply is not None
    for tunable in sma_strike.TUNABLES:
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

    def __call__(self, request: httpx.Request) -> httpx.Response:
        method = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content)
        self.calls.append((method, body))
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
            message(2, "/pause", user=STRANGER),
            message(3, "hello"),
        ]
    )
    bot.poll_once()
    assert fake.sent("sendMessage") == [] and rig.store.paused() == set()


def test_a_button_press_is_always_answered() -> None:
    def press(update_id: int, user: int) -> dict:
        return {
            "update_id": update_id,
            "callback_query": {
                "id": f"q{update_id}",
                "from": {"id": user, "first_name": "x"},
                "data": f"{BOOT}|pause|sma_strike",
                "message": {"chat": {"id": -500}},
            },
        }

    bot, fake, rig = bot_with([press(1, STRANGER), press(2, ME)])
    bot.poll_once()
    answers = fake.sent("answerCallbackQuery")
    assert [a["text"] for a in answers] == ["无权操作", "已执行"]
    assert len(fake.sent("sendMessage")) == 1 and rig.store.paused() == {"sma_strike"}
