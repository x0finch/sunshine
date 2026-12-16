from __future__ import annotations

import json
from decimal import Decimal

import httpx
import pytest

from arb import okx_rest
from arb.okx_rest import DeadKey, OkxError, OkxRest, key_config

SECRET = "s3cr3t-value"


def rest_with(handler, demo: bool = True) -> OkxRest:
    rest = OkxRest(demo=demo)
    rest._client = httpx.Client(
        base_url="https://www.okx.com", transport=httpx.MockTransport(handler)
    )
    return rest


def ok(data: list) -> httpx.Response:
    return httpx.Response(200, json={"code": "0", "msg": "", "data": data})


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

    snapshot = rest_with(handler).account("BTC")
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
        return ok([{"idxPx": "100000"}])

    rest_with(handler, demo=False).index_price("BTC-USD")


def test_venue_error_code_raises() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"code": "50011", "msg": "rate limit", "data": []})

    with pytest.raises(OkxError):
        rest_with(handler).index_price("BTC-USD")


def test_snapshot_reads_one_contract_and_treats_an_empty_side_as_missing() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["instId"] == "BTC-USD-SWAP"
        if request.url.path.endswith("/ticker"):
            return ok([{"instId": "BTC-USD-SWAP", "bidPx": "", "askPx": "0.012"}])
        return ok([{"instId": "BTC-USD-SWAP", "markPx": "0.011"}])

    snapshot = rest_with(handler).snapshot("BTC-USD-SWAP")
    assert snapshot.bid is None and snapshot.ask == Decimal("0.012")
    assert snapshot.mark == Decimal("0.011")


def test_an_instrument_id_the_venue_does_not_list_is_unknown_not_an_outage() -> None:
    # OKX answers 51001, not an empty list, for an id it does not list (such as one with
    # the framework's venue suffix); any other error still raises.
    def handler(request: httpx.Request) -> httpx.Response:
        code = "51001" if request.url.params["instId"].endswith(".OKX") else "50001"
        return httpx.Response(200, json={"code": code, "msg": "no", "data": []})

    rest = rest_with(handler)
    assert rest.instrument("BTC-USD-261223-90000-P.OKX") is None
    with pytest.raises(OkxError):
        rest.instrument("BTC-USD-261223-90000-P")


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


@pytest.mark.parametrize(
    ("symbol", "asked"),
    [
        ("ETH-USDT", {"instType": "SPOT", "instId": "ETH-USDT"}),
        ("ETH-USDT-SWAP", {"instType": "SWAP", "instId": "ETH-USDT-SWAP"}),
        ("BTC-USD-261225", {"instType": "FUTURES", "instId": "BTC-USD-261225"}),
        (
            "BTC-USD-261225-90000-P",
            {"instType": "OPTION", "instFamily": "BTC-USD", "instId": "BTC-USD-261225-90000-P"},
        ),
    ],
)
def test_an_instrument_of_any_type_is_asked_for_as_the_venue_wants_it(
    symbol: str, asked: dict[str, str]
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert dict(request.url.params) == asked
        return ok([{"instId": symbol, "tickSz": "0.1", "state": "live"}])

    found = rest_with(handler).instrument(symbol)
    assert found is not None
    assert (found.instrument_id, found.price_tick) == (symbol, Decimal("0.1"))


def test_a_spot_pair_has_a_book_and_no_mark() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/ticker"), "the venue marks no spot pair"
        return ok([{"instId": "ETH-USDT", "bidPx": "3000", "askPx": "3001"}])

    snapshot = rest_with(handler).snapshot("ETH-USDT")
    assert (snapshot.bid, snapshot.ask, snapshot.mark) == (Decimal(3000), Decimal(3001), None)


def test_the_account_holds_positions_of_every_type_signed_by_their_side(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OKX_API_KEY", "key")
    monkeypatch.setenv("OKX_API_SECRET", SECRET)
    monkeypatch.setenv("OKX_API_PASSPHRASE", "phrase")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/balance"):
            assert request.url.params["ccy"] == "USDT"
            return ok([{"details": [{"ccy": "USDT", "eq": "2500"}]}])
        assert dict(request.url.params) == {}, "no instrument type narrows the positions"
        return ok(
            [
                {"instId": "ETH-USDT-SWAP", "pos": "3", "posSide": "net", "avgPx": "3000"},
                {"instId": "BTC-USDT-SWAP", "pos": "2", "posSide": "short", "avgPx": "90000"},
                {"instId": "BTC-USD-261204-62000-C", "pos": "-1", "posSide": "net"},
            ]
        )

    snapshot = rest_with(handler).account("USDT")
    assert snapshot.equity == Decimal(2500)
    assert snapshot.positions == {
        "ETH-USDT-SWAP": Decimal(3),
        "BTC-USDT-SWAP": Decimal(-2),
        "BTC-USD-261204-62000-C": Decimal(-1),
    }
    assert snapshot.avg_prices["BTC-USDT-SWAP"] == Decimal(90000)
