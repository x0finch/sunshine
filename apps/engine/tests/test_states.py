"""The turns a state seldom takes: each is played as it would come about, and what the owner, the
strategy and the venue see of it is what counts."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from pathlib import Path
from typing import Any

import pytest

import engine.notify
import engine.runs
from tests.stage import Stage, folder, play, trader


def state(s: Stage, id: str = "trader") -> str:
    return str(s.front.record("strategy", id)["state"])


async def became(s: Stage, wanted: str) -> None:
    await s.until(lambda: state(s) == wanted, 40)


async def to_resign(s: Stage) -> dict[str, Any]:
    """An order whose first request never arrived, once the engine is sure of it."""
    s.okx.mode = "lost_absent"
    await s.sign(await s.buy())
    await s.order("checking")
    s.shift += timedelta(seconds=36)
    o = await s.order("resign")
    s.okx.mode = "fill"
    return o


# Orders.


@pytest.mark.parametrize("how", ["reject", "expire", "withdraw", "refuse"])
def test_an_order_to_sign_again_can_still_come_to_nothing(tmp_path: Path, how: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await to_resign(s)
        sent = len(s.okx.sent)
        match how:
            case "reject":
                assert (await s.ask("reject_order", o["id"]))["ok"]
                await s.order("rejected")
            case "expire":
                s.shift += timedelta(minutes=10)
                await s.order("void")
            case "withdraw":
                assert (await s.ask("command", "trader", name="pause_open", value=None))["ok"]
                await s.order("void")
            case "refuse":
                assert (await s.ask("stop", "engine"))["ok"]
                assert "紧急停止" in (await s.sign(o))["text"]
                assert "紧急停止" in (await s.order("resign"))["note"]
        assert len(s.okx.sent) == sent

    play(tmp_path, scene)


def test_no_answer_and_a_canceled_order_asks_for_nothing(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        s.okx.mode, s.okx.lookups_fail = "lost_unfilled", True
        await s.sign(await s.buy())
        await s.order("checking")
        # A failed look is not an answer: it goes on looking.
        seen = s.okx.looked
        await s.until(lambda: s.okx.looked >= seen + 3)
        assert (await s.order("checking"))["state"] == "checking"
        s.okx.lookups_fail = False
        await s.order("unfilled")
        assert len(s.okx.sent) == 1
        await s.until(lambda: any("没有成交" in t for t in s.okx.telegram))

    play(tmp_path, scene)


def test_the_emergency_stop_during_sending_looks_up_what_may_have_arrived(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert s.engine is not None
        venue = await s.engine.venue("okx")
        real, reached, go = venue.send, asyncio.Event(), asyncio.Event()

        async def slow(*args: Any) -> Any:
            reached.set()
            await go.wait()
            return await real(*args)

        venue.send = slow  # type: ignore[method-assign]
        signed = asyncio.create_task(s.sign(o))
        await reached.wait()
        assert (await s.ask("stop", "engine"))["ok"]
        await s.order("checking")
        go.set()
        assert (await signed)["ok"]
        o = await s.order("filled")
        assert o["note"] == ""
        await s.order("filled")
        assert len(s.okx.sent) == 1

    play(tmp_path, scene)


def test_the_engine_dies_before_it_knows_of_the_fill(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        s.okx.lookups_fail = True
        await s.sign(await s.buy())
        await s.order("sent")
        await s.crash()
        s.okx.lookups_fail = False
        await s.up()
        await s.order("filled")
        assert len(s.okx.sent) == 1

    play(tmp_path, scene)


def test_opening_goes_on_after_a_pause(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        o = await s.buy()
        assert (await s.ask("command", "trader", name="pause_open", value=None))["ok"]
        await s.order("void")
        assert "已经" in (await s.ask("command", "trader", name="pause_open", value=None))["text"]
        assert (await s.ask("command", "trader", name="resume_open", value=None))["ok"]
        await s.until(lambda: s.front.record("strategy", "trader")["opens"] == "open")
        assert (await s.buy())["id"] != o["id"]

    play(tmp_path, scene)


# Versions.


def test_a_version_rejected_never_runs(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        id = s.submit(trader(code="\n# 2\n"))
        await s.until(lambda: s.front.record("version", id)["state"] == "submitted")
        assert (await s.ask("reject_version", id))["ok"]
        await s.until(lambda: s.front.record("version", id)["state"] == "rejected")
        assert "已拒绝" in (await s.approve(id))["text"]
        assert "已拒绝" in (await s.ask("reject_version", id))["text"]
        assert s.front.record("strategy", "trader")["version"] == "trader@1"

    play(tmp_path, scene)


def test_no_way_back_to_a_version_that_cannot_go_on_from_here(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        states = {
            "initial": "idle",
            "labels": {"idle": "空闲", "done": "完成"},
            "transitions": [{"from": ["idle"], "on": "bought", "to": "done"}],
        }
        id = s.submit(trader(states=states, carries={"flat": "idle", "holding": "done"}))
        assert (await s.approve(id))["ok"]
        await became(s, "running")
        assert "怎么接着" in (await s.approve("trader@1", "roll_back"))["text"]
        assert s.front.record("version", "trader@1")["state"] == "retired"
        assert s.front.record("strategy", "trader")["version"] == id

    play(tmp_path, scene)


# A strategy's process.


START = "\nimport time, os\ndef _start(self, ctx):\n    {}\nStrategy.start = _start\n"


@pytest.mark.parametrize("meanwhile", ["a new version", "taken off", "the engine dies"])
@pytest.mark.parametrize("when", ["starting", "restarting"])
def test_while_a_strategy_is_not_up(tmp_path: Path, when: str, meanwhile: str) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        if when == "starting":
            assert (await s.approve(s.submit(trader(code=START.format("time.sleep(20)")))))["ok"]
        else:
            s.ask_and_go("exit")
        await became(s, when)
        match meanwhile:
            case "a new version":
                assert (await s.approve(s.submit(trader(code="\n# good\n"))))["ok"]
                await became(s, "running")
            case "taken off":
                assert (await s.ask("command", "trader", name="take_off", value=None))["ok"]
                await became(s, "off")
                await asyncio.sleep(3)
                assert state(s) == "off", "it came back by itself"
            case "the engine dies":
                await s.crash()
                await s.up()
                if when == "starting":
                    # It never comes up by itself; the way back to the version before does.
                    assert (await s.approve("trader@1", "roll_back"))["ok"]
                await became(s, "running")

    play(tmp_path, scene)


@pytest.mark.parametrize("fault", ["os._exit(3)", "time.sleep(600)"])
def test_a_strategy_that_cannot_start_is_said_and_tried_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    monkeypatch.setattr(engine.runs, "CALL_SECONDS", 2)

    async def scene(s: Stage) -> None:
        await s.trading()
        assert (await s.approve(s.submit(trader(code=START.format(fault)))))["ok"]
        await s.until(lambda: any("挂了" in t for t in s.okx.telegram))
        # Up to fall again: it is tried more than once.
        turns = lambda: [t["to"] for t in s.front.of("transition") if t["id"] == "trader"]  # noqa: E731
        await s.until(lambda: turns().count("restarting") >= 2, 40)
        # The way back is open all the same.
        assert (await s.approve("trader@1", "roll_back"))["ok"]
        await became(s, "running")

    play(tmp_path, scene)


def test_a_strategy_that_hangs_is_ended_and_started_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(engine.runs, "CALL_SECONDS", 2)

    async def scene(s: Stage) -> None:
        await s.trading()
        s.ask_and_go("hang")
        await became(s, "restarting")
        await became(s, "running")
        # What it reports comes after its state.
        await s.until(lambda: s.front.record("strategy", "trader")["report"].get("starts") == 2)

    play(tmp_path, scene)


def test_the_engine_dies_while_a_strategy_winds_down(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert s.engine is not None
        box = s.engine.runs._live["trader"].box
        assert box is not None

        async def never() -> None:
            await asyncio.sleep(60)

        real, box.stop = box.stop, never  # type: ignore[method-assign]
        assert (await s.ask("command", "trader", name="take_off", value=None))["ok"]
        await became(s, "stopping")
        box.stop = real  # type: ignore[method-assign]
        await s.crash()
        await s.up()
        await became(s, "off")

    play(tmp_path, scene)


# What the engine was in the middle of when it died.


def test_a_request_cut_off_is_done_once_after_the_restart(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert s.engine is not None
        reached = asyncio.Event()

        async def never(request: Any, sealed: Any) -> str:
            reached.set()
            await asyncio.sleep(60)
            return ""

        s.engine.desk._do = never  # type: ignore[method-assign]
        r = s.request("set_params", "trader", params={"size": 2})
        asked = asyncio.create_task(s.send(r, s.passkey(r, s.config.origin)))
        await reached.wait()
        await s.crash()
        await s.up()
        assert (await asked)["ok"]
        await s.until(lambda: s.front.record("strategy", "trader")["params"] == {"size": 2})
        assert [a["id"] for a in s.front.of("answer")].count(r["id"]) == 1

    play(tmp_path, scene)


def test_a_key_left_half_checked_by_a_restart_does_not_stay_so(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        assert (await s.approve(s.submit(folder("okx"))))["ok"]
        assert s.engine is not None
        reached = asyncio.Event()

        async def never(*args: Any) -> Any:
            reached.set()
            await asyncio.sleep(60)

        s.engine.keys._check = never  # type: ignore[method-assign]
        adding = asyncio.create_task(s.add_key("read"))
        await reached.wait()
        await s.crash()
        s.shift += timedelta(minutes=5)
        await s.up()
        id, answer = await adding
        assert not answer["ok"]
        await s.until(lambda: s.front.record("key", id)["state"] == "refused")
        assert "重新添加" in s.front.record("key", id)["reason"]
        assert (await s.add_key("read"))[1]["ok"]

    play(tmp_path, scene)


def test_reports_on_their_way_when_the_engine_died_are_sent_again(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        s.front.hold.clear()
        assert s.engine is not None
        s.engine.runs.write("trader", "info", "断电前的一行")
        await s.until(s.front.held.is_set)
        await s.crash()
        s.front.drop_held()
        await s.up()
        await s.until(lambda: "断电前的一行" in [x["text"] for x in s.front.of("log")])
        # Of every machine each step arrived, with none missing.
        steps: dict[tuple[str, str], list[int]] = {}
        for t in s.front.of("transition"):
            steps.setdefault((t["machine"], t["id"]), []).append(t["seq"])
        assert all(n == list(range(1, len(n) + 1)) for n in steps.values()), steps

    play(tmp_path, scene)


# Messages.


def test_the_same_news_twice_is_one_message(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        assert s.engine is not None
        for _ in range(3):
            s.engine.notices.say("strategy", "试单 挂了", about="down:trader")
        await s.until(lambda: any("3 次" in t for t in s.okx.telegram))
        assert len([t for t in s.okx.telegram if "挂了" in t]) == 1
        # The console is told too, so it does not show the ones merged as still to come.
        states = lambda: sorted(  # noqa: E731
            str(r["data"]["state"]) for (kind, _), r in s.front.records.items() if kind == "notice"
        )
        await s.until(lambda: states() == ["merged", "merged", "sent"])

    play(tmp_path, scene)


def test_a_message_telegram_never_takes_is_given_up_and_shown(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        s.okx.telegram_down = True
        await s.up()
        assert s.engine is not None
        s.engine.notices.say("alert", "第一条")
        states = lambda: [n["state"] for n in s.front.of("notice")]  # noqa: E731
        await s.until(lambda: "retrying" in states())
        for _ in range(engine.notify.RETRIES):
            s.shift += timedelta(minutes=11)
            await asyncio.sleep(1.2)
        await s.until(lambda: states()[-1] == "failed")
        assert len(s.okx.telegram) == engine.notify.RETRIES

    play(tmp_path, scene)


@pytest.mark.parametrize("tried", [False, True])
def test_a_message_not_sent_yet_survives_a_restart(tmp_path: Path, tried: bool) -> None:
    async def scene(s: Stage) -> None:
        s.okx.telegram_down = tried
        await s.up()
        assert s.engine is not None
        if tried:
            s.engine.notices.say("alert", "断电前说的")
            await s.until(lambda: "retrying" in [n["state"] for n in s.front.of("notice")])
        else:
            await s.until(lambda: s.front.record("engine", ""))
            s.engine.notices.say("alert", "断电前说的")
        await s.crash()
        s.okx.telegram_down = False
        s.okx.telegram.clear()
        await s.up()
        await s.until(lambda: s.okx.telegram == ["断电前说的"], 40)

    play(tmp_path, scene)


# The dead-man's switch.


def test_the_engine_says_it_is_alive_and_goes_on_when_nobody_listens(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.trading()
        assert s.engine is not None
        await s.until(lambda: s.okx.beats == 1)
        s.okx.beats_fail = True
        await s.engine._beat()
        assert s.okx.beats == 2
        assert (await s.sign(await s.buy()))["ok"]
        await s.order("filled")

    play(tmp_path, scene, heartbeat=True)


def test_the_engine_says_whose_signature_it_takes(tmp_path: Path) -> None:
    async def scene(s: Stage) -> None:
        await s.up()
        await s.until(lambda: s.front.record("engine", ""))
        assert s.engine is not None
        [key] = s.engine.config.owner
        assert s.front.record("engine", "")["owner"] == [key.credential_id]

    play(tmp_path, scene)
