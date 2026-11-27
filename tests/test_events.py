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
        self.pings: list[str | None] = []

    def message(self, text: str) -> None:
        self.messages.append(text)

    def ping(self, url: str | None) -> None:
        self.pings.append(url)


def fanout(dry_run: bool = False) -> tuple[EventFanout, RecordingOutbox]:
    outbox = RecordingOutbox()
    return EventFanout(Metrics(), outbox, "https://hc/decision", dry_run), outbox  # type: ignore[arg-type]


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
        "📋 每日决策 2026-11-27\n"
        "动作：开仓\n"
        "原因：行权价 70000 最接近均线\n"
        "指数：61,735.4　均线：69,692.5\n"
        "方向：卖 Call（看涨）\n"
        "合约：BTC-USD-261211-70000-C\n"
        "成交：10 / 10 张\n"
        "持仓：-10 张 BTC-USD-261211-70000-C\n"
        "权益：0.09996 BTC"
    ]
    assert outbox.pings == ["https://hc/decision"]


def test_skip_without_contract_and_dry_run_tag() -> None:
    events, outbox = fanout(dry_run=True)
    record = DecisionRecord(date(2026, 11, 27), True, "SKIP", "no listed expiry in range")
    events.decision(record, None, None)
    text = outbox.messages[0]
    assert text.startswith("📋 每日决策 2026-11-27（演练，不下单）")
    assert "原因：没有符合天数范围的到期日" in text and "持仓：无" in text and "权益：— BTC" in text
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
    assert (
        fill == "✅ 成交\n卖出 10 张 BTC-USD-261211-70000-C\n价格：0.0048 BTC\n手续费：0.00003 BTC"
    )
    assert "规则：数据新鲜度" in reject and "卖出开仓 10 张" in reject
    assert "正常 → 停机" in state and "当日亏损比例 0.0912 超过上限 0.08" in state
    assert alert == "⚠️ 报警\n卖出开仓 BTC-USD-261211-70000-C.OKX 超时未成交"


def test_translate_covers_compound_reasons_and_passes_unknown_text() -> None:
    assert (
        zh.translate("strike 70000 nearest to average; rejected: OKX error 51198: Visit")
        == "行权价 70000 最接近均线; 被拒：OKX error 51198: Visit"
    )
    assert zh.translate("dry run: strike not breached") == "演练，未发单：未破行权价"
    assert zh.translate("something new") == "something new"
