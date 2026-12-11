from __future__ import annotations

import json
from datetime import date, time
from decimal import Decimal

import httpx
import pytest

from arb.runtime import okx_rest
from arb.runtime.okx_rest import DeadKey, OkxError, OkxRest, key_config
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

    rest_with(handler, demo=False).daily_index_prices("BTC-USD", 30)


def test_venue_error_code_raises() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": "50011", "msg": "rate limit", "data": []})

    with pytest.raises(OkxError):
        rest_with(handler).daily_index_prices("BTC-USD", 30)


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
    history = poller.history()
    assert history
    account = poller.account()
    assert account is not None and account.equity == Decimal(1)

    healthy["on"] = False
    # Guarantees a request on every poll whatever the time of day.
    poller.set_focus(frozenset({"A"}))
    for _ in range(8):
        poller.refresh()
    assert poller.history() == history and len(alerts) == 1


def test_snapshot_reads_one_contract_and_treats_an_empty_side_as_missing() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["instId"] == "A"
        if request.url.path.endswith("/ticker"):
            return ok([{"instId": "A", "bidPx": "", "askPx": "0.012"}])
        return ok([{"instId": "A", "markPx": "0.011"}])

    snapshot = rest_with(handler).snapshot("A")
    assert snapshot.bid is None and snapshot.ask == Decimal("0.012")
    assert snapshot.mark == Decimal("0.011")


def test_poller_reads_the_book_of_contracts_in_focus_only() -> None:
    asked: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if "candles" in request.url.path:
            return ok([[str(DAY0 + 8 * H), "60000", "0", "0", "1", "1"]])
        asked.append(request.url.params["instId"])
        if request.url.path.endswith("/ticker"):
            return ok([{"instId": "A", "bidPx": "0.01", "askPx": "0.012"}])
        return ok([{"instId": "A", "markPx": "0.011"}])

    poller = VenuePoller(
        rest_with(handler), "BTC", "BTC-USD", "BTC-USD", 30,
        check_time=time(8, 0),
        interval_secs=5, with_account=False, paper_equity=Decimal(1), on_error=lambda _: None,
    )  # fmt: skip
    poller.refresh()
    assert poller.snapshots() == {} and asked == []
    poller.set_focus(frozenset({"A"}))
    poller.refresh()
    assert poller.snapshots()["A"].bid == Decimal("0.01") and asked == ["A", "A"]
    poller.set_focus(frozenset())
    assert poller.snapshots() == {}, "a contract out of focus is forgotten at once"


def test_an_instrument_id_the_venue_does_not_list_is_unknown_not_an_outage() -> None:
    # OKX answers 51001, not an empty list, for an id it does not list (such as one with
    # the framework's venue suffix); any other error still raises.
    def handler(request: httpx.Request) -> httpx.Response:
        code = "51001" if request.url.params["instId"].endswith(".OKX") else "50001"
        return httpx.Response(200, json={"code": code, "msg": "no", "data": []})

    rest = rest_with(handler)
    assert rest.instrument("BTC-USD-261223-90000-P.OKX", "BTC-USD") is None
    with pytest.raises(OkxError):
        rest.instrument("BTC-USD-261223-90000-P", "BTC-USD")


@pytest.mark.parametrize(
    ("status", "body", "answer"),
    [
        (
            200,
            {"code": "0", "msg": "", "data": [{"uid": "448811", "perm": "read_only"}]},
            {"uid": "448811", "perm": "read_only"},
        ),
        (
            401,
            {"code": "50111", "msg": "Invalid OK-ACCESS-KEY", "data": []},
            DeadKey("OKX does not know the key"),
        ),
        (
            401,
            {"code": "50110", "msg": "", "data": []},
            DeadKey("the key's IP whitelist does not admit this machine"),
        ),
        (200, {"code": "50119", "msg": "", "data": []}, DeadKey("OKX says the key does not exist")),
        # Our own clock, a rate limit, a busy venue: no answer about the key.
        (401, {"code": "50102", "msg": "Timestamp request expired", "data": []}, None),
        (429, {"code": "50011", "msg": "Rate limit reached", "data": []}, None),
        (503, {"code": "50001", "msg": "", "data": []}, None),
    ],
)
def test_a_key_check_tells_a_key_okx_refuses_from_no_answer(
    monkeypatch: pytest.MonkeyPatch, status: int, body: dict, answer: object
) -> None:
    def get(url: str, **_: object) -> httpx.Response:
        assert url.endswith("/api/v5/account/config")
        return httpx.Response(status, json=body)

    monkeypatch.setattr(okx_rest.httpx, "get", get)
    assert key_config("k", "s", "p", demo=True) == answer


@pytest.mark.parametrize(
    "body",
    [
        {"code": "0", "msg": ""},
        {"code": "0", "msg": "", "data": []},
        {"code": "0", "msg": "", "data": {"uid": "448811"}},
        {"code": "0", "msg": "", "data": ["448811"]},
        {"code": "0", "msg": "", "data": [["448811"]]},
        {"code": "50111", "msg": "Invalid OK-ACCESS-KEY"},
        ["not", "an", "object"],
    ],
)
def test_a_key_check_with_an_answer_of_another_shape_is_no_answer_unless_the_code_is_dead(
    monkeypatch: pytest.MonkeyPatch, body: object
) -> None:
    def get(url: str, **_: object) -> httpx.Response:
        return httpx.Response(200, json=body)

    monkeypatch.setattr(okx_rest.httpx, "get", get)
    dead = isinstance(body, dict) and body.get("code") == "50111"
    assert key_config("k", "s", "p", demo=True) == (
        DeadKey("OKX does not know the key") if dead else None
    )


def test_a_key_check_without_a_connection_is_no_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    def get(url: str, **_: object) -> httpx.Response:
        raise httpx.ConnectError("down")

    monkeypatch.setattr(okx_rest.httpx, "get", get)
    assert key_config("k", "s", "p", demo=True) is None
