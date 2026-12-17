"""The collar advisor's template: the bundle the console offers, its rule, what it sends the
human and what it remembers.

Only the outside world is stood in for: the venue's and the mood index's HTTP answers
(`Venue`), the clock, and the source's warden on `orders.sock`, which keeps its memory, its
notices, its panel and its report as a source's warden does and has no order part.
"""

from __future__ import annotations

import json
import sys
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from functools import partial
from pathlib import Path
from typing import Any

import httpx
import pytest

import sunshine
from arb.hosted.fake_okx import FakeOkx
from arb.items.contracts import panel_problems, report_problems
from arb.store.warden_tables import MemoryWardenTables, Press
from sunshine import source as runner
from tests.hosted_node import (
    SourceProcess,
    SourceWarden,
    off_its_check_hour,
    temporary_directory,
)

SOURCE = Path(__file__).resolve().parents[1] / "templates" / "collar"
TEMPLATE = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts" / "templates" / "collar.json").read_text()
)
# The bundle's modules import each other by their file names, as in its sandbox.
sys.path.append(str(SOURCE))

import collar_source  # noqa: E402

import collar_advisor  # noqa: E402
import collar_market  # noqa: E402
import collar_words  # noqa: E402
from collar_rule import (  # noqa: E402
    DailyPrice,
    IncompleteHistory,
    OptionContract,
    OptionKind,
    OptionQuote,
    offers,
    read,
)
from collar_settings import Settings  # noqa: E402

D = Decimal
SHIPPED: dict[str, Any] = json.loads((SOURCE / "settings.json").read_text())
SETTINGS = Settings(SHIPPED)
PARAMS = SETTINGS.params
TODAY = date(2026, 12, 6)
DUE = datetime(2026, 12, 6, 9, 7, tzinfo=UTC)
HISTORY_URL = "/api/v5/market/history-index-candles"


def test_the_template_the_console_offers_is_the_code_kept_here() -> None:
    files = sorted([*SOURCE.glob("*.py"), SOURCE / "settings.json"])
    assert TEMPLATE["files"] == {f.name: f.read_text() for f in files}, (
        "run scripts/make_templates.py after changing the template's files"
    )
    # Its process reaches the mood index only because the template declares its host.
    assert TEMPLATE["hosts"] == [httpx.URL(collar_market.MOOD_URL).host]


def test_the_shipped_settings_are_the_backtests() -> None:
    assert SETTINGS.family == "BTC-USD" and SETTINGS.index_symbol == "BTC-USD"
    assert datetime.combine(TODAY, SETTINGS.check_time, tzinfo=UTC) + SETTINGS.delay == DUE
    assert SETTINGS.catchup == timedelta(hours=6)
    assert SETTINGS.repeat_after == timedelta(days=14)
    assert PARAMS.high_days == 1460 and PARAMS.rise_days == 30
    assert PARAMS.near_high == D("0.03") and PARAMS.max_rise == D("0.10")
    assert PARAMS.min_days == 45 and PARAMS.max_days == 120
    assert PARAMS.floors == (D("0.05"), D("0.10"), D("0.15"), D("0.20"), D("0.25"))


# -- the rule ---------------------------------------------------------------------------


def history(days: int = 800, level: float = 100.0, peak: float = 100.0) -> list[DailyPrice]:
    """Flat at `level`, with one day at `peak` 100 days ago."""
    out = []
    for back in range(days, 0, -1):
        price = peak if back == 100 else level
        out.append(DailyPrice(TODAY - timedelta(days=back), D(str(price))))
    return out


def quote(
    kind: OptionKind, strike: int, bid: str | None, ask: str | None, days: int = 60
) -> OptionQuote:
    expiry = datetime.combine(TODAY + timedelta(days=days), datetime.min.time(), UTC).replace(
        hour=8
    )
    letter = "P" if kind is OptionKind.PUT else "C"
    contract = OptionContract(
        f"BTC-USD-{expiry:%y%m%d}-{strike}-{letter}", kind, D(strike), expiry, D("0.01")
    )
    return OptionQuote(contract, D(bid) if bid else None, D(ask) if ask else None)


