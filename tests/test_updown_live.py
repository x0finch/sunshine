from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest

from arb.control.paper import PaperControl, StatusBoard
from arb.core.tape import PriceTape
from arb.core.updown import ReferenceParams, UpDownParams, probability_from, strike_from
from arb.obs import zh
from arb.runtime.chainlink_feed import (
    ChainlinkFeed,
    Credentials,
    Refused,
    auth,
    authed,
    parse,
    subscription,
)

PARAMS = UpDownParams(300, 60, 0.08, 0.05, 0.15, 0.85, 5, 235, 120)
REF = ReferenceParams(lag_secs=3, min_coverage=0.8, max_age_secs=4)
START = 3000


def tape(prices: dict[int, float]) -> PriceTape:
    result = PriceTape()
    for second, price in prices.items():
        result.add(second * 1000, price)
    return result


def flat(first: int, last: int, price: float = 100.0) -> dict[int, float]:
    # A small zig-zag keeps the volatility above zero.
    return {t: price + (0.5 if t % 2 else -0.5) for t in range(first, last + 1)}


def test_strike_is_the_average_ending_at_the_lag() -> None:
    prices = {t: float(t) for t in range(START - 100, START + 1)}
    # Samples START-62 .. START-3.
    assert strike_from(tape(prices), START, PARAMS, REF) == pytest.approx(START - 32.5)


def test_strike_needs_enough_samples() -> None:
    prices = {t: 100.0 for t in range(START - 62, START - 2) if t % 3 == 0}
    assert strike_from(tape(prices), START, PARAMS, REF) is None


def test_probability_follows_the_distance_to_the_strike() -> None:
    now = START + 100
    above = probability_from(tape(flat(START - 200, now, 150.0)), 100.0, START, now, PARAMS, REF)
    below = probability_from(tape(flat(START - 200, now, 50.0)), 100.0, START, now, PARAMS, REF)
    at = probability_from(tape(flat(START - 200, now, 100.0)), 100.0, START, now, PARAMS, REF)
    assert above is not None and below is not None and at is not None
    assert above > 0.9 and below < 0.1
    assert at == pytest.approx(0.5, abs=0.2)


def test_stale_or_thin_reference_gives_no_probability() -> None:
    now = START + 100
    assert probability_from(PriceTape(), 100.0, START, now, PARAMS, REF) is None
    stale = tape(flat(START - 200, now - 10))
    assert probability_from(stale, 100.0, START, now, PARAMS, REF) is None
    thin = tape({t: p for t, p in flat(START - 200, now).items() if t % 4 == 0 or t == now})
    assert probability_from(thin, 100.0, START, now, PARAMS, REF) is None


def test_the_closing_average_locks_the_result_in() -> None:
    # Ten seconds before the shifted end, fifty seconds of the average are known and high.
    last = START - 3 + 290
    prices = flat(START - 200, last, 110.0)
    # A late drop to the strike cannot pull the average down.
    prices[last] = 100.0
    probability = probability_from(tape(prices), 105.0, START, last + 1, PARAMS, REF)
    assert probability is not None and probability > 0.99


def test_missing_seconds_inside_the_average_are_filled() -> None:
    last = START - 3 + 290
    full = flat(START - 200, last, 110.0)
    holed = {t: p for t, p in full.items() if t not in (last - 7, last - 20)}
    a = probability_from(tape(full), 109.9, START, last + 1, PARAMS, REF)
    b = probability_from(tape(holed), 109.9, START, last + 1, PARAMS, REF)
    assert a is not None and b is not None and a == pytest.approx(b, abs=0.05)


def test_after_the_shifted_end_there_is_nothing_to_say() -> None:
    last = START + 299
    assert probability_from(tape(flat(START - 200, last)), 100.0, START, last, PARAMS, REF) is None


def test_subscription_names_the_pair_and_pins_the_provider() -> None:
    sub = json.loads(subscription("btc/usd", "chainlink"))["subscriptions"][0]
    assert sub == {
        "channel": "price.crypto",
        "filter": {"symbol": "btcusd", "provider": "chainlink"},
    }


