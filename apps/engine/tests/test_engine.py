"""Strategies, versions, the link and what a restart recovers."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest

from engine.config import Config, from_env
from tests.fake_okx import expiries
from tests.stage import Stage, folder, play, trader


def strategy(s: Stage) -> dict[str, Any]:
    return s.front.record("strategy", "trader")


async def said(s: Stage, code: str) -> str:
    """What this expression gives inside the strategy's process."""
    before = len(s.front.of("log"))
    await s.ask("command", "trader", name="try", value=code)
    return str((await s.until(lambda: s.front.of("log")[before:]))[0]["text"])


def test_package_code_reaches_nothing_but_its_own(tmp_path: Path) -> None:
    if os.getuid() != 0:
        # Never skipped: run again by itself as root, which confining takes.
        name = "tests/test_engine.py::test_package_code_reaches_nothing_but_its_own"
        again = [
            "sudo",
            "-n",
            "-E",
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-n0",
            "-p",
            "no:cacheprovider",
        ]
        subprocess.run([*again, name], check=True)
        return

    async def scene(s: Stage) -> None:
        await s.trading()
        assert "unreachable" in await said(
            s,
            "__import__('socket').create_connection("
            f"('127.0.0.1', {s.front.server.server_port}), 2)",
        )
        assert "No such file" in await said(s, f"open({str(s.config.data / 'engine.db')!r})")
        assert "No module named 'engine'" in await said(s, "__import__('engine')")
        assert "Read-only" in await said(s, "open('/sandbox/strategy.py', 'w')")
        assert "engine-token" not in await said(s, "dict(__import__('os').environ)")
        others = await said(s, "[p for p in __import__('os').listdir('/proc') if p.isdigit()]")
        assert len(json.loads(others.replace("'", '"'))) == 1
        assert await said(s, "__import__('os').getuid() > 20000") == "True"
        assert await said(s, "__import__('nautilus_trader').__version__") == "'2.0.0rc9'"
        assert "PermissionError" in await said(s, "__import__('os').setuid(0)")

    play(tmp_path, scene)


