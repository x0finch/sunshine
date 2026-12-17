from __future__ import annotations

import json
import re

from arb.items.contracts import CONTRACTS
from arb.obs import zh
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics
from arb.orders import Intent, OrderIntent
from arb.store.records import FillRecord
from tests.fakes import D, OptionKind, contract, utc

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
    events = EventFanout(Metrics(), outbox, dry_run)  # type: ignore[arg-type]
    return events, outbox


def test_fill_refusal_and_alert_messages() -> None:
    events, outbox = fanout()
    events.fill(
        FillRecord(
            "O1", CALL.instrument_id, "SELL", D(10), D("0.0048"), D("0.00003"), utc(2026, 11, 27)
        )
    )
    intent = OrderIntent("c", Intent.SELL_OPEN, CALL, D(10), D("0.0048"))
    events.refused("kill_switch", intent, "TRADING_ENABLED is not true")
    events.alert("forced close: the strategy's close command")
    fill, refusal, alert = outbox.messages
    assert fill == (
        "<b>✅ 成交</b>\n"
        "<b>卖出</b> 10 张 <code>BTC-USD-261211-70000-C</code>\n"
        "价格：<code>0.0048</code>\n"
        "手续费：<code>0.00003</code>"
    )
    assert "规则：<b>总开关</b>" in refusal and "卖出开仓 10 张" in refusal
    assert "详情：交易总开关未打开" in refusal
    assert alert == "<b>⚠️ 报警</b>\nforced close: the strategy&#x27;s close command"


def test_a_dry_run_says_so_in_every_message() -> None:
    events, outbox = fanout(dry_run=True)
    events.alert("x")
    assert outbox.messages[0].startswith("<b>⚠️ 报警（演练，不下单）</b>")


def test_unknown_text_passes_through_untranslated() -> None:
    assert zh.translate("something new") == "something new"


def test_every_reason_the_contract_gives_for_a_dead_key_is_told_in_chinese() -> None:
    codes = json.loads((CONTRACTS / "okx_key_errors.json").read_text())["codes"]
    for code in codes.values():
        told = zh.library_key_venue_refused("3ae51df61f2d", code["reason"])
        assert told.startswith("🔑 密钥库只读密钥复查未通过，已停用 · 3ae51df61f2d\n")
        assert not re.search(r"[a-z]{2}", told.split("\n")[1]), told


def test_a_contract_problem_a_human_can_cause_is_told_in_chinese() -> None:
    told = zh.library_key_refused("3ae51df61f2d", "subaccount uid 448811 belongs to Other-001")
    assert told.endswith("\n子账户 UID 448811 已属于策略 Other-001")
    assert zh.problem("keys: one key as both") == "交易密钥和只读密钥是同一把"


def test_venue_text_is_escaped_so_it_cannot_break_the_markup() -> None:
    events, outbox = fanout()
    events.alert("forced close refused, will retry: price <0.01 & size>5")
    assert outbox.messages[0].endswith("will retry: price &lt;0.01 &amp; size&gt;5")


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
