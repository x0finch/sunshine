from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import httpx

from arb.config import load_collar
from arb.core.collar import Mood
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote
from arb.runtime.collar_advisor import GIVE_UP_AFTER, CollarAdvisor

D = Decimal
SETTINGS = load_collar(Path("config/strategy.collar.yaml"))
DAY = date(2026, 12, 6)
DUE = datetime(2026, 12, 6, 9, 7, tzinfo=UTC)


def history(level: float, day: date = DAY) -> list[DailyPrice]:
    return [DailyPrice(day - timedelta(days=back), D(str(level))) for back in range(900, 0, -1)]


def chain() -> list[OptionQuote]:
    expiry = datetime(2027, 2, 26, 8, tzinfo=UTC)
    out = []
    for kind, strike, bid, ask in (
        (OptionKind.PUT, 90, "0.019", "0.020"),
        (OptionKind.CALL, 115, "0.021", "0.022"),
    ):
        letter = "P" if kind is OptionKind.PUT else "C"
        contract = OptionContract(
            f"BTC-USD-270226-{strike}-{letter}", "BTC-USD", kind, D(strike), expiry,
            D("0.01"), D(1), D(1), D("0.0001"),
        )  # fmt: skip
        out.append(OptionQuote(contract, D(bid), D(ask), None, None, DUE))
    return out


class Rig:
    """`level` is where the price sat all along: 100 fires at a price of 100, 80 does not."""

    def __init__(self, level: float = 100.0) -> None:
        self.sent: list[str] = []
        self.level = level
        self.fail: Exception | None = None
        self.mood_fail: Exception | None = None
        self.history_calls = 0
        self.asked: list[int] = []
        self.now = DUE
        self.advisor = CollarAdvisor(
            SETTINGS,
            history=self._history,
            price=lambda: D(100),
            chain=chain,
            mood=self._mood,
            send=self.sent.append,
            now=lambda: self.now,
        )

    def _history(self, days: int) -> list[DailyPrice]:
        self.history_calls += 1
        self.asked.append(days)
        if self.fail is not None:
            raise self.fail
        return history(self.level, self.now.date())[-days:]

    def _mood(self) -> Mood:
        if self.mood_fail is not None:
            raise self.mood_fail
        return Mood(DAY, 81, "Extreme Greed")


def test_shipped_settings_load() -> None:
    assert SETTINGS.family == "BTC-USD"
    assert SETTINGS.params.near_high == D("0.03") and SETTINGS.params.max_rise == D("0.10")
    assert SETTINGS.params.min_days == 45 and SETTINGS.params.max_days == 120
    assert len(SETTINGS.params.floors) == 5


def test_nothing_happens_before_the_check_time() -> None:
    rig = Rig()
    rig.advisor.tick(DUE - timedelta(minutes=1))
    assert rig.sent == [] and rig.history_calls == 0


def test_a_signal_pushes_the_offers_once() -> None:
    rig = Rig()
    rig.advisor.tick(DUE)
    rig.advisor.tick(DUE + timedelta(minutes=1))
    assert len(rig.sent) == 1
    text = rig.sent[0]
    assert "领口信号 2026-12-06" in text
    assert "BTC-USD-270226-90-P" in text and "BTC-USD-270226-115-C" in text
    assert "贪婪指数 <b>81</b> · 极度贪婪" in text
    assert "     90  -10%       115  +15%       0 U" in text
    assert "净收 0.001 BTC" in text
    assert "两边各 100 张" in text
    assert "2 次是大顶，5 次不是" in text
    assert text.count("<pre>") == text.count("</pre>") == 1
    assert text.count("<blockquote") == text.count("</blockquote>") == 2
    assert "不是见顶信号" in text


def test_a_lasting_signal_is_not_repeated_until_the_quiet_time_is_over() -> None:
    rig = Rig()
    rig.advisor.tick(DUE)
    for ahead in range(1, 14):
        rig.now = DUE + timedelta(days=ahead)
        rig.advisor.tick(rig.now)
    assert len(rig.sent) == 1
    rig.now = DUE + timedelta(days=14)
    rig.advisor.tick(rig.now)
    assert len(rig.sent) == 2


