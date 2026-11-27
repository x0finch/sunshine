from __future__ import annotations

import json
from datetime import date, time
from decimal import Decimal

import httpx
import pytest

from arb.runtime.okx_rest import OkxError, OkxRest
from arb.runtime.poller import VenuePoller

H = 3_600_000
DAY0 = 1_795_651_200_000  # 2026-11-26 00:00 UTC
SECRET = "s3cr3t-value"


def rest_with(handler, demo: bool = True) -> OkxRest:
    rest = OkxRest(demo=demo, check_time_ms=8 * H)
    rest._client = httpx.Client(
        base_url="https://www.okx.com", transport=httpx.MockTransport(handler)
    )
    return rest


def ok(data: list) -> httpx.Response:
    return httpx.Response(200, json={"code": "0", "msg": "", "data": data})


def test_daily_index_takes_the_open_of_the_check_time_candle() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v5/market/history-index-candles"
        if "after" in request.url.params:
            return ok([])
        rows = []
        for day in range(2):
            for hour in (12, 8, 4, 0):
                ts = DAY0 - day * 24 * H + hour * H
                rows.append([str(ts), f"{60000 + hour + day * 100}", "0", "0", "1", "1"])
        return ok(rows)

    prices = rest_with(handler).daily_index_prices("BTC-USD", 30)
    assert [(p.day, p.price) for p in prices] == [
        (date(2026, 11, 25), Decimal("60108")),
        (date(2026, 11, 26), Decimal("60008")),
    ]


def test_chain_merges_tickers_marks_and_bs_delta() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["x-simulated-trading"] == "1"
        path = request.url.path
        if path.endswith("/tickers"):
            return ok(
                [
                    {"instId": "A", "bidPx": "0.01", "askPx": "0.012"},
                    {"instId": "B", "bidPx": "", "askPx": "0.5"},
                ]
            )
        if path.endswith("/mark-price"):
            return ok([{"instId": "A", "markPx": "0.011"}])
        return ok([{"instId": "A", "deltaBS": "-0.25", "delta": "-0.26"}])

    rows = rest_with(handler).chain("BTC-USD").rows
    assert rows["A"].bid == Decimal("0.01") and rows["A"].mark == Decimal("0.011")
    assert rows["A"].delta == Decimal("-0.25")
    assert rows["B"].bid is None and rows["B"].delta is None


def test_account_is_signed_and_parsed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OKX_API_KEY", "key")
    monkeypatch.setenv("OKX_API_SECRET", SECRET)
    monkeypatch.setenv("OKX_API_PASSPHRASE", "phrase")
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.url.path.endswith("/balance"):
            return ok(
                [{"mgnRatio": "", "details": [{"ccy": "BTC", "eq": "1.5", "mgnRatio": "12"}]}]
            )
        return ok(
            [
                {"instId": "BTC-USD-261204-62000-C", "pos": "-100", "upl": "-0.02"},
                {"instId": "BTC-USD-261204-50000-P", "pos": "0"},
            ]
        )

    snapshot = rest_with(handler).account("BTC", "BTC-USD")
    assert snapshot.equity == Decimal("1.5") and snapshot.margin_ratio == Decimal("12")
    assert snapshot.positions == {"BTC-USD-261204-62000-C": Decimal(-100)}
    assert snapshot.unrealized == Decimal("-0.02")
    for request in seen:
        assert request.method == "GET"
        assert request.headers["OK-ACCESS-KEY"] == "key" and request.headers["OK-ACCESS-SIGN"]
        assert SECRET not in json.dumps(dict(request.headers))


def test_public_calls_carry_no_credentials(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OKX_API_KEY", "key")

    def handler(request: httpx.Request) -> httpx.Response:
        assert "OK-ACCESS-KEY" not in request.headers
        assert "x-simulated-trading" not in request.headers
        return ok([])

    rest_with(handler, demo=False).chain("BTC-USD")


def test_venue_error_code_raises() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": "50011", "msg": "rate limit", "data": []})

    with pytest.raises(OkxError):
        rest_with(handler).chain("BTC-USD")


def test_poller_keeps_last_good_data_and_alerts_once() -> None:
    healthy = {"on": True}

    def handler(request: httpx.Request) -> httpx.Response:
        if not healthy["on"]:
            return httpx.Response(503)
        if "candles" in request.url.path:
            return ok([[str(DAY0 + 8 * H), "60000", "0", "0", "1", "1"]])
        return ok([{"instId": "A", "bidPx": "1", "askPx": "2"}])

    alerts: list[str] = []
    poller = VenuePoller(
        rest_with(handler), "BTC", "BTC-USD", "BTC-USD", 30,
        check_time=time(8, 0),
        interval_secs=5, with_account=False, paper_equity=Decimal(1), on_error=alerts.append,
    )  # fmt: skip
    poller.refresh()
    chain = poller.chain()
    assert chain is not None and "A" in chain.rows
    account = poller.account()
    assert account is not None and account.equity == Decimal(1)

    healthy["on"] = False
    for _ in range(8):
        poller.refresh()
    assert poller.chain() is chain and len(alerts) == 1