def test_near_the_high_with_a_slow_rise_fires() -> None:
    reading = read(history(peak=102), D(100), TODAY, PARAMS)
    assert reading.fired
    assert reading.high == D(102)
    assert reading.rise == 0


def test_a_fast_rise_to_the_high_does_not_fire() -> None:
    reading = read(history(level=80), D(100), TODAY, PARAMS)
    assert reading.from_high == 0
    assert reading.rise == D("0.25")
    assert not reading.fired


def test_far_below_the_high_does_not_fire() -> None:
    reading = read(history(peak=150), D(100), TODAY, PARAMS)
    assert not reading.fired
    assert round(reading.from_high, 3) == D("-0.333")


def test_a_high_older_than_the_window_is_forgotten() -> None:
    old = [DailyPrice(TODAY - timedelta(days=PARAMS.high_days + 50), D(500))]
    reading = read([*old, *history(days=PARAMS.high_days)], D(100), TODAY, PARAMS)
    assert reading.high == D(100)


def test_short_or_stale_history_gives_no_reading() -> None:
    with pytest.raises(IncompleteHistory):
        read(history(days=20), D(100), TODAY, PARAMS)
    stale = [p for p in history() if p.day < TODAY - timedelta(days=5)]
    with pytest.raises(IncompleteHistory):
        read(stale, D(100), TODAY, PARAMS)
    with pytest.raises(IncompleteHistory):
        read(history(days=300), D(100), TODAY, PARAMS)


def test_the_highest_call_that_pays_for_the_put_is_offered() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.CALL, 110, "0.030", "0.031"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
        quote(OptionKind.CALL, 120, "0.015", "0.016"),
    ]
    found = offers(chain, D(100), TODAY, PARAMS)
    assert len(found) == 1
    collar = found[0]
    assert collar.put.contract.strike == 90 and collar.call.contract.strike == 115
    assert collar.credit == D("0.001")
    assert collar.floor == D("-0.1") and collar.cap == D("0.15")
    assert collar.days == 60


def test_each_floor_and_expiry_gets_its_own_offer_nearest_first() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.PUT, 80, "0.009", "0.010"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
        quote(OptionKind.CALL, 130, "0.011", "0.012"),
        quote(OptionKind.PUT, 90, "0.029", "0.030", days=90),
        quote(OptionKind.CALL, 120, "0.031", "0.032", days=90),
    ]
    found = offers(chain, D(100), TODAY, PARAMS)
    assert [(c.days, int(c.put.contract.strike), int(c.call.contract.strike)) for c in found] == [
        (60, 90, 115),
        (60, 80, 130),
        (90, 90, 120),
    ]


def test_no_offer_when_no_call_pays_for_the_put() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020"),
        quote(OptionKind.CALL, 115, "0.010", "0.011"),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []


