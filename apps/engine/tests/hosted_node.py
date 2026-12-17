"""A hosted strategy's process for the tests: the real runner, started as the supervisor does.
A data source's too (`SourceProcess`), with the warden a source has (`SourceWarden`).

Only the outside world is stood in for: the venue's public API (`FakeOkx`, reached through
the real egress proxy) and whatever warden the test serves on `orders.sock`. The confinement
itself needs root and is tested in the image by `arb.hosted.selftest`; what it leaves of the
service to import, the platform interface alone (`sunshine`), is what the node can import here.
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import sunshine
from arb.hosted import source as source_warden
from arb.hosted.egress import Egress
from arb.hosted.facilities import SOURCE_NOTICE, Facilities
from arb.hosted.fake_okx import HOSTS, WS_URL, FakeOkx
from arb.hosted.services import Account, CodeCommands, Services
from arb.store.warden_tables import WardenTables

EVENT = "EVENT "
INTERFACE = Path(sunshine.__file__).resolve().parent
# As in the confinement: the directory the service's code is installed from is not on the
# path, and the platform interface is found in a directory of its own.
ISOLATED = """
import runpy, sys
source, interface, runner = sys.argv[1:4]
sys.path[:] = [p for p in sys.path if p != source] + [interface]
if runner == "sunshine.source":
    # A data source runs no node: with the framework there to import or not, it runs the same.
    sys.modules["nautilus_trader"] = None
del sys.argv[1:4]
runpy.run_module(runner, run_name="__main__", alter_sys=True)
"""
START_SECS = 60.0

# A strategy that does what its settings say, one step at a time, and reports every order
# event it is given. `{"wait": "OrderAccepted"}` holds the next step until that event came
# (`"times": 2`, until it came twice).
SCRIPTED = """
import json
import os
from datetime import timedelta
from decimal import Decimal

from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import InstrumentId, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy


def say(**event):
    os.write(1, ("EVENT " + json.dumps(event) + "\\n").encode())


class ScriptedConfig(StrategyConfig):
    # The base's own fields are set when the object is made, not in __init__. This claims
    # the orders on its instrument that the node finds at start, after a restart.
    def __new__(cls, *, instrument, steps, **_kwargs):
        ids = [InstrumentId.from_str(instrument)]
        return super().__new__(cls, external_order_instrument_ids=ids)

    def __init__(self, *, instrument, steps, **_kwargs):
        super().__init__()
        self.instrument = instrument
        self.steps = steps