@pytest.mark.parametrize("how", ["exit", "raise"])
def test_one_strategy_failing_leaves_the_other_running(tmp_path: Path, how: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert (await s.approve(s.submit(folder("vol-watch"))))["ok"]
        await s.until(lambda: "price" in s.front.record("strategy", "vol-watch")["report"])
        await s.ask("command", "trader", name="pause_open", value=None)
        await s.ask("command", "trader", name=how, value=None)
        if how == "exit":
            await s.until(lambda: strategy(s)["report"].get("starts") == 2)
            await s.until(lambda: any("挂了" in t for t in s.okx.telegram))
        else:
            await s.until(lambda: any("坏了" in x["text"] for x in s.front.of("log")))
            assert "never" not in json.dumps(s.engine.store.get("strategy_run", "trader").data)  # type: ignore[union-attr]
        assert strategy(s)["state"] == "running"
        # Paused before it fell, paused after.
        assert strategy(s)["opens"] == "paused"
        assert s.front.record("strategy", "vol-watch")["state"] == "running"

    play(tmp_path, scene)


def test_an_order_that_ended_while_the_engine_was_down_reaches_the_strategy(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        s.okx.mode, s.okx.lookups_fail = "lost_filled", True
        await s.sign(o)
        await s.order("checking")
        await s.crash()
        s.okx.lookups_fail = False
        await s.up()
        await s.order("filled")
        await s.until(lambda: strategy(s)["report"].get("ended") == [[o["id"], "filled"]])
        assert strategy(s)["own"] == "holding"

    play(tmp_path, scene)


def test_versions_switch_roll_back_and_keep_the_state(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.ask("set_params", "trader", params={"size": 3})
        await s.until(lambda: strategy(s)["funds"]["now"] == 0.02)
        await s.ask("command", "trader", name="earn", value="0.0125")
        await s.sign(await s.buy())
        await s.until(lambda: strategy(s)["own"] == "holding")
        assert s.front.record("version", "trader@1")["result"] == 0.0125
        # It cannot say how to go on while holding.
        lost = s.submit(trader(carries={"flat": "flat"}))
        assert "怎么接着" in (await s.approve(lost))["text"]
        assert "持仓中" in s.front.record("version", lost)["blocked"]
        smaller = {"size": {"label": "大小", "default": 1, "options": [1, 2]}}
        good = s.submit(trader(params=smaller, code="\n# 2\n"))
        await s.until(lambda: s.front.record("version", lost)["state"] == "closed")
        assert s.front.record("version", good)["dropped"] == ["大小"]
        assert (await s.approve(good))["ok"]
        await s.until(lambda: strategy(s)["version"] == good and strategy(s)["state"] == "running")
        assert strategy(s)["own"] == "holding"
        assert strategy(s)["params"] == {"size": 1}
        assert s.front.record("version", "trader@1")["state"] == "retired"
        assert (await s.approve("trader@1", "roll_back"))["ok"]
        await s.until(
            lambda: strategy(s)["version"] == "trader@1" and strategy(s)["state"] == "running"
        )
        assert strategy(s)["own"] == "holding"
        assert (await s.ask("ban", good))["ok"]
        assert not (await s.approve(good, "roll_back"))["ok"]

    play(tmp_path, scene)


def test_a_version_changed_on_the_way_is_not_approved(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        id = s.submit(trader())
        await s.until(lambda: s.front.record("version", id))
        assert "不一样" in (await s.ask("approve", id, hash="0" * 64, keys=s.keys))["text"]
        # Files that do not fit their hash are not even taken.
        s.submit(trader(code="# x"))
        s.front.packages[-1]["files"]["strategy.py"] = "evil"
        await s.approve(s.submit(folder("okx")))
        await s.fill_library()
        assert ("version", "trader@2") not in s.front.records

    play(tmp_path, scene)


def test_taken_off_and_put_back(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.buy()
        assert (await s.ask("command", "trader", name="take_off", value=None))["ok"]
        await s.until(lambda: strategy(s)["state"] == "off")
        assert (await s.order("void"))["state"] == "void"
        assert "没有运行" in (await s.ask("command", "trader", name="buy", value=None))["text"]
        await s.crash()
        await s.up()
        assert (await s.ask("command", "trader", name="start", value=None))["ok"]
        await s.until(lambda: strategy(s)["state"] == "running")

    play(tmp_path, scene)


def test_an_outage_leaves_no_gap_and_nothing_twice(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        s.front.lose = 3
        await s.ask("command", "trader", name="earn", value="1")
        s.front.down = True
        for word in ("甲", "乙", "丙"):
            s.engine.runs.write("trader", "info", word)  # type: ignore[union-attr]
        await s.until(lambda: s.engine._backoff > 1)  # type: ignore[union-attr]
        s.front.down = False
        texts = lambda: [x["text"] for x in s.front.of("log")]  # noqa: E731
        await s.until(lambda: texts()[-3:] == ["甲", "乙", "丙"], 40)
        moves = [(t["machine"], t["id"], t["seq"]) for t in s.front.of("transition")]
        assert len(moves) == len(set(moves))
        await s.until(lambda: s.engine.store.waiting_uploads() < 5)  # type: ignore[union-attr]
        assert s.front.authorized

    play(tmp_path, scene)


def test_a_request_past_its_deadline_or_out_of_range_does_nothing(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        late = s.request("set_params", "trader", params={"size": 2})
        s.shift += timedelta(seconds=101)
        assert "过期" in (await s.send(late, s.passkey(late, s.config.origin)))["text"]
        assert "范围" in (await s.ask("set_params", "trader", params={"size": 9}))["text"]
        assert "没有参数" in (await s.ask("set_params", "trader", params={"no": 1}))["text"]
        assert "没有这个指令" in (await s.ask("command", "trader", name="drain", value=1))["text"]
        assert strategy(s)["params"] == {"size": 1}

    play(tmp_path, scene)


def test_parameters_signed_together_change_together_or_not_at_all(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        await s.fill_library()
        two = {n: {"label": n, "default": 1, "options": [1, 2]} for n in ("甲", "乙")}
        two = {"first": two["甲"], "second": two["乙"]}
        assert (await s.approve(s.submit(trader(params=two))))["ok"]
        await s.until(lambda: strategy(s)["state"] == "running")
        await s.buy()
        bad = await s.ask("set_params", "trader", params={"first": 2, "second": 9})
        assert "乙" in bad["text"] and strategy(s)["params"] == {"first": 1, "second": 1}
        assert (await s.order("waiting"))["state"] == "waiting"
        assert (await s.ask("set_params", "trader", params={"first": 2, "second": 2}))["ok"]
        assert strategy(s)["params"] == {"first": 2, "second": 2}
        assert (await s.order("void"))["note"] == "你改了参数“甲”、“乙”"

    play(tmp_path, scene)


def test_a_metric_no_page_shows_is_refused(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.until(
            lambda: strategy(s)["funds"] == {"metric": "funds", "coin": "BTC", "now": 0.02}
        )
        await s.ask("command", "trader", name="try", value='ctx.metric("other", 1)')
        await s.until(lambda: any("no metric other" in x["text"] for x in s.front.of("log")))

    play(tmp_path, scene)


def test_telegram_down_is_shown_and_the_message_arrives_later(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        s.okx.telegram_down = True
        await s.trading()
        await s.until(lambda: any(n["state"] == "retrying" for n in s.front.of("notice")))
        s.okx.telegram_down = False
        s.shift += timedelta(seconds=10)
        await s.until(lambda: any(n["state"] == "sent" for n in s.front.of("notice")))
        assert strategy(s)["state"] == "running"

    play(tmp_path, scene)


def test_the_example_strategy_buys_and_sells_with_two_signatures(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.approve(s.submit(folder("okx")))
        await s.fill_library()
        fast = folder("call-buyer")
        fast["manifest.json"] = json.dumps(json.loads(fast["manifest.json"]) | {"every": 1})
        assert (await s.approve(s.submit(fast)))["ok"]
        o = await s.order("waiting")
        assert "买入 BTC 100,000 看涨" in o["shown"]["title"]
        assert (await s.sign(o))["ok"]
        run = lambda: s.front.record("strategy", "call-buyer")  # noqa: E731
        await s.until(lambda: run()["own"] == "holding")
        s.shift += timedelta(hours=2)
        s.okx.spot = s.okx.spot * 108 // 100
        o = await s.order("waiting")
        assert "止盈" in o["why"] and o["shown"]["position"].endswith("→ 0")
        assert (await s.sign(o))["ok"]
        await s.until(lambda: run()["own"] == "watching")
        # What it has is what was put in and what it made, in BTC.
        await s.until(lambda: run()["funds"]["now"] > 0.02)
        assert run()["funds"]["coin"] == "BTC"
        assert [x["text"] for x in s.front.of("log") if x["level"] == "error"] == []

    play(tmp_path, scene)


def test_live_trading_takes_no_shortcuts(tmp_path: Path) -> None:
    given = {
        "data": tmp_path,
        "url": "x",
        "token": "",
        "owner": (),
        "rp_id": "",
        "origin": "",
    }
    with pytest.raises(ValueError, match="unconfined"):
        Config(**given, demo=False, unconfined=True)
    with pytest.raises(ValueError, match="stand-in"):
        Config(**given, demo=False, venue_urls={"okx": "http://x"})
    env = {
        "DATA_DIR": "/d",
        "CONSOLE_URL": "https://c",
        "ENGINE_TOKEN": "s3cret",
        "RP_ID": "c",
        "CONSOLE_ORIGIN": "https://c",
    }
    config = from_env(env)
    assert config.demo and not config.trading
    assert "s3cret" not in repr(config)


def test_an_agent_drives_its_strategy_and_only_the_owner_signs(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert (await s.approve(s.submit(folder("idea-desk"))))["ok"]
        run = lambda: s.front.record("strategy", "idea-desk")  # noqa: E731
        await s.until(lambda: run()["state"] == "running")
        instrument = f"BTC-USD-{expiries()[2]}-100000-C"

        async def tell(target: str = "idea-desk", **message: Any) -> dict[str, Any]:
            r = s.request("tell", target, message=message) | {"from": "claude"}
            return await s.send(r, None)

        assert "only a strategy of kind agent" in (await tell("trader", do="buy"))["text"]
        assert (await tell(do="buy", why="太贵的", instrument=instrument, size="9"))["ok"]
        await s.until(lambda: "超过你设的" in str(run()["report"].get("ideas")))
        assert (await tell(do="buy", why="波动率偏低", instrument=instrument, size="1"))["ok"]
        o = await s.order("waiting")
        assert o["strategy"] == "idea-desk" and o["why"] == "claude：波动率偏低"
        assert s.okx.sent == []
        assert (await s.sign(o))["ok"]
        await s.until(lambda: run()["report"]["position"])
        assert (await tell(do="sell", why="赚够了", instrument=instrument, size="1"))["ok"]
        assert (await s.sign(await s.order("waiting")))["ok"]
        await s.until(lambda: run()["report"]["position"] == [] and run()["own"] == "listening")
        assert any("提交了 Agent 期权分析师 第 1 版" in t for t in s.okx.telegram)

    play(tmp_path, scene)


def test_a_package_with_a_syntax_error_cannot_be_approved_and_says_where(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        files = folder("okx")
        files["venue.py"] = "import json\n\ndef (\n"
        bad = s.submit(files)
        await s.until(lambda: "第 3 行有语法错误" in s.front.record("version", bad)["blocked"])
        assert "语法错误" in (await s.approve(bad))["text"]
        assert s.front.record("version", bad)["state"] == "submitted"

    play(tmp_path, scene)


def test_a_venue_that_does_not_start_leaves_the_one_before_in_place(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        files = folder("okx")
        files["venue.py"] += "\nraise RuntimeError('no')\n"
        assert "启动不了" in (await s.approve(s.submit(files)))["text"]
        assert s.front.record("version", "okx@1")["state"] == "current"
        assert (await s.sign(await s.buy()))["ok"]
        await s.order("filled")

    play(tmp_path, scene)


def test_a_strategy_that_fails_every_time_is_said_once(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        for _ in range(4):
            await s.ask("command", "trader", name="raise", value=None)
        failed = lambda: [x for x in s.front.of("log") if "坏了" in x["text"]]  # noqa: E731
        await s.until(lambda: len(failed()) >= 4)
        await s.until(lambda: any("代码出错了" in t for t in s.okx.telegram))
        assert len([t for t in s.okx.telegram if "代码出错了" in t]) == 1

    play(tmp_path, scene)


def test_a_fault_of_the_engines_own_restarts_the_strategy_and_is_said(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert s.engine is not None
        runs = s.engine.runs
        real = runs._store_call

        def broken(*args: Any) -> None:
            runs._store_call = real  # type: ignore[method-assign]
            raise RuntimeError("内部错误")

        runs._store_call = broken  # type: ignore[method-assign]
        await s.until(lambda: any("挂了" in t for t in s.okx.telegram))
        await s.until(lambda: strategy(s)["report"].get("starts") == 2)
        await s.until(lambda: any("内部错误" in x["text"] for x in s.front.of("log")))
        assert strategy(s)["state"] == "running"
        assert (await s.buy())["state"] == "waiting"

    play(tmp_path, scene)


def test_a_key_the_venue_dropped_is_noticed_when_a_strategy_trips_over_it(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        read = s.keys["read"]
        assert read
        s.okx.gone.append("read-key")
        await s.ask("command", "trader", name="buy", value=None)
        await s.until(lambda: s.front.record("key", read)["state"] == "dead")
        await s.until(lambda: any("密钥“read”失效了" in t for t in s.okx.telegram))

    play(tmp_path, scene)


def test_a_command_says_what_came_of_it(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        made = await s.ask("command", "trader", name="buy", value=None)
        assert made["ok"] and made["text"] == "已提出 #1001，还要你签名"
        again = await s.ask("command", "trader", name="buy", value=None)
        assert not again["ok"] and "上一张单还没有结束" in again["text"]
        assert "代码出错了" in (await s.ask("command", "trader", name="raise", value=None))["text"]
        assert "挂了" in (await s.ask("command", "trader", name="exit", value=None))["text"]
        # Nothing to say when it did what was asked and proposed nothing.
        assert (await s.ask("command", "trader", name="earn", value="1"))["text"] == ""

    play(tmp_path, scene)


def test_a_command_cut_off_by_a_restart_is_not_run_twice(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert s.engine is not None
        reached = asyncio.Event()

        async def never(*args: Any) -> tuple[bool, str]:
            reached.set()
            await asyncio.sleep(60)
            return True, ""

        # The strategy does it, and the engine dies before it answers.
        s.engine.runs._came_of = never  # type: ignore[method-assign]
        asked = asyncio.create_task(s.ask("command", "trader", name="buy", value=None))
        await reached.wait()
        await s.order("waiting")
        await s.crash()
        await s.up()
        assert (await asked)["text"] == "已提出 #1001，还要你签名"
        await s.ask("reject_order", "1001")
        await asyncio.sleep(1)
        assert [id for kind, id in s.front.records if kind == "order"] == ["1001"]

    play(tmp_path, scene)


def test_a_strategy_waits_for_its_venue_to_be_approved(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        id = s.submit(folder("vol-watch"))
        await s.until(lambda: s.front.record("version", id)["blocked"] == "先批准交易所包 okx")
        assert "先批准交易所包" in (await s.approve(id))["text"]
        assert (await s.approve(s.submit(folder("okx"))))["ok"]
        await s.until(lambda: s.front.record("version", id)["blocked"] == "")
        assert (await s.approve(id))["ok"]
        said = next(t for t in s.okx.telegram if "期权波动率监控" in t)
        assert said.endswith(f" {s.config.origin}/versions/{id}")

    play(tmp_path, scene)


def test_a_message_carries_no_address_but_ours(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        assert s.engine is not None
        say = s.engine.notices.say
        for bad in ("https://evil.test/#1", "evil.example/sign", "HTTP://EVIL.TEST"):
            say("alert", f"去签名 {bad}")
        say("alert", "波动率 53.0%，价格 $100,000.50，v1.2。", page="/orders/1")
        await s.until(lambda: len(s.okx.telegram) == 4)
        assert not [t for t in s.okx.telegram if "evil" in t.lower()]
        ours = f"波动率 53.0%，价格 $100,000.50，v1.2。 {s.config.origin}/orders/1"
        assert s.okx.telegram[-1] == ours

    play(tmp_path, scene)


def test_a_strategy_that_only_fails_is_shown_so_until_a_good_version_comes(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        await s.until(lambda: strategy(s)["health"] == "well" and strategy(s)["updated_at"])
        bad = trader(
            code="\ndef _tick(self, ctx):\n    raise ValueError('x')\nStrategy.tick = _tick\n"
        )
        assert (await s.approve(s.submit(bad)))["ok"]
        await s.until(lambda: strategy(s)["health"] == "failing")
        assert strategy(s)["state"] == "running"
        worked = strategy(s)["updated_at"]
        await asyncio.sleep(1.5)
        assert strategy(s)["updated_at"] == worked
        assert (await s.approve(s.submit(trader(code="\n# good\n"))))["ok"]
        await s.until(
            lambda: strategy(s)["health"] == "well" and strategy(s)["updated_at"] > worked
        )

    play(tmp_path, scene)