def test_the_chainlink_key_rides_on_the_auth_frame_only_when_there_is_one() -> None:
    plain = Credentials("k", "s", "p", None)
    assert json.loads(auth(plain)) == {
        "op": "auth",
        "rid": "auth",
        "auth": {"apiKey": "k", "secret": "s", "passphrase": "p"},
    }
    keyed = Credentials("k", "s", "p", "user")
    assert json.loads(auth(keyed))["chainlink_api_key"] == "user"


def test_credentials_need_all_three_parts(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("POLYBOLT_API_KEY", "POLYBOLT_API_SECRET", "CHAINLINK_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("POLYBOLT_API_KEY", "k")
    monkeypatch.setenv("POLYBOLT_API_PASSPHRASE", "p")
    assert Credentials.from_env() is None
    monkeypatch.setenv("POLYBOLT_API_SECRET", "s")
    assert Credentials.from_env() == Credentials("k", "s", "p", None)


def test_the_feed_leaves_chainlink_only_when_the_server_demands_its_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asked: list[str] = []
    feed = ChainlinkFeed(
        PriceTape(keep_secs=60), "btc/usd", credentials=Credentials("k", "s", "p", None)
    )

    def stream() -> None:
        asked.append(feed._provider)
        if len(asked) == 1:
            raise Refused("chainlink_key_required")
        feed._stop.set()

    monkeypatch.setattr(feed, "_stream", stream)
    monkeypatch.setattr("arb.runtime.chainlink_feed.RECONNECT_SECS", 0.0)
    feed._run()
    assert asked == ["chainlink", "pyth"]


def frame(payload: dict[str, object]) -> str:
    return json.dumps({"v": 1, "channel": "price.crypto", "seq": 1, "ts": 1, "payload": payload})


def test_parse_reads_updates_and_snapshots() -> None:
    update = frame(
        {"symbol": "btcusd", "timestamp": 1795851908000, "value": 59708.45, "source": "chainlink"}
    )
    assert parse(update, "btc/usd") == [(1795851908000, 59708.45)]
    snapshot = frame(
        {
            "symbol": "btcusd",
            "data": [{"timestamp": 1000, "value": 1.5}, {"timestamp": 2000, "value": 2.5}],
        }
    )
    assert parse(snapshot, "btc/usd") == [(1000, 1.5), (2000, 2.5)]
    assert parse(frame({"symbol": "btcusd", "data": []}), "btc/usd") == []
    # As served on 2026-12-01: a snapshot carries no symbol.
    assert parse(frame({"data": [{"timestamp": 1000, "value": 1.5}]}), "btc/usd") == [(1000, 1.5)]


def test_parse_ignores_everything_else() -> None:
    assert parse("", "btc/usd") == []
    assert parse("not json", "btc/usd") == []
    assert parse("[1, 2]", "btc/usd") == []
    assert parse(json.dumps({"op": "subscribed", "channel": "price.crypto"}), "btc/usd") == []
    assert parse(frame({"symbol": "ethusd", "value": 1, "timestamp": 1}), "btc/usd") == []
    assert parse(frame({"symbol": "btcusd", "data": [{"value": "x"}]}), "btc/usd") == []


def test_an_error_frame_is_a_refusal_with_the_servers_code() -> None:
    with pytest.raises(Refused, match="auth_required"):
        parse(json.dumps({"op": "error", "code": "auth_required"}), "btc/usd")
    with pytest.raises(Refused, match="chainlink_key_required"):
        authed(json.dumps({"op": "error", "code": "chainlink_key_required"}))
    assert authed(json.dumps({"op": "authed", "rid": "auth"}))
    assert not authed(json.dumps({"op": "pong"}))


def test_a_feed_without_credentials_reports_once_and_stays_off(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("POLYBOLT_API_KEY", raising=False)
    problems: list[str] = []
    feed = ChainlinkFeed(PriceTape(keep_secs=60), "btc/usd", problems.append)
    feed.start()
    feed.close()
    assert len(problems) == 1 and "POLYBOLT_API_KEY" in problems[0]


WINDOW = (datetime(2026, 12, 1, 23, 45, tzinfo=UTC), datetime(2026, 12, 1, 23, 50, tzinfo=UTC))


def test_paper_status_says_what_a_viewer_needs() -> None:
    quiet = zh.paper_status(
        "X", (59497.76, 2.0, "chainlink"), 4, WINDOW, None, [], 1000.0, 0.1, (0, 0, 0.0, 0.0),
        [], "", True,
    )  # fmt: skip
    assert "运行中" in quiet and "59,497.76" in quiet and "chainlink" in quiet
    assert "价格还没攒够" in quiet and "持仓：无" in quiet and "还没有结算" in quiet
    local = WINDOW[0].astimezone(zh.DISPLAY_TZ)
    assert f"{local:%H:%M}–" in quiet and "已过期" not in quiet

    busy = zh.paper_status(
        "X", (59497.76, 30.0, "pyth"), 4, WINDOW, 59500.0, [("UP", 20.0, 9.8)], 1004.5, 3.0,
        (10, 6, 4.5, 50.0), [(WINDOW[0], "DOWN", -5.0), (WINDOW[0], "UP", 4.2)], "daily loss",
        False,
    )  # fmt: skip
    assert "已关闭下单" in busy and "已过期" in busy and "基准价：<code>59,500.00" in busy
    assert "买涨 20 份" in busy and "风控拒绝：daily loss" in busy
    assert "已结算 10 笔，胜 6 笔（60%）" in busy and "+4.50" in busy
    stamp = f"{WINDOW[0].astimezone(zh.DISPLAY_TZ):%m-%d %H:%M}"
    assert f"❌ {stamp} 买跌 -5.00" in busy and f"✅ {stamp} 买涨 +4.20" in busy

    blind = zh.paper_status(
        "X", None, 4, WINDOW, None, [], 1000.0, 0.1, (0, 0, 0.0, 0.0), [], "", True
    )
    assert "没有数据，不会下单" in blind


def test_the_paper_bot_shows_the_board_to_its_chat_and_nothing_to_strangers() -> None:
    board = StatusBoard()
    bot = PaperControl(board, frozenset({-100}))
    assert bot.handle_command(1, "u", "/status", 999) is None
    assert bot.handle_button(1, "u", "paper|refresh", 999).text == ""

    empty = bot.handle_command(1, "u", "/status", -100)
    assert empty is not None and "还没有数据" in empty.text
    board.publish("a", "page a")
    board.publish("b", "page b")
    board.publish("a", "page a2")
    page = bot.handle_command(1, "u", "/status@some_bot", -100)
    assert page is not None and "模拟盘" in page.text
    assert "page a2" in page.text and "page b" in page.text and "page a\n" not in page.text
    assert page.buttons[0][0].data == "paper|refresh"

    refreshed = bot.handle_button(1, "u", "paper|refresh", -100)
    assert refreshed.edit and refreshed.text == page.text
    # A button left over from the earlier bot, or the one under a notice, opens the page.
    assert not bot.handle_button(1, "u", "ab12|open", -100).edit
    assert bot.keyboard()[0][0].data == "paper|open"
    denied = bot.handle_command(1, "u", "/halt", -100)
    assert denied is not None and "只能查看" in denied.text


def test_paper_summary_wording() -> None:
    assert "没有成交" in zh.paper_summary("X", 1, 0, 0, 0.0, 0.0, 1000.0)
    text = zh.paper_summary("X", 2, 10, 6, 4.5, 50.0, 1004.5)
    assert "10 笔" in text and "60%" in text and "+9.0%" in text and "1,004.50" in text


def test_shipped_configs_load() -> None:
    # Importing the strategy pulls in the framework; the loaders themselves are plain.
    from arb.strategies.pm_updown import load_limits, load_settings, taker_fee_rate, window_slug

    settings = load_settings(Path("config/strategy.pm_updown.yaml"))
    limits = load_limits(Path("config/risk.pm_updown.yaml"))
    assert settings.params.window_secs == 300 and settings.params.average_secs == 60
    assert settings.stake <= limits.max_stake
    assert window_slug("btc", 300, 1795853400) == "btc-updown-5m-1795853400"
    assert taker_fee_rate({"fee_schedule": {"exponent": "1", "rate": "0.05"}}) == 0.05
    assert taker_fee_rate({}) == 0.0
    assert taker_fee_rate({"fee_schedule": {"exponent": "2", "rate": "0.05"}}) is None
