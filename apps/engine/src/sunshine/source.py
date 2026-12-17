"""Runs a data source's code, inside its confinement (`arb.supervisor.sandbox`).

A data source only reads and reports: it places no order and runs no trading node, so nothing
here, or in anything this module imports, loads the framework. The bundle's entry
`module:Class` names a class that is built once with the bundle's `settings.json` as a dict
and offers

    def read(self) -> dict[str, Any]: ...       # a report (contracts/schemas/report.schema.json)

and, as a strategy may, its own commands (`sunshine.commands`):

    def commands(self) -> list[Command]: ...
    def on_command(self, command: str, data: str | None) -> Reply | str | None: ...

`read()` is called when the source starts, every `run.every_secs` of its manifest, and at once
when its report is asked for again (the console's 刷新, or a dashboard opened with a report older
than `run.max_age_secs`). What it returns is published as the source's report and added to its
history. A `read()` that raises is logged; the last good report stays and the source runs on.

It uses `sunshine.recall`, `remember`, `notify` and, when it was enabled with a read-only key,
`account` exactly as a strategy does. Its only way out is the egress proxy, which opens tunnels
to OKX's hosts and those its manifest declares; HTTPS clients find it as `HTTPS_PROXY`.
"""

from __future__ import annotations

import importlib
import json
import logging
import os
import sys
import time
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import Any

from sunshine import INTERFACE_VERSION
from sunshine.commands import EVERY, Ask, Commands, _default_ask
from sunshine.relay import Relay

log = logging.getLogger("sunshine.source")

SANDBOX = Path(os.environ.get("HOSTED_SANDBOX", "/sandbox"))


def entry_class(entry: str) -> Any:
    """The class a bundle's entry names; it does not load under an older interface."""
    module_name, class_name = entry.split(":")
    cls = getattr(importlib.import_module(module_name), class_name)
    wants = getattr(cls, "INTERFACE_VERSION", 1)
    if not isinstance(wants, int) or wants > INTERFACE_VERSION:
        raise SystemExit(
            f"{entry} is written for platform interface {wants}; this one is {INTERFACE_VERSION}"
        )
    return cls


def load_source(entry: str, settings: dict[str, Any]) -> Any:
    cls = entry_class(entry)
    if not callable(getattr(cls, "read", None)):
        raise SystemExit(f"{entry} is not a data source: it has no read()")
    return cls(settings)


def loop(
    source: Any,
    every_secs: int | None,
    asker: Ask = _default_ask,
    clock: Callable[[], float] = time.monotonic,
) -> Commands:
    """The source's commands-and-report loop: the one a strategy's node drives by its timer,
    reporting what `read()` returns, with no pause, resume or close."""
    return Commands(
        source,
        asker,
        every=None if every_secs is None else timedelta(seconds=every_secs),
        reporter="read",
        defaults=False,
        noun="数据源",
        clock=clock,
    )


def run(commands: Commands, sleep: Callable[[float], None] = time.sleep) -> None:
    while True:
        try:
            commands.tick()
        except Exception:
            # Nothing a source's code does ends its process; the next round tries again.
            log.exception("a round failed")
        sleep(EVERY.total_seconds())


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    entry = os.environ["HOSTED_ENTRY"]
    every = os.environ.get("SOURCE_EVERY_SECS")
    settings: dict[str, Any] = json.loads((SANDBOX / "settings.json").read_text())
    port = Relay(str(SANDBOX / "sock" / "egress.sock")).start()
    # For the code's HTTPS (urllib, httpx, websockets read these): the one way out.
    os.environ["HTTPS_PROXY"] = os.environ["https_proxy"] = f"http://127.0.0.1:{port}"
    # Appended, so the bundle cannot replace a module the runner itself uses.
    sys.path.append(str(SANDBOX / "code"))
    source = load_source(entry, settings)
    log.info(f"{os.environ.get('ARB_STRATEGY_ID', entry)}: source loaded; reading")
    run(loop(source, int(every) if every else None))


if __name__ == "__main__":
    main()