class Scripted(Strategy):
    def __init__(self, config):
        super().__init__(config)
        self._instrument_id = InstrumentId.from_str(config.instrument)
        self._steps = list(config.steps)
        self._orders = {}
        self._seen = []
        self._quoted = False

    def on_start(self):
        self._instrument = self.cache.instrument(self._instrument_id)
        account = self.portfolio.account(venue=self._instrument_id.venue)
        say(
            event="started",
            instruments=len(self.cache.instruments()),
            multiplier=str(self._instrument.multiplier),
            tick=str(self._instrument.price_increment),
            equity=None if account is None else [str(m) for m in account.balances_total().values()],
        )
        self.subscribe_quotes(self._instrument_id)
        self.clock.set_timer("steps", timedelta(milliseconds=200), callback=self._step)

    def on_quote(self, quote):
        if not self._quoted:
            self._quoted = True
            say(event="quote", bid=str(quote.bid_price), ask=str(quote.ask_price))

    def _limit(self, side, step):
        return self.order_factory.limit(
            self._instrument_id,
            side,
            self._instrument.make_qty(Decimal(step["size"])),
            self._instrument.make_price(Decimal(step["price"])),
            time_in_force=TimeInForce.GTC,
            reduce_only=bool(step.get("reduce_only")),
        )

    def _step(self, _event):
        if not self._steps:
            return
        step = self._steps[0]
        if "wait" in step:
            if self._seen.count(step["wait"]) < step.get("times", 1):
                return
            self._seen.clear()
            self._steps.pop(0)
            return
        self._steps.pop(0)
        do, name = step["do"], step.get("name")
        if do == "sell":
            self._orders[name] = self._limit(OrderSide.SELL, step)
            self.submit_order(self._orders[name])
        elif do == "buy":
            self._orders[name] = self._limit(OrderSide.BUY, step)
            self.submit_order(self._orders[name])
        elif do == "market":
            self._orders[name] = self.order_factory.market(
                self._instrument_id, OrderSide.SELL, self._instrument.make_qty(Decimal(1))
            )
            self.submit_order(self._orders[name])
        elif do == "close":
            # A close sized from the position the node holds, as a strategy sizes one.
            held = abs(self.portfolio.net_position(self._instrument_id))
            self._orders[name] = self._limit(OrderSide.BUY, {**step, "size": str(held)})
            self.submit_order(self._orders[name])
        elif do == "reprice":
            price = self._instrument.make_price(Decimal(step["price"]))
            self.modify_order(self._orders[name].client_order_id, price=price)
        elif do == "resize":
            quantity = self._instrument.make_qty(Decimal(step["size"]))
            self.modify_order(self._orders[name].client_order_id, quantity=quantity)
        elif do == "cancel":
            self.cancel_order(self._orders[name].client_order_id)
        elif do == "known":
            # What the node knows at start of orders and positions it did not place itself.
            orders = self.cache.orders_open(instrument_id=self._instrument_id)
            for order in orders:
                self._orders.setdefault(str(order.client_order_id), order)
            say(
                event="known",
                orders=[
                    {
                        "id": str(o.client_order_id),
                        "status": o.status.name,
                        "side": o.side.name,
                        "price": str(o.price),
                        "filled": str(o.filled_qty),
                        "item": str(o.venue_order_id),
                    }
                    for o in orders
                ],
                position=str(self.portfolio.net_position(self._instrument_id)),
            )
        elif do == "report":
            order = self.cache.order(self._orders[name].client_order_id)
            position = self.portfolio.net_position(self._instrument_id)
            say(
                event="report",
                status=order.status.name,
                price=str(order.price),
                filled=str(order.filled_qty),
                position=str(position),
            )

    def on_order_event(self, event):
        kind = type(event).__name__
        name = next(
            (n for n, o in self._orders.items() if o.client_order_id == event.client_order_id),
            None,
        )
        say(
            event=kind,
            order=name,
            id=str(event.client_order_id),
            reason=str(getattr(event, "reason", "") or ""),
            venue_order_id=str(getattr(event, "venue_order_id", "") or ""),
            qty=str(getattr(event, "last_qty", "") or ""),
        )
        self._seen.append(kind)