def test_without_a_signal_only_the_status_page_changes() -> None:
    rig = Rig(level=80.0)
    before = "\n".join(rig.advisor.status_lines())
    assert "正在读取数据" in before
    rig.advisor.tick(DUE)
    assert rig.sent == []
    page = "\n".join(rig.advisor.status_lines())
    assert "贪婪指数 <b>81</b> · 极度贪婪" in page
    assert "信号未触发" in page and "+25.0%" in page
    assert "最近推送：无" in page


def test_the_status_page_names_the_last_push() -> None:
    rig = Rig()
    rig.advisor.tick(DUE)
    page = "\n".join(rig.advisor.status_lines())
    assert "信号已触发" in page and "最近推送：12-06" in page


def test_a_request_lists_offers_whatever_the_signal_says_and_sends_nothing() -> None:
    rig = Rig(level=80.0)
    text = rig.advisor.on_request()
    assert "手动查询" in text and "信号未触发，以下仅供参考" in text
    assert "BTC-USD-270226-90-P" in text
    assert rig.sent == []


def test_a_request_reuses_the_days_history() -> None:
    rig = Rig()
    rig.advisor.on_request()
    rig.advisor.on_request()
    assert rig.history_calls == 1


def test_a_request_without_data_says_so() -> None:
    rig = Rig()
    rig.fail = httpx.ConnectError("down")
    assert "没算出来" in rig.advisor.on_request()


def test_a_missing_mood_index_does_not_stop_the_rule() -> None:
    rig = Rig()
    rig.mood_fail = httpx.ConnectError("down")
    rig.advisor.tick(DUE)
    assert len(rig.sent) == 1 and "贪婪指数 —（没取到）" in rig.sent[0]


def test_missing_data_is_retried_then_reported_once() -> None:
    rig = Rig()
    rig.fail = httpx.ConnectError("down")
    rig.advisor.tick(DUE)
    rig.advisor.tick(DUE + timedelta(minutes=1))
    assert rig.history_calls == 1 and rig.sent == []
    rig.advisor.tick(DUE + GIVE_UP_AFTER)
    rig.advisor.tick(DUE + GIVE_UP_AFTER + timedelta(minutes=10))
    assert len(rig.sent) == 1 and "没算出来" in rig.sent[0]
    assert "没取到数据" in "\n".join(rig.advisor.status_lines()) or "还没有结论" in "\n".join(
        rig.advisor.status_lines()
    )


def test_a_start_long_after_the_check_time_pushes_nothing_that_day() -> None:
    rig = Rig()
    rig.advisor.tick(DUE + SETTINGS.catchup + timedelta(minutes=1))
    assert rig.sent == [] and rig.history_calls == 0


def test_after_the_first_read_only_the_days_since_are_fetched() -> None:
    rig = Rig()
    rig.advisor.on_request()
    rig.now = DUE + timedelta(days=1)
    rig.advisor.on_request()
    rig.advisor.on_request()
    rig.now = DUE + timedelta(days=4)
    text = rig.advisor.on_request()
    assert rig.asked == [SETTINGS.params.high_days, 4, 6]
    assert "已触发" in text


def test_a_failed_top_up_keeps_what_was_known_and_is_tried_again() -> None:
    rig = Rig()
    rig.advisor.on_request()
    rig.now = DUE + timedelta(days=1)
    rig.fail = httpx.ConnectError("down")
    assert "没算出来" in rig.advisor.on_request()
    rig.fail = None
    assert "领口方案" in rig.advisor.on_request()
    assert rig.asked == [SETTINGS.params.high_days, 4, 4]


def test_the_overview_line_gives_the_mood_and_the_signal() -> None:
    rig = Rig(level=80.0)
    assert "读取中" in rig.advisor.summary()
    rig.advisor.tick(DUE)
    assert (
        rig.advisor.summary()
        == "🛡 <b>领口提示</b> · ⚪ 未触发\n　 🤑 贪婪指数 <b>81</b> · 极度贪婪"
    )


def test_a_message_too_long_for_telegram_drops_the_contract_details() -> None:
    from arb.core.collar import offers, read
    from arb.obs import zh

    reading = read(history(100.0), D(100), DAY, SETTINGS.params)
    found = offers(chain(), D(100), DAY, SETTINGS.params) * 60
    text = zh.collar_offers(reading, None, found, SETTINGS, DUE, asked=True)
    assert len(text) <= zh.COLLAR_MESSAGE_ROOM
    assert "<pre>" in text and "合约与盘口" not in text
