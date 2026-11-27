from __future__ import annotations

from datetime import date

from arb.core.ports import DecisionRecord, FillRecord, TradingState
from arb.core.types import Intent, OptionKind, OrderIntent, Position
from arb.obs import zh
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics
from tests.fakes import D, contract, utc

CALL = contract(utc(2026, 12, 11), 70000, OptionKind.CALL)


class RecordingOutbox:
    def __init__(self) -> None:
        self.messages: list[str] = []
        self.buttons: list[tuple] = []
        self.pings: list[str | None] = []

    def message(self, text: str, buttons: tuple = ()) -> None:
        self.messages.append(text)
        self.buttons.append(buttons)

    def ping(self, url: str | None) -> None:
        self.pings.append(url)


def fanout(dry_run: bool = False) -> tuple[EventFanout, RecordingOutbox]:
    outbox = RecordingOutbox()
    events = EventFanout(
        Metrics(),
        outbox,  # type: ignore[arg-type]
        "https://hc/decision",
        dry_run,
        now=lambda: utc(2026, 11, 27, 22),
    )
    return events, outbox


def test_decision_message_is_chinese_and_complete() -> None:
    events, outbox = fanout()
    record = DecisionRecord(
        day=date(2026, 11, 27), done=True, action="OPEN",
        reason="strike 70000 nearest to average",
        index_price=D("61735.4"), moving_average=D("69692.46333"), target="CALL",
        instrument_id=CALL.instrument_id, delta=D("0.1"), contracts=D(10), filled=D(10),
    )  # fmt: skip
    events.decision(record, Position(CALL, D(-10)), D("0.0999620749"))
    assert outbox.messages == [
        "<b>📋 每日决策 2026-11-27</b>\n"
        "动作：<b>开仓</b>\n"
        "原因：行权价 70000 最接近均线\n"
        "指数：<code>61,735.4</code>　均线：<code>69,692.5</code>\n"
        "方向：卖 Call（看涨）\n"
        "合约：<code>BTC-USD-261211-70000-C</code>\n"
        "成交：10 / 10 张\n"
        "持仓：-10 张 <code>BTC-USD-261211-70000-C</code> · 本地时间 12-11 01:00 到期（剩 13 天）\n"
        "赌到期前 BTC 不涨过 <code>70,000</code>（现价 61,735，还有 13.4% 空间）\n"
        "名义 <code>0.1</code> BTC，实际杠杆 <code>1.00</code> 倍\n"
        "权益：<code>0.09996</code> BTC"
    ]
    assert outbox.pings == ["https://hc/decision"]


def test_skip_without_contract_and_dry_run_tag() -> None:
    events, outbox = fanout(dry_run=True)
    record = DecisionRecord(date(2026, 11, 27), True, "SKIP", "no listed expiry in range")
    events.decision(record, None, None)
    text = outbox.messages[0]
    assert text.startswith("<b>📋 每日决策 2026-11-27（演练，不下单）</b>")
    assert "原因：没有符合天数范围的到期日" in text and "持仓：无" in text
    assert "权益：<code>—</code> BTC" in text
    assert "合约" not in text and "成交" not in text


def test_fill_reject_state_and_alert_messages() -> None:
    events, outbox = fanout()
    events.fill(
        FillRecord(
            "O1", CALL.instrument_id, "SELL", D(10), D("0.0048"), D("0.00003"), utc(2026, 11, 27)
        )
    )
    intent = OrderIntent("c", Intent.SELL_OPEN, CALL, D(10), D("0.0048"))
    events.risk_reject("freshness", intent, "index is 75s old")
    events.state_change(TradingState.ACTIVE, TradingState.HALTED, "daily loss 0.0912 > 0.08")
    events.alert("SELL_OPEN BTC-USD-261211-70000-C.OKX not filled in time")
    fill, reject, state, alert = outbox.messages
    assert fill == (
        "<b>✅ 成交</b>\n"
        "<b>卖出</b> 10 张 <code>BTC-USD-261211-70000-C</code>\n"
        "价格：<code>0.0048</code> BTC\n"
        "手续费：<code>0.00003</code> BTC"
    )
    assert "规则：<b>数据新鲜度</b>" in reject and "卖出开仓 10 张" in reject
    assert "正常 → <b>停机</b>" in state and "当日亏损 9.12% 超过上限 8.00%" in state
    assert alert == "<b>⚠️ 报警</b>\n卖出开仓 BTC-USD-261211-70000-C.OKX 超时未成交"


def test_venue_text_is_escaped_so_it_cannot_break_the_markup() -> None:
    events, outbox = fanout()
    events.alert("close order rejected, will retry: price <0.01 & size>5")
    assert outbox.messages[0].endswith("平仓单被拒，将重试：price &lt;0.01 &amp; size&gt;5")


def test_translate_covers_compound_reasons_and_passes_unknown_text() -> None:
    assert (
        zh.translate("strike 70000 nearest to average; rejected: OKX error 51198: Visit")
        == "行权价 70000 最接近均线; 被拒：OKX error 51198: Visit"
    )
    assert zh.translate("dry run: strike not breached") == "演练，未发单：未破行权价"
    assert zh.translate("something new") == "something new"


