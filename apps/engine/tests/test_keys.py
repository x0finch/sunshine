"""The key library: what may enter it, who may use it, and that the trade key is never here."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from tests.fake_okx import READ, TRADE
from tests.stage import Stage, folder, play, trader


@pytest.mark.parametrize(
    "role, okx, why",
    [
        ("trade", {"perm": "read_only,trade,withdraw"}, "可以提币"),
        ("trade", {"perm": "read_only"}, "不能交易"),
        ("trade", {"ip": ""}, "没有绑定 IP"),
        ("read", {"perm": "read_only,trade"}, "不只能读"),
        ("read", {"perm": "read_only,something_new"}, "不只能读"),
    ],
)
def test_a_key_that_may_do_too_much_or_too_little_stays_out(
    tmp_path: Path, role: str, okx: dict[str, str], why: str
) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        s.okx.keys[(TRADE if role == "trade" else READ)[0]] |= okx
        id, answer = await s.add_key(role)
        assert why in answer["text"]
        assert s.front.record("key", id)["state"] == "refused"

    play(tmp_path, scene)


def test_a_key_the_venue_does_not_know_or_already_here_stays_out(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        wrong = (READ[0], "another-secret", READ[2])
        assert "Secret" in (await s.add_key("read", wrong))[1]["text"]
        assert (await s.add_key("read", as_="第一把"))[1]["ok"]
        assert "里已经有这把了，叫“第一把”" in (await s.add_key("read"))[1]["text"]

    play(tmp_path, scene)


def test_the_engine_never_holds_the_trade_key_nor_the_read_key_in_the_open(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert (await s.sign(await s.buy()))["ok"]
        await s.order("filled")
        stored = b"".join(f.read_bytes() for f in s.config.data.rglob("*") if f.is_file())
        assert b"trader" in stored
        for secret in (*TRADE[1:], *READ[1:]):
            assert secret.encode() not in stored
            assert secret not in repr(s.front.uploads)

    play(tmp_path, scene)


def test_a_strategy_that_trades_needs_both_keys_of_one_account(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        version = s.submit(trader())
        assert "交易密钥" in (await s.approve(version))["text"]
        s.keys["trade"], _ = await s.add_key("trade")
        assert "只读密钥" in (await s.approve(version))["text"]
        s.okx.keys[READ[0]]["uid"] = "200"
        s.keys["read"], _ = await s.add_key("read")
        assert "同一个账户" in (await s.approve(version))["text"]
        # Neither role stands in for the other.
        s.keys["read"] = s.keys["trade"]
        assert "不能用" in (await s.approve(version))["text"]

    play(tmp_path, scene)


def test_an_order_is_signed_with_the_strategys_own_key_and_no_other(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert o["shown"]["key"] == s.keys["trade"]
        signed = s.signature(o, typed=READ)
        assert "不是这个策略的交易密钥" in (await s.send(*signed))["text"]
        assert s.okx.sent == []
        assert (await s.sign(o))["ok"]

    play(tmp_path, scene)


def test_a_key_in_use_stays_and_one_that_is_not_goes_for_good(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        trade, read = s.keys["trade"], s.keys["read"]
        assert trade and read
        assert "试单" in (await s.ask("remove_key", read))["text"]
        assert (await s.ask("rename", read, name="日常查询"))["ok"]
        assert s.front.record("key", read)["name"] == "日常查询"
        assert "已经有一把" in (await s.ask("rename", read, name="trade"))["text"]
        assert "已经有一把" in (await s.add_key("read", as_="trade"))[1]["text"]
        assert (await s.ask("rename", "account:okx:100", name="主账户"))["ok"]
        assert {s.front.record("key", k)["account_name"] for k in (trade, read)} == {"主账户"}
        s.okx.mode, s.okx.lookups_fail = "lost_filled", True
        await s.sign(await s.buy())
        await s.order("checking")
        await s.ask("command", "trader", name="take_off", value=None)
        await s.until(lambda: s.front.record("strategy", "trader")["state"] == "off")
        # What became of the order is still asked with it.
        assert "等它们结束" in (await s.ask("remove_key", read))["text"]
        s.okx.lookups_fail = False
        await s.order("filled")
        assert (await s.ask("remove_key", read))["ok"]
        assert s.front.record("key", read)["state"] == "removed"
        started = await s.ask("command", "trader", name="start", value=None)
        assert not started["ok"], "it would run on a key that is gone"

    play(tmp_path, scene)


def test_a_key_without_a_name_gets_the_venues_or_a_number(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        first, _ = await s.add_key("read", as_="")
        assert s.front.record("key", first)["name"] == "engine"
        for n, label in enumerate(("engine", "", ""), 1):
            typed = (f"read-{n}", f"secret-{n}", f"pass-{n}")
            s.okx.add(typed, {**s.okx.keys[READ[0]], "label": label})
            id, answer = await s.add_key("read", typed, as_="")
            assert answer["ok"], answer
            assert s.front.record("key", id)["name"] == f"只读 {n}"

    play(tmp_path, scene)


def test_an_account_goes_with_all_its_keys_or_with_none(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        trade, read = s.keys["trade"], s.keys["read"]
        assert trade and read
        state = lambda: {s.front.record("key", k)["state"] for k in (trade, read)}  # noqa: E731
        assert "试单" in (await s.ask("remove_key", "account:okx:100"))["text"]
        assert state() == {"usable"}
        await s.ask("command", "trader", name="take_off", value=None)
        await s.until(lambda: s.front.record("strategy", "trader")["state"] == "off")
        assert (await s.ask("remove_key", "account:okx:100"))["ok"]
        assert state() == {"removed"}
        assert "没有这一项" in (await s.ask("remove_key", "account:okx:100"))["text"]

    play(tmp_path, scene)


def test_a_key_deleted_at_the_venue_is_seen_said_and_replaced(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        old = s.keys["read"]
        assert old and s.engine is not None
        s.okx.gone.append(READ[0])
        await s.engine.keys.recheck()
        await s.until(lambda: s.front.record("key", old)["state"] == "dead")
        await s.until(lambda: any("失效了" in t and "试单 要换一把" in t for t in s.okx.telegram))
        assert "只读密钥不能用" in s.front.record("strategy", "trader")["trouble"]
        await s.ask("command", "trader", name="buy", value=None)
        await s.until(lambda: any("密钥不能用了" in x["text"] for x in s.front.of("log")))
        # A new key of the same account takes its place, and the strategy goes on.
        s.okx.add(("read-2", "secret-2", "pass-2"), s.okx.keys[READ[0]])
        new, answer = await s.add_key("read", ("read-2", "secret-2", "pass-2"))
        assert answer["ok"], answer
        keys: dict[str, Any] = {"trade": s.keys["trade"], "read": new}
        assert (await s.ask("set_keys", "trader", keys=keys))["ok"]
        assert (await s.ask("remove_key", old))["ok"]
        assert (await s.sign(await s.buy()))["ok"]

    play(tmp_path, scene)


def test_a_key_typed_on_another_site_is_refused(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        r = s.request(
            "add_key", "k", name="x", role="read", venue="okx", signed_at="2026-01-01T00:00:00.000Z"
        )
        sealed = s.seal(dict(zip(("key", "secret", "passphrase"), READ, strict=True)), b"")
        # A site under the same domain, for which the owner's passkey would answer too.
        elsewhere = s.passkey(r, "https://other.sunshine.test")
        assert "通行密钥" in (await s.send(r, elsewhere, sealed))["text"]
        assert not s.engine.store.all("exchange_key")  # type: ignore[union-attr]

    play(tmp_path, scene)


@pytest.mark.parametrize("code", ["50001", "50011", "50102"])
def test_a_venue_that_is_busy_says_nothing_of_a_key(tmp_path: Path, code: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        read = s.keys["read"]
        assert read and s.engine is not None
        s.okx.account_code = code
        await s.engine.keys.recheck()
        assert s.engine.keys.read_key(read) is not None
        s.okx.add(("read-2", "secret-2", "pass-2"), s.okx.keys[READ[0]])
        typed = ("read-2", "secret-2", "pass-2")
        assert "没有回应" in (await s.add_key("read", typed, as_="新的"))[1]["text"]
        s.okx.account_code = "0"
        assert (await s.sign(await s.buy()))["ok"]
        await s.order("filled")

    play(tmp_path, scene)
