from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
from pathlib import Path

import httpx

from arb.config import TrendSettings, load_trend
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote
from arb.runtime.trend_advisor import GIVE_UP_AFTER, TrendAdvisor

D = Decimal
SETTINGS = load_trend(Path("config/strategy.trend_options.yaml"))
DAY = date(2026, 12, 3)
DUE = datetime(2026, 12, 3, 9, 5, tzinfo=UTC)


def prices(last: float) -> list[DailyPrice]:
    path = [400.0 - i for i in range(249)]
    first = DAY - timedelta(days=249)
    return [DailyPrice(first + timedelta(days=i), D(str(p))) for i, p in enumerate([*path, last])]


def vols(today: float) -> dict[date, float]:
    out = {DAY - timedelta(days=i): 0.6 for i in range(1, 366)}
    out[DAY] = today
    return out


def chain() -> list[OptionQuote]:
    expiry = datetime(2026, 12, 18, 8, tzinfo=UTC)
    out = []
    for strike, delta in ((300, "0.52"), (320, "0.41"), (340, "0.28")):
        contract = OptionContract(
            f"BTC-USD-261218-{strike}-C", "BTC-USD", OptionKind.CALL, D(strike), expiry,
            D("0.01"), D(1), D(1), D("0.0001"),
        )  # fmt: skip
        out.append(OptionQuote(contract, D("0.019"), D("0.02"), D(delta), D("0.0195"), DUE))
    return out


class Rig:
    def __init__(self, last: float = 302.0, vol: float = 0.3, equity: str | None = "5") -> None:
        self.sent: list[str] = []
        self.calls = 0
        self.fail: Exception | None = None
        self.last, self.vol = last, vol
        self.advisor = TrendAdvisor(
            SETTINGS,
            prices=self._prices,
            volatility=lambda _now: vols(self.vol),
            chain=chain,
            equity=lambda: D(equity) if equity else None,
            send=self.sent.append,
        )

    def _prices(self) -> list[DailyPrice]:
        self.calls += 1
        if self.fail is not None:
            raise self.fail
        return prices(self.last)


def test_shipped_settings_load() -> None:
    assert isinstance(SETTINGS, TrendSettings)
    assert SETTINGS.check_time == time(9, 0) and SETTINGS.delay == timedelta(minutes=5)
    params = SETTINGS.params
    assert (params.fast_days, params.slow_days, params.max_rank) == (6, 60, 0.38)
    assert params.history_days >= 4 * params.slow_days and D(0) < params.budget <= D("0.05")


def test_nothing_happens_before_the_check_time_and_only_once_after() -> None:
    rig = Rig()
    rig.advisor.tick(DUE - timedelta(seconds=1))
    assert rig.calls == 0
    rig.advisor.tick(DUE)
    rig.advisor.tick(DUE + timedelta(minutes=1))
    assert rig.calls == 1 and len(rig.sent) == 1


def test_a_signal_names_the_contract_and_the_size() -> None:
    rig = Rig()
    rig.advisor.tick(DUE)
    text = rig.sent[0]
    assert "买入看涨期权" in text and "BTC-USD-261218-320-C" in text and "Delta 0.41" in text
    # 2.5% of 5 BTC is 0.125 BTC; 0.02 a coin on a 0.01-coin contract is 0.0002 each.
    assert "<code>625</code> 张" in text and "<code>0.125</code> BTC" in text
    assert "程序不会下单" in text and "每 1,000 U" in text


def test_without_account_equity_the_size_is_given_per_thousand_only() -> None:
    rig = Rig(equity=None)
    rig.advisor.tick(DUE)
    assert "按账户" not in rig.sent[0] and "每 1,000 U" in rig.sent[0]


def test_a_cross_with_dear_options_is_announced_as_skipped() -> None:
    rig = Rig(vol=0.9)
    rig.advisor.tick(DUE)
    assert "这次不买" in rig.sent[0] and "BTC-USD-261218" not in rig.sent[0]


def test_a_quiet_day_sends_nothing() -> None:
    rig = Rig(last=151.0)
    rig.advisor.tick(DUE)
    assert rig.calls == 1 and rig.sent == []


def test_missing_data_is_retried_then_reported_once() -> None:
    rig = Rig()
    rig.fail = httpx.ConnectError("down")
    rig.advisor.tick(DUE)
    rig.advisor.tick(DUE + timedelta(minutes=1))  # too soon to retry
    assert rig.calls == 1 and rig.sent == []
    rig.fail = None
    rig.advisor.tick(DUE + timedelta(minutes=6))
    assert rig.calls == 2 and "买入看涨期权" in rig.sent[0]

    late = Rig()
    late.fail = httpx.ConnectError("down")
    late.advisor.tick(DUE)
    late.advisor.tick(DUE + GIVE_UP_AFTER)
    late.advisor.tick(DUE + GIVE_UP_AFTER + timedelta(minutes=10))
    assert late.calls == 2 and len(late.sent) == 1 and "没算出来" in late.sent[0]


def test_a_start_long_after_the_check_time_says_nothing_that_day() -> None:
    rig = Rig()
    rig.advisor.tick(DUE + SETTINGS.catchup + timedelta(minutes=1))
    assert rig.calls == 0 and rig.sent == []
    rig.advisor.tick(DUE + timedelta(days=1))
    assert rig.calls == 1


def test_the_status_page_gets_the_advisors_state() -> None:
    rig = Rig(last=151.0)
    assert "正在读取数据" in "\n".join(rig.advisor.status_lines())
    rig.advisor.look(DUE - timedelta(hours=1))  # before today's check: nothing for today yet
    assert "数据没取到" in "\n".join(rig.advisor.status_lines()) and rig.sent == []

    rig.advisor.tick(DUE)
    text = "\n".join(rig.advisor.status_lines())
    assert "不下单" in text and "没有信号" in text and "向下" in text
    assert "够便宜" in text and "均线上穿" in text and "启动以来没有" in text

    bought = Rig()
    bought.advisor.tick(DUE)
    text = "\n".join(bought.advisor.status_lines())
    assert "已发提示" in text and "建议买入 BTC-USD-261218-320-C" in text

    dear = Rig(vol=0.9)
    dear.advisor.tick(DUE)
    text = "\n".join(dear.advisor.status_lines())
    assert "期权偏贵" in text and "并且期权变便宜" in text and "未买" in text
    assert text.count("<blockquote>") == text.count("</blockquote>") == 1


def test_a_look_at_start_fills_the_page_without_sending() -> None:
    rig = Rig()
    rig.advisor.look(DUE + timedelta(hours=10))
    assert rig.sent == [] and "已发提示" in "\n".join(rig.advisor.status_lines())


def test_the_overview_line_gives_the_verdict() -> None:
    rig = Rig()
    assert "读取中" in rig.advisor.summary()
    rig.advisor.tick(DUE)
    assert rig.advisor.summary().startswith("📈 <b>趋势提示</b> · ")
    assert "读取中" not in rig.advisor.summary()