def test_translate_risk_details() -> None:
    cases = {
        "index is 75s old": "指数价已 75 秒未更新",
        "greeks is missing": "缺少希腊值",
        "HALTED: daily loss 0.0912 > 0.08": "已停机：当日亏损 9.12% 超过上限 8.00%",
        "position loss 0.1600 > 0.15": "持仓浮亏 16.00% 超过上限 15.00%",
        "buy 51 exceeds short 50": "买入 51 张超过了空头持仓 50 张",
        "sell 0.0083 below floor 0.0084": "卖价 0.0083 低于下限 0.0084",
        "short notional 1.01 would exceed 1.0": "空头名义 1.01 BTC 将超过上限 1.0 BTC",
        "daily open cap reached": "已达到每日开仓次数上限",
        "already holding BTC-USD-261211-70000-C.OKX": "已持有 BTC-USD-261211-70000-C.OKX",
        "TRADING_ENABLED is not true": "交易总开关未打开",
    }
    for english, chinese in cases.items():
        assert zh.translate(english) == chinese


def test_outbox_sends_html_and_falls_back_to_plain_text() -> None:
    import httpx

    from arb.obs.outbox import Outbox

    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        import json

        body = json.loads(request.content)
        seen.append(body)
        return httpx.Response(400 if "parse_mode" in body else 200, json={"ok": True})

    outbox = Outbox("token", "42")
    outbox._client = httpx.Client(transport=httpx.MockTransport(handler))
    outbox._send("telegram", "<b>标题</b>\n值：<code>a &lt; b</code>")
    assert seen[0]["parse_mode"] == "HTML" and seen[0]["chat_id"] == "42"
    assert "parse_mode" not in seen[1] and seen[1]["text"] == "标题\n值：a < b"


def test_decision_and_fill_carry_the_operator_buttons_but_alerts_do_not() -> None:
    from arb.control.types import Button

    events, outbox = fanout()
    keyboard = ((Button("刷新", "x|status"),),)
    events.set_keyboard(lambda: keyboard)
    record = DecisionRecord(date(2026, 11, 27), True, "HOLD", "strike not breached")
    events.decision(record, None, None)
    events.alert("market data is 75s old")
    assert outbox.buttons == [keyboard, ()]


def test_an_open_decision_names_the_parameters_it_used() -> None:
    events, outbox = fanout()
    events.set_used_params(lambda: "杠杆 <code>2</code> · 到期目标天数 <code>14</code>")
    opened = DecisionRecord(date(2026, 12, 11), True, "OPEN", "strike 68000 nearest to average")
    held = DecisionRecord(date(2026, 12, 12), True, "HOLD", "strike not breached")
    events.decision(opened, None, None)
    events.decision(held, None, None)
    assert outbox.messages[0].endswith(
        "本次使用：杠杆 <code>2</code> · 到期目标天数 <code>14</code>"
    )
    assert "本次使用" not in outbox.messages[1]


def test_expiry_is_described_with_the_time_left() -> None:
    expiry = utc(2026, 12, 11)
    assert (
        zh.describe_expiry(expiry, utc(2026, 11, 27, 22)) == "本地时间 12-11 01:00 到期（剩 13 天）"
    )
    assert (
        zh.describe_expiry(expiry, utc(2026, 12, 10, 9))
        == "本地时间 12-11 01:00 到期（剩 23 小时）"
    )
    assert (
        zh.describe_expiry(expiry, utc(2026, 12, 11, 7, 40))
        == "本地时间 12-11 01:00 到期（剩 1 小时）"
    )
    assert (
        zh.describe_expiry(expiry, utc(2026, 12, 11, 8)) == "本地时间 12-11 01:00 已到期，等待结算"
    )


def test_display_times_use_the_configured_zone_all_year() -> None:
    assert (
        zh.describe_expiry(utc(2026, 7, 10), utc(2026, 7, 1))
        == "本地时间 07-10 01:00 到期（剩 9 天）"
    )


def test_a_short_option_is_described_as_a_bet_with_its_real_size() -> None:
    call = zh.describe_short_option(False, D(70000), D("61600"), D(-10), D("0.01"), D("0.1"))
    assert call == [
        "赌到期前 BTC 不涨过 <code>70,000</code>（现价 61,600，还有 13.6% 空间）",
        "名义 <code>0.1</code> BTC，实际杠杆 <code>1.00</code> 倍",
    ]
    put = zh.describe_short_option(True, D(60000), D("66000"), D(-200), D("0.01"), D("1"))
    assert put[0] == "赌到期前 BTC 不跌破 <code>60,000</code>（现价 66,000，还有 9.1% 空间）"
    assert put[1] == "名义 <code>2</code> BTC，实际杠杆 <code>2.00</code> 倍"
    breached = zh.describe_short_option(True, D(60000), D("59000"), D(-10), D("0.01"), None)
    assert "⚠️ 已越过行权价" in breached[0] and breached[1] == "名义 <code>0.1</code> BTC"
    unknown = zh.describe_short_option(False, D(70000), None, D(-10), D("0.01"), D("0.1"))
    assert unknown[0] == "赌到期前 BTC 不涨过 <code>70,000</code>"
