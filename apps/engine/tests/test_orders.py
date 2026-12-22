"""An order from proposal to the venue's last word. The first nine are the protections of the
model checked in TLA+: take one away and money is lost."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import httpx
import pytest

from engine.config import Config
from engine.venue import Venue
from tests.stage import ORIGIN, SIGN, Stage, folder, play


def test_what_the_owner_signed_is_sent_once_and_fills(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert o["shown"]["loss"] == "50"
        assert (await s.sign(o))["ok"]
        o = await s.order("filled")
        assert len(s.okx.sent) == 1
        assert s.okx.sent[0]["body"] == o["shown"]["request"]["body"]
        assert s.front.record("engine", "")["held"] == "50"
        await s.until(lambda: s.front.record("strategy", "trader")["own"] == "holding")
        await s.until(lambda: any("已成交" in t for t in s.okx.telegram))

    play(tmp_path, scene)


def test_a_signature_is_used_once(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        r, a, sealed = s.signature(o)
        assert (await s.send(r, a, sealed))["ok"]
        await s.order("filled")
        # The same request again, and a second signature on the same order.
        s.front.uploads = {k: u for k, u in s.front.uploads.items() if u["kind"] != "answer"}
        assert (await s.answer(r["id"]))["ok"]
        assert not (await s.sign(o))["ok"]
        assert len(s.okx.sent) == 1

    play(tmp_path, scene)


@pytest.mark.parametrize("mode, end", [("lost_filled", "filled"), ("lost_absent", "resign")])
def test_no_answer_is_looked_up_and_never_sent_again(tmp_path: Path, mode: str, end: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        s.okx.mode = mode
        assert (await s.sign(o))["ok"]
        if end == "resign":
            await s.order("checking")
            await asyncio.sleep(3)
            # Not there, but the signed request could still arrive: no new signature yet.
            assert (await s.order("checking"))["state"] == "checking"
            assert s.front.record("engine", "")["held"] == "50"
            s.shift += timedelta(seconds=36)
        await s.order(end)
        assert len(s.okx.sent) == 1
        assert s.front.record("engine", "")["held"] == ("50" if end == "filled" else "0")
        if end == "resign":
            s.okx.mode = "fill"
            assert (await s.sign(o))["ok"]
            await s.order("filled")
            assert len(s.okx.sent) == 2

    play(tmp_path, scene)


@pytest.mark.parametrize("arrived", [True, False])
def test_a_crash_after_recording_looks_up_and_never_sends_again(
    tmp_path: Path, arrived: bool
) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert s.engine is not None
        reached = asyncio.Event()

        async def power_cut(*args: Any) -> None:
            if arrived:
                await real(*args)
            reached.set()
            await asyncio.sleep(60)

        venue = await s.engine.venue("okx")
        real = venue.send
        venue.send = power_cut  # type: ignore[method-assign]
        s.front.requests.append(
            dict(zip(("request", "assertion", "sealed"), s.signature(o), strict=True))
        )
        await reached.wait()
        await s.crash()
        await s.up()
        if not arrived:
            await s.order("checking")
            s.shift += timedelta(seconds=36)
        await s.order("filled" if arrived else "resign")
        assert len(s.okx.sent) == (1 if arrived else 0)

    play(tmp_path, scene)


def test_a_signature_on_something_else_is_not_sent(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()

        def larger(shown: dict[str, Any]) -> None:
            shown["request"]["body"] = shown["request"]["body"].replace('"sz":"1"', '"sz":"9"')

        assert "不一样" in (await s.send(*s.signature(o, larger)))["text"]
        # The envelope says the right order but the seal belongs to another content.
        r, a, _ = s.signature(o)
        _, _, other = s.signature(o, larger)
        assert "打不开" in (await s.send(r, a, other))["text"]
        assert s.okx.sent == []
        assert (await s.order("waiting"))["state"] == "waiting"

    play(tmp_path, scene)


def test_two_orders_signed_at_once_cannot_exceed_the_limit(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        # 50 is held; of two more orders of 50, the limit of 120 takes one.
        await s.sign(await s.buy())
        await s.order("filled")
        first = await s.buy()
        assert (await s.sign(first))["ok"]
        await s.order("filled")
        text = (await s.sign(await s.buy()))["text"]
        assert "超过总限额" in text
        assert len(s.okx.sent) == 2
        assert Decimal(s.front.record("engine", "")["held"]) == 100
        assert "超过总限额" in (await s.order("waiting"))["note"]

    play(tmp_path, scene)


def test_the_limit_comes_back_when_the_venue_holds_nothing_more(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.sign(await s.buy())
        await s.order("filled")
        assert s.engine is not None
        s.shift += timedelta(seconds=31)
        await s.engine.orders.settle()
        assert s.engine.orders.held() == 50
        s.okx.positions.clear()
        await s.engine.orders.settle()
        assert s.engine.orders.held() == 0

    play(tmp_path, scene)


def test_only_the_owners_passkey_from_the_signing_page_counts(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        stranger = Stage(tmp_path / "other")
        forged = (
            lambda r: None,
            lambda r: s.passkey(r, ORIGIN),
            lambda r: stranger.passkey(r, SIGN),
            lambda r: s.passkey(r | {"target": "9"}, SIGN),
        )
        for forge in forged:
            r, _, sealed = s.signature(o)
            assert "通行密钥" in (await s.send(r, forge(r), sealed))["text"]
        assert s.okx.sent == []
        await stranger.close()

    play(tmp_path, scene)


def test_an_old_signature_an_expiring_order_and_a_stopped_engine_send_nothing(
    tmp_path: Path,
) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        signed = s.signature(o)
        s.shift += timedelta(seconds=27)
        assert "太旧" in (await s.send(*signed))["text"]
        assert (await s.ask("stop", "engine"))["ok"]
        assert "紧急停止" in (await s.sign(o))["text"]
        assert (await s.ask("lift", "engine"))["ok"]
        s.shift += timedelta(minutes=9, seconds=10)
        assert "剩余时间不够" in (await s.sign(o))["text"]
        s.shift += timedelta(seconds=30)
        await s.order("void")
        assert s.okx.sent == []

    play(tmp_path, scene)


def test_a_close_never_exceeds_the_position_at_the_venue(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        instrument = json.loads((await s.buy())["shown"]["request"]["body"])["instId"]
        await s.ask("reject_order", "1001")
        await s.ask("command", "trader", name="sell", value="1")
        await s.until(lambda: any("超过了现在的持仓" in x["text"] for x in s.front.of("log")))
        s.okx.positions[instrument] = Decimal(2)
        await s.ask("command", "trader", name="sell", value="2")
        o = await s.order("waiting")
        assert o["shown"]["position"] == "2 → 0"
        assert o["shown"]["loss"] == "0"
        # Part of it was closed elsewhere between the proposal and the signature.
        s.okx.positions[instrument] = Decimal(1)
        assert "对不上" in (await s.sign(o))["text"]
        s.okx.positions[instrument] = Decimal(2)
        assert (await s.sign(o))["ok"]
        await s.order("filled")
        assert s.okx.positions[instrument] == 0

    play(tmp_path, scene)


@pytest.mark.parametrize(
    "mode, end, note",
    [
        ("refuse", "unfilled", "余额不足"),
        ("no_fill", "unfilled", "没有人成交"),
        ("expired", "resign", "50102"),
    ],
)
def test_the_venue_says_no(tmp_path: Path, mode: str, end: str, note: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        s.okx.mode = mode
        assert (await s.sign(await s.buy()))["ok"]
        assert note in (await s.order(end))["note"]
        assert s.front.record("engine", "")["held"] == "0"
        assert len(s.okx.sent) == 1

    play(tmp_path, scene)


def test_a_proposal_goes_when_its_ground_does(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert (await s.ask("command", "trader", name="size", value=2))["ok"]
        assert (await s.order("void"))["note"] == "你改了参数“大小”"
        assert not (await s.sign(o))["ok"]
        await s.buy()
        assert (await s.ask("command", "trader", name="pause_open", value=None))["ok"]
        assert (await s.order("void"))["note"] == "你暂停了开仓"
        await s.ask("command", "trader", name="buy", value=None)
        await s.until(lambda: any("已暂停开仓" in x["text"] for x in s.front.of("log")))
        assert s.okx.sent == []

    play(tmp_path, scene)


def test_one_order_may_not_lose_more_than_its_limit(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.ask("command", "trader", name="buy", value="3")
        await s.until(lambda: any("超过了单笔上限" in x["text"] for x in s.front.of("log")))

    play(tmp_path, scene)


def test_with_trading_off_nothing_is_sent(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert "TRADING_ENABLED" in (await s.sign(await s.buy()))["text"]
        assert s.okx.sent == []

    play(tmp_path, scene, trading=False)


def test_an_order_is_written_for_the_accounts_mode(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        s.okx.account["acctLv"] = "1"
        await s.trading()
        o = await s.buy()
        assert json.loads(o["shown"]["request"]["body"])["tdMode"] == "cash"
        assert (await s.sign(o))["ok"]
        await s.order("filled")

    play(tmp_path, scene)


def test_an_account_that_may_not_trade_options_proposes_nothing(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        s.okx.account["opAuth"] = "0"
        await s.trading()
        await s.ask("command", "trader", name="buy", value=None)
        await s.until(lambda: any("还没有开通期权" in x["text"] for x in s.front.of("log")))
        assert not [k for k in s.front.records if k[0] == "order"]

    play(tmp_path, scene)


def test_live_an_order_goes_to_the_real_exchange_and_not_to_demo_trading(tmp_path: Path) -> None:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"code": "0", "data": []})

    given = {"data": tmp_path, "url": "", "token": "", "owner": (), "rp_id": "", "origin": ""}
    limits: dict[str, Any] = {"total_limit": Decimal(10), "order_limit": Decimal(5)}
    config = Config(**given, **limits, sign_origin="", demo=False)
    manifest = json.loads(folder("okx")["manifest.json"])
    at = datetime.now(UTC)

    async def send() -> None:
        async with httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http:
            venue = Venue(config, http, "okx@1", manifest, None, lambda: at)  # type: ignore[arg-type]
            await venue.send(
                {"method": "POST", "path": "/api/v5/trade/order", "body": "{}"}, {}, at
            )

    asyncio.run(send())
    assert str(seen[0].url) == "https://www.okx.com/api/v5/trade/order"
    assert "x-simulated-trading" not in seen[0].headers
    assert int(seen[0].headers["exptime"]) == int(at.timestamp() * 1000) + 30_000


def test_closing_a_part_gives_its_part_of_the_limit_back(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        for _ in range(2):
            await s.sign(await s.buy())
            await s.order("filled")
        assert s.engine is not None and s.engine.orders.held() == 100
        assert "超过总限额" in (await s.sign(await s.buy()))["text"]
        await s.ask("reject_order", (await s.order("waiting"))["id"])
        assert (await s.ask("command", "trader", name="sell", value="1"))["ok"]
        await s.sign(await s.order("waiting"))
        await s.order("filled")
        s.shift += timedelta(seconds=31)
        await s.engine.orders.settle()
        # One of the two is still there, so the half of it stays taken.
        assert s.engine.orders.held() == 50
        await s.engine.orders.settle()
        assert s.engine.orders.held() == 50
        assert (await s.sign(await s.buy()))["ok"]

    play(tmp_path, scene)