def test_contracts_outside_the_tenor_or_without_a_price_are_ignored() -> None:
    chain = [
        quote(OptionKind.PUT, 90, "0.019", "0.020", days=10),
        quote(OptionKind.CALL, 115, "0.021", "0.022", days=10),
        quote(OptionKind.PUT, 90, "0.019", None),
        quote(OptionKind.CALL, 115, None, "0.022"),
        quote(OptionKind.PUT, 90, "0.019", "0.020", days=300),
        quote(OptionKind.CALL, 115, "0.021", "0.022", days=300),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []


def test_a_strike_far_from_every_wanted_floor_is_not_used() -> None:
    chain = [
        quote(OptionKind.PUT, 60, "0.001", "0.002"),
        quote(OptionKind.CALL, 115, "0.021", "0.022"),
    ]
    assert offers(chain, D(100), TODAY, PARAMS) == []


# -- the advisor, with the venue and its warden stood in ----------------------------------


def _option(symbol: str) -> dict[str, str]:
    """An option as OKX lists it; 0.01 BTC a contract, as its coin-margined BTC options."""
    _, _, day, strike, kind = symbol.split("-")
    expiry = datetime.strptime(day, "%y%m%d").replace(hour=8, tzinfo=UTC)
    return {
        "instId": symbol,
        "optType": kind,
        "stk": strike,
        "expTime": str(int(expiry.timestamp() * 1000)),
        "ctVal": "1",
        "ctMult": "0.01",
        "state": "live",
    }


class Venue:
    """OKX's public REST and alternative.me, as far as the advisor reads them.

    `level` is where the index closed every day: with the index at 100 now, 100 fires and
    80 does not.
    """

    def __init__(self, now: Callable[[], datetime], level: float = 100.0) -> None:
        self._now = now
        self.level = level
        self.down = False
        self.mood_down = False
        # Cleared, OKX takes a request and does not answer until it is set again.
        self.answering = threading.Event()
        self.answering.set()
        self.requests: list[httpx.Request] = []
        # symbol -> (bid, ask)
        self.book: dict[str, tuple[str, str]] = {
            "BTC-USD-270226-90-P": ("0.019", "0.020"),
            "BTC-USD-270226-115-C": ("0.021", "0.022"),
        }
        self.transport = httpx.MockTransport(self._answer)

    def asked(self, path: str) -> int:
        return len([r for r in self.requests if r.url.path == path])

    def _answer(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.host == "api.alternative.me":
            if self.mood_down:
                raise httpx.ConnectError("down")
            at = str(int(self._now().timestamp()))
            row = {"value": "81", "value_classification": "Extreme Greed", "timestamp": at}
            return httpx.Response(200, json={"data": [row]})
        assert request.url.host == "www.okx.com"
        self.answering.wait()
        if self.down:
            raise httpx.ConnectError("down")
        query, path = request.url.params, request.url.path
        data: list[Any]
        if path == HISTORY_URL:
            assert query["bar"] == "1Dutc" and query["instId"] == "BTC-USD"
            data = self._candles(query.get("after"), int(query["limit"]))
        elif path == "/api/v5/market/index-tickers":
            data = [{"instId": "BTC-USD", "idxPx": "100"}]
        elif path == "/api/v5/market/tickers":
            data = [{"instId": s, "bidPx": b, "askPx": a} for s, (b, a) in self.book.items()]
        elif path == "/api/v5/public/instruments":
            assert query["instType"] == "OPTION" and query["instFamily"] == "BTC-USD"
            data = [_option(s) for s in self.book]
        else:
            return httpx.Response(404)
        return httpx.Response(200, json={"code": "0", "msg": "", "data": data})

    def _candles(self, after: str | None, limit: int) -> list[list[str]]:
        """Daily candles for 900 days, newest first; today's is still moving."""
        today = datetime.combine(self._now().date(), datetime.min.time(), UTC)
        rows = []
        for back in range(900):
            opened = today - timedelta(days=back)
            ts = int(opened.timestamp() * 1000)
            if after is not None and ts >= int(after):
                continue
            price = str(self.level)
            rows.append([str(ts), price, price, price, price, "0" if back == 0 else "1"])
        return rows[:limit]


class Rig:
    def __init__(self, directory: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.now = DUE
        self.venue = Venue(lambda: self.now)
        self.tables = MemoryWardenTables()
        self.said: list[str] = []
        self.directory = directory
        # It was enabled with no read-only key. An hour of the test's clock is an hour of the
        # warden's notice limit.
        self.warden = SourceWarden(
            directory, "Collar-001", self.tables, self.said, seconds=lambda: self.now.timestamp()
        )
        monkeypatch.setenv("HOSTED_SANDBOX", str(directory))
        monkeypatch.setenv("ARB_ENV", "live")
        monkeypatch.setattr(collar_market, "LONG_HISTORY_PAUSE_SECS", 0.0)
        # Every client the bundle makes reaches the stand-in venue and nothing else.
        client = partial(httpx.Client, transport=self.venue.transport, trust_env=False)
        monkeypatch.setattr(httpx, "Client", client)
        self.advisor = self.restart()

    def restart(self) -> Any:
        """A new process: nothing is left of the last one but what its warden keeps."""
        self.advisor = collar_advisor.Advisor(
            SETTINGS, collar_market.Reads(demo=False), lambda: self.now
        )
        return self.advisor

    def tick(self, now: datetime) -> None:
        self.now = now
        self.advisor.tick(now)

    def report(self) -> dict[str, Any]:
        report: dict[str, Any] = self.advisor.report()
        assert report_problems(report) == []
        return report

    def close(self) -> None:
        self.warden.close()
        # Advice only, whatever happened: it asked its warden for nothing of the order path.
        assert self.warden.order_asks == []


@pytest.fixture
def rig(monkeypatch: pytest.MonkeyPatch) -> Iterator[Rig]:
    with temporary_directory() as directory:
        rig = Rig(Path(directory), monkeypatch)
        yield rig
        rig.close()


def texts(report: dict[str, Any]) -> str:
    return "\n".join(d["text"] for d in report.get("details", []))


def figures(report: dict[str, Any]) -> dict[str, float]:
    return {m["name"]: m["value"] for m in report.get("metrics", [])}


def test_nothing_happens_before_the_check_time(rig: Rig) -> None:
    rig.tick(DUE - timedelta(minutes=1))
    assert rig.said == [] and rig.venue.requests == []
    report = rig.report()
    assert report["state"] == "读取中" and "正在读取数据" in report["summary"]
    assert report["next_at"] == "2026-12-06T09:07:00Z"


def test_a_signal_sends_the_offers_once(rig: Rig) -> None:
    rig.tick(DUE)
    rig.tick(DUE + timedelta(minutes=1))
    [text] = rig.said
    # As the warden marks every notice of a source's code; the rest is the advisor's words.
    assert text.startswith("<b>📝 数据源的消息 · Collar-001</b>\n🛡 领口信号 2026-12-06")
    assert "BTC 100　🤑 贪婪指数 81 · 极度贪婪" in text
    assert "距 4 年高点 100：+0.0%" in text and "近 30 天：+0.0%" in text
    assert "不是见顶信号" in text
    # 0.01 BTC a contract at the venue: a hundred contracts a coin.
    assert "两边各 100 张" in text
    assert "到期（剩 81 天）" in text
    assert "保底 90（-10%）　封顶 115（+15%）　净收 0 U" in text
    assert "买 BTC-USD-270226-90-P @ 0.02\n" in text
    assert "卖 BTC-USD-270226-115-C @ 0.021　净收 0.001 BTC" in text
    assert "2 次是大顶，5 次不是" in text and "只提示，不下单" in text


def test_a_lasting_signal_is_not_repeated_until_the_quiet_time_is_over(rig: Rig) -> None:
    rig.tick(DUE)
    for ahead in range(1, 14):
        rig.tick(DUE + timedelta(days=ahead))
    assert len(rig.said) == 1
    rig.tick(DUE + timedelta(days=14))
    assert len(rig.said) == 2
    assert "领口信号 2026-12-20" in rig.said[1]


def test_without_a_signal_only_the_report_changes(rig: Rig) -> None:
    rig.venue.level = 80.0
    rig.tick(DUE)
    assert rig.said == []
    report = rig.report()
    assert report["summary"] == "⚪ 信号未触发（12-06）。只提示，不下单。"
    assert report["state"] == "未触发"
    assert figures(report) == {
        "BTC 现价": 100.0,
        "4 年高点": 100.0,
        "距 4 年高点": 0.0,
        "近 30 天涨幅": 0.25,
        "贪婪指数（极度贪婪）": 81,
    }
    assert "触发条件：离最高点 3% 以内，且近 30 天涨幅不到 10%。" in texts(report)
    assert "最近推送：无。" in texts(report)
    # Today is looked at; the next look is tomorrow's.
    assert report["next_at"] == "2026-12-07T09:07:00Z"


def test_the_report_names_the_last_signal_sent(rig: Rig) -> None:
    rig.tick(DUE)
    report = rig.report()
    assert report["summary"] == "🟢 信号已触发（12-06）。只提示，不下单。"
    assert report["state"] == "已触发" and "最近推送：12-06。" in texts(report)


def test_a_request_lists_offers_whatever_the_signal_says(rig: Rig) -> None:
    rig.venue.level = 80.0
    [text] = rig.advisor.on_request()
    assert text.startswith("🛡 领口方案 · 手动查询\n")
    assert "⚪ 信号未触发，以下仅供参考" in text
    assert "买 BTC-USD-270226-90-P @ 0.02" in text
    assert rig.said == [] and "collar" not in rig.tables.state


def test_a_request_reuses_the_days_history(rig: Rig) -> None:
    rig.advisor.on_request()
    first = rig.venue.asked(HISTORY_URL)
    rig.advisor.on_request()
    assert first > 1 and rig.venue.asked(HISTORY_URL) == first


def test_a_request_without_data_says_so(rig: Rig) -> None:
    rig.venue.down = True
    assert rig.advisor.on_request() == ["⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再点。"]


def test_a_missing_mood_index_does_not_stop_the_rule(rig: Rig) -> None:
    rig.venue.mood_down = True
    rig.tick(DUE)
    assert len(rig.said) == 1 and "贪婪指数 —（没取到）" in rig.said[0]
    assert "贪婪指数 —（没取到）。" in texts(rig.report())


def test_missing_data_is_retried_then_reported_once(rig: Rig) -> None:
    rig.venue.down = True
    rig.tick(DUE)
    rig.tick(DUE + timedelta(minutes=1))
    # One try, then nothing for five minutes.
    assert rig.venue.asked(HISTORY_URL) == 1 and rig.said == []
    rig.tick(DUE + collar_advisor.GIVE_UP_AFTER)
    rig.tick(DUE + collar_advisor.GIVE_UP_AFTER + timedelta(minutes=10))
    [text] = rig.said
    assert "⚠️ 领口提示 2026-12-06 没算出来\n数据没取到，明天照常检查。" in text
    report = rig.report()
    assert report["state"] == "没取到" and "还没有结论" in report["summary"]
    # A restart that day does not say it again.
    rig.restart()
    rig.tick(DUE + collar_advisor.GIVE_UP_AFTER + timedelta(minutes=20))
    assert len(rig.said) == 1


def test_a_failed_look_keeps_the_last_conclusion_in_the_report(rig: Rig) -> None:
    rig.tick(DUE)
    rig.venue.down = True
    rig.tick(DUE + timedelta(days=1))
    rig.tick(DUE + timedelta(days=1) + collar_advisor.GIVE_UP_AFTER)
    report = rig.report()
    assert report["state"] == "已触发（数据未更新）"
    assert "最近一次检查没取到数据，以上是之前的结论" in texts(report)


def test_a_start_long_after_the_check_time_sends_nothing_that_day(rig: Rig) -> None:
    rig.tick(DUE + SETTINGS.catchup + timedelta(minutes=1))
    assert rig.said == [] and rig.venue.requests == []


def test_after_the_first_read_only_the_days_since_are_fetched(rig: Rig) -> None:
    rig.advisor.on_request()
    # 900 days in pages of a hundred, and one more that comes back empty.
    assert rig.venue.asked(HISTORY_URL) == 10
    rig.now = DUE + timedelta(days=1)
    rig.advisor.on_request()
    rig.advisor.on_request()
    assert rig.venue.asked(HISTORY_URL) == 11
    rig.now = DUE + timedelta(days=4)
    [text] = rig.advisor.on_request()
    assert rig.venue.asked(HISTORY_URL) == 12
    assert "已触发" in text


def test_a_failed_top_up_keeps_what_was_known_and_is_tried_again(rig: Rig) -> None:
    rig.advisor.on_request()
    rig.now = DUE + timedelta(days=1)
    rig.venue.down = True
    assert "没算出来" in rig.advisor.on_request()[0]
    rig.venue.down = False
    assert "领口方案" in rig.advisor.on_request()[0]
    assert rig.venue.asked(HISTORY_URL) == 12


def test_a_restart_on_the_day_of_a_signal_does_not_send_it_again(rig: Rig) -> None:
    rig.tick(DUE)
    assert json.loads(rig.tables.state["collar"]) == {"done": "2026-12-06", "pushed": "2026-12-06"}
    asked = len(rig.venue.requests)
    rig.restart()
    rig.tick(DUE + timedelta(minutes=30))
    assert len(rig.said) == 1 and len(rig.venue.requests) == asked


def test_the_quiet_time_of_a_spell_outlasts_a_restart(rig: Rig) -> None:
    rig.tick(DUE)
    rig.restart()
    rig.tick(DUE + timedelta(days=3))
    assert len(rig.said) == 1
    assert "最近推送：12-06。" in texts(rig.report())
    rig.restart()
    rig.tick(DUE + timedelta(days=14))
    assert len(rig.said) == 2


def test_while_its_memory_cannot_be_read_it_does_not_look(rig: Rig) -> None:
    rig.tables.down = True
    rig.tick(DUE)
    assert rig.said == [] and rig.venue.requests == []
    rig.tables.down = False
    rig.tick(DUE + timedelta(minutes=1))
    assert len(rig.said) == 1


def test_a_signal_the_warden_refused_is_sent_the_next_day(rig: Rig) -> None:
    for minute in range(20):
        assert sunshine.notify(f"第 {minute} 条")
    rig.tick(DUE)
    assert len(rig.said) == 20
    assert "最近推送：无。" in texts(rig.report())
    rig.tick(DUE + timedelta(days=1))
    assert "领口信号 2026-12-07" in rig.said[20]


def many(expiries: int) -> dict[str, tuple[str, str]]:
    """Five floors with a call that pays for each, on every expiry."""
    book = {}
    for month in range(expiries):
        day = f"{date(2027, 1, 22) + timedelta(days=7 * month):%y%m%d}"
        for floor in range(5):
            ask = f"0.0{20 - 2 * floor}"
            book[f"BTC-USD-{day}-{95 - 5 * floor}-P"] = ("0.001", ask)
            book[f"BTC-USD-{day}-{110 + 5 * floor}-C"] = (ask, "0.5")
    return book


def test_a_long_list_is_sent_as_several_notices_the_warden_takes(rig: Rig) -> None:
    rig.venue.book = many(expiries=4)
    rig.tick(DUE)
    assert 1 < len(rig.said) <= collar_words.MAX_NOTICES
    total = len(rig.said)
    assert f"领口信号 2026-12-06 · 价格在高位停住了（1/{total}）" in rig.said[0]
    assert all(f"🛡 领口方案（{n}/{total}）" in rig.said[n - 1] for n in range(2, total + 1))
    whole = "\n".join(rig.said)
    # Every collar with its contracts, and the closing words once.
    assert whole.count("保底 ") == whole.count("买 BTC-USD-") == whole.count("卖 BTC-USD-") == 20
    assert whole.count("只提示，不下单") == 1


def test_a_list_too_long_for_a_few_notices_drops_the_contract_details(rig: Rig) -> None:
    rig.venue.book = many(expiries=11)
    notices = rig.advisor.on_request()
    assert len(notices) <= collar_words.MAX_NOTICES
    assert all(len(n) <= sunshine.MAX_TEXT for n in notices)
    whole = "\n".join(notices)
    assert whole.count("保底 ") == 55 and "买 BTC-USD-" not in whole


# -- the source, as its runner loads it -------------------------------------------------------


class Hosted:
    """The template's source on the clock of the day, checked at once: its check time is
    midnight and any hour of the day still counts."""

    def __init__(self, rig: Rig) -> None:
        self.rig = rig
        rig.now = datetime.now(UTC)
        self.settings = {**SHIPPED, "check_time_utc": "00:00", "delay_mins": 0, "catchup_hours": 24}
        self.sources: list[Any] = []

    def start(self, settings: dict[str, Any] | None = None) -> Any:
        source = runner.load_source(TEMPLATE["entry"], settings or self.settings)
        self.sources.append(source)
        return source

    def loop(self, source: Any) -> Any:
        """The runner's loop, on the schedule the template gives its manifest."""
        return runner.loop(source, TEMPLATE["run"]["every_secs"])

    def wait(self, done: Callable[[], bool], secs: float = 20.0) -> None:
        deadline = time.monotonic() + secs
        while time.monotonic() < deadline:
            if done():
                return
            time.sleep(0.05)
        raise AssertionError(f"timed out; said={self.rig.said}")


@pytest.fixture
def hosted(rig: Rig) -> Iterator[Hosted]:
    hosted = Hosted(rig)
    yield hosted
    for source in hosted.sources:
        source.close()


def test_the_template_is_a_source_on_a_schedule_with_no_key_and_no_newer_interface() -> None:
    cls = runner.entry_class(TEMPLATE["entry"])
    assert cls.INTERFACE_VERSION == sunshine.INTERFACE_VERSION
    assert TEMPLATE["type"] == "source" and TEMPLATE["run"] == {"every_secs": 300}
    # It reads public data only.
    assert "read_key" not in TEMPLATE


def test_started_on_a_day_of_a_signal_the_source_sends_it_and_reports_itself(
    hosted: Hosted,
) -> None:
    source = hosted.start()
    rig = hosted.rig
    hosted.wait(lambda: len(rig.said) == 1)
    assert f"🛡 领口信号 {rig.now:%Y-%m-%d} · 价格在高位停住了" in rig.said[0]
    hosted.wait(lambda: "collar" in rig.tables.state)
    # As its runner does every few seconds.
    hosted.loop(source).tick()
    assert rig.tables.panel is not None and panel_problems(rig.tables.panel) == []
    # A source has no pause, resume or close: its one command is its own.
    assert rig.tables.panel == {
        "defaults": [],
        "commands": [{"command": "offers", "description": "🛡 计算领口方案"}],
    }
    report = rig.tables.report
    assert report is not None and report["state"] == "已触发"
    assert report["summary"] == f"🟢 信号已触发（{rig.now:%m-%d}）。只提示，不下单。"
    # Its only requests are reads: the venue's public data and the mood index.
    assert {r.method for r in rig.venue.requests} == {"GET"}
    assert {r.url.host for r in rig.venue.requests} == {"www.okx.com", "api.alternative.me"}


def test_the_first_report_after_a_start_already_carries_the_days_figures(hosted: Hosted) -> None:
    rig = hosted.rig
    # The venue is slower than the runner, which asks the moment the source is loaded.
    rig.venue.answering.clear()
    slow = threading.Timer(0.3, rig.venue.answering.set)
    slow.start()
    try:
        hosted.loop(hosted.start()).tick()
    finally:
        slow.cancel()
        rig.venue.answering.set()
    report = rig.tables.report
    assert report is not None and report_problems(report) == []
    assert report["state"] == "已触发"
    assert report["summary"] == f"🟢 信号已触发（{rig.now:%m-%d}）。只提示，不下单。"
    assert figures(report)["BTC 现价"] == 100.0 and figures(report)["4 年高点"] == 100.0


def test_a_first_look_that_hangs_still_yields_a_report_after_the_bound(
    hosted: Hosted, monkeypatch: pytest.MonkeyPatch
) -> None:
    rig = hosted.rig
    monkeypatch.setattr(collar_source, "FIRST_LOOK_WAIT_SECS", 0.2)
    rig.venue.answering.clear()
    try:
        panel = hosted.loop(hosted.start())
        panel.tick()
        report = rig.tables.report
        assert report is not None and report_problems(report) == []
        assert report["state"] == "读取中"
        assert report["summary"] == "程序刚启动，正在读取数据。只提示，不下单。"
        # Only the first report waits: a press during the same look is answered at once.
        monkeypatch.setattr(collar_source, "FIRST_LOOK_WAIT_SECS", 3600.0)
        rig.tables.presses.append(Press("press-1", "offers", None))
        panel.tick()
        assert "已开始计算领口方案" in rig.tables.answers["press-1"]["text"]
    finally:
        rig.venue.answering.set()


def test_a_press_of_its_command_is_answered_at_once_and_the_list_follows(hosted: Hosted) -> None:
    rig = hosted.rig
    rig.venue.level = 80.0
    panel = hosted.loop(hosted.start())
    panel.tick()
    rig.tables.presses.append(Press("press-1", "offers", None))
    panel.tick()
    assert rig.tables.answers["press-1"] == {
        "text": "已开始计算领口方案。结果稍后发到 Telegram。只提示，不下单。"
    }
    hosted.wait(lambda: len(rig.said) == 1)
    assert "🛡 领口方案 · 手动查询" in rig.said[0]
    assert "⚪ 信号未触发，以下仅供参考" in rig.said[0]
    assert "买 BTC-USD-270226-90-P @ 0.02" in rig.said[0]


def test_a_source_started_again_the_same_day_sends_no_second_signal(hosted: Hosted) -> None:
    rig = hosted.rig
    first = hosted.start()
    hosted.wait(lambda: "collar" in rig.tables.state)
    first.close()
    hosted.sources.remove(first)
    again = hosted.start()
    # Its first report waits for its first look, which reads the venue without the chain.
    asked = rig.venue.asked("/api/v5/market/index-tickers")
    hosted.wait(lambda: rig.venue.asked("/api/v5/market/index-tickers") > asked)
    hosted.wait(lambda: again.read()["state"] == "已触发")
    assert len(rig.said) == 1


def test_a_setting_the_advisor_does_not_read_keeps_it_from_starting(hosted: Hosted) -> None:
    with pytest.raises(ValueError, match="unknown settings for the collar advisor: check_time"):
        hosted.start({**hosted.settings, "check_time": "09:00"})


# -- the bundle the console offers, in the real runner's process ------------------------------


def test_the_bundle_runs_under_the_light_runner_answers_a_press_and_never_asks_for_an_order() -> (
    None
):
    # The stand-in venue keeps forty days of index candles: too few to call anything a high,
    # so the advisor has no conclusion and says so. The mood index's host is not reachable.
    okx = FakeOkx([])
    tables, said = MemoryWardenTables(), []
    with temporary_directory() as d:
        directory = Path(d)
        warden = SourceWarden(directory, "Collar-001", tables, said)
        every = {"SOURCE_EVERY_SECS": str(TEMPLATE["run"]["every_secs"])}
        process = SourceProcess(
            directory,
            TEMPLATE["files"],
            TEMPLATE["entry"],
            off_its_check_hour(SHIPPED),
            okx,
            env=every,
        )

        def wait(done: Callable[[], bool], secs: float = 90.0) -> None:
            deadline = time.monotonic() + secs
            while time.monotonic() < deadline:
                if done():
                    return
                time.sleep(0.2)
            raise AssertionError(f"timed out; said={said}\n{process.tail(60)}")

        try:
            wait(lambda: tables.report is not None and tables.panel is not None)
            assert tables.panel is not None and tables.report is not None
            assert tables.panel["commands"] == [
                {"command": "offers", "description": "🛡 计算领口方案"}
            ]
            assert tables.report["state"] in ("读取中", "没取到")
            tables.presses.append(Press("press-1", "offers", None))
            wait(lambda: "press-1" in tables.answers)
            assert "已开始计算领口方案" in tables.answers["press-1"]["text"]
            wait(lambda: len(said) == 1)
            assert "⚠️ 领口方案没算出来：行情数据暂时取不到，请稍后再点。" in said[0]
            # Asked again, as a human's 刷新 does: by now its first look has failed.
            tables.asked_at = datetime.now(UTC)
            wait(lambda: tables.report is not None and tables.report["state"] == "没取到")
            assert warden.order_asks == []
        finally:
            process.close()
            warden.close()
    okx.close()