"""


# The same strategy, declaring what it trades: its orders open unless they are reduce-only.
DECLARED = SCRIPTED.replace(
    "class Scripted(Strategy):",
    "class Scripted(Strategy):\n"
    "    INTERFACE_VERSION = 2\n"
    "    MARKET = __import__('sunshine').Market(['SWAP'], ['BTC-USD'], 'BTC')\n",
)


class HostedNode:
    runner = "sunshine.runner"

    def __init__(
        self,
        directory: Path,
        code: dict[str, str],
        entry: str,
        settings: dict[str, Any],
        okx: FakeOkx,
        strategy: str = "Agent-001",
        env: dict[str, str] | None = None,
    ) -> None:
        """`directory` holds `sock/orders.sock`, served by the test's warden."""
        # A node started again in the same directory finds its code there as before.
        (directory / "code").mkdir(exist_ok=True)
        for name, text in code.items():
            (directory / "code" / name).write_text(text)
        (directory / "settings.json").write_text(json.dumps(settings))
        (directory / "ca.pem").write_bytes(okx.ca_pem)
        interface = directory / "interface"
        if not interface.exists():
            interface.mkdir()
            (interface / "sunshine").symlink_to(INTERFACE)
        self._egress = Egress(HOSTS, resolve=okx.resolve, connect=okx.connect).serve(
            str(directory / "sock" / "egress.sock")
        )
        self._lines: queue.Queue[str | None] = queue.Queue()
        self.output: list[str] = []
        self._process = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                ISOLATED,
                str(INTERFACE.parent),
                str(interface),
                self.runner,
            ],
            env={
                "PATH": os.environ["PATH"],
                "HOSTED_SANDBOX": str(directory),
                "ARB_STRATEGY_ID": strategy,
                "HOSTED_ENTRY": entry,
                "HOSTED_VENUE": "OKX",
                "HOSTED_FAMILIES": "BTC-USD",
                "ARB_ENV": "live",
                "HOSTED_OKX_WS_URL": WS_URL,
                # The fake venue's authority, for this process only.
                "SSL_CERT_FILE": str(directory / "ca.pem"),
                **(env or {}),
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self._process.stdout is not None
        for line in self._process.stdout:
            self.output.append(line)
            self._lines.put(line)
        self._lines.put(None)

    def expect(self, kind: str, timeout: float = START_SECS, **fields: str) -> dict[str, Any]:
        """The next event of this kind the strategy reports; earlier other events are passed."""
        deadline = time.monotonic() + timeout
        while True:
            try:
                line = self._lines.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                raise AssertionError(f"no {kind} event; output:\n{self.tail()}") from None
            if line is None:
                raise AssertionError(f"the node ended before {kind}; output:\n{self.tail()}")
            if EVENT not in line:
                continue
            event: dict[str, Any] = json.loads(line.split(EVENT, 1)[1])
            if event["event"] == kind and all(event.get(k) == v for k, v in fields.items()):
                return event

    def ended(self, timeout: float = START_SECS) -> int:
        return self._process.wait(timeout=timeout)

    def tail(self, lines: int = 40) -> str:
        return "".join(self.output[-lines:])

    def close(self) -> None:
        self._process.kill()
        self._process.wait()
        self._egress.close()


def off_its_check_hour(settings: dict[str, Any]) -> dict[str, Any]:
    """An advisor's shipped settings with its daily check twelve hours from now. A source's
    process runs on the real clock: at the shipped hour it would also make its daily check
    against the stand-in venue and say how that went, so what it said would turn on the hour
    the test ran at."""
    far = datetime.now(UTC) + timedelta(hours=12)
    return {**settings, "check_time_utc": f"{far:%H:%M}"}


class SourceProcess(HostedNode):
    """A data source's process: the light runner, with what `run.every_secs` of its manifest
    says in `env` as `SOURCE_EVERY_SECS`."""

    runner = "sunshine.source"


class SourceWarden:
    """A data source's warden on `sock/orders.sock`: the common services over the test's
    tables and no order part. `order_asks` is every request for the order path it refused."""

    def __init__(
        self,
        directory: Path,
        source: str,
        tables: WardenTables,
        said: list[str],
        account: Account | None = None,
        seconds: Callable[[], float] = time.monotonic,
    ) -> None:
        self.order_asks: list[Any] = []
        common = Services(
            Facilities(source, tables, said.append, seconds, SOURCE_NOTICE),
            CodeCommands(tables, source_warden.ENDED),
            account,
        )
        answer = source_warden.answerer(common)

        def recorded(message: Any) -> dict[str, Any]:
            if isinstance(message, dict) and message.get("op") in source_warden.ORDER_OPS:
                self.order_asks.append(message)
            return answer(message)

        (directory / "sock").mkdir(exist_ok=True)
        self._server = source_warden.listen(str(directory / "sock" / "orders.sock"), recorded)

    def close(self) -> None:
        self._server.close()


def temporary_directory() -> tempfile.TemporaryDirectory[str]:
    # Short on purpose: a Unix socket's path may not exceed about 100 bytes.
    return tempfile.TemporaryDirectory(prefix="hn-")
