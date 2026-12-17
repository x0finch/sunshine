"""Runs a hosted strategy's code, inside its confinement (`arb.supervisor.sandbox`).

It is part of the platform interface, so nothing it imports is hidden from it there: the
framework, the standard library and this package. What the node loads is what the strategy
declares as its `sunshine.Market`; for one that declares none, the options and the perpetual
of the families the supervisor hands it as `HOSTED_FAMILIES`.

The code is a NautilusTrader strategy: the bundle's entry `module:Class` names a `Strategy`
subclass, and `module:ClassConfig` its `StrategyConfig`, built from the approved settings.
It is loaded by import path into a live node of its own, so it has
the framework's subscriptions, instruments, clock, timers, cache and portfolio.

What the node can reach is what the confinement leaves:
- market data: the OKX data client, with the strategy's read-only key (OKX_API_*), through
  the egress proxy, which opens tunnels only to OKX's hosts and those the manifest declares;
- orders: one execution client (`exec_client`), which turns every order command into an
  order request to the warden. The `OrderRouter` and the item key are there.
It has no trading client, no item key, no database and no other network.

It runs while its process runs: started with it and stopped with it. Beside it, the platform's
`Panel` actor declares the strategy's commands, hands it each press a human approved, and
asks it for its report (`sunshine.commands`).

A node that cannot connect, and an error in the strategy's `on_start`, end the process; the
supervisor restarts it with backoff.
"""

from __future__ import annotations

import importlib
import json
import os
import sys
from pathlib import Path
from typing import Any

from nautilus_trader.adapters.okx import (
    OKXDataClientConfig,
    OKXDataClientFactory,
    OKXEnvironment,
    OKXInstrumentType,
)
from nautilus_trader.common import CacheConfig, Environment, LogLevel
from nautilus_trader.config import LoggerConfig
from nautilus_trader.live import LiveNode
from nautilus_trader.model import TraderId

from sunshine import INTERFACE_VERSION, Market
from sunshine.commands import Commands
from sunshine.exec_client import CLIENT_NAME, WardenExecConfig, WardenExecutionClientFactory
from sunshine.panel import Panel
from sunshine.relay import Relay

SANDBOX = Path(os.environ.get("HOSTED_SANDBOX", "/sandbox"))
CONNECT_TIMEOUT_SECS = 60
# The cache reserves this much history per instrument, and
# the default of 10,000 costs about 0.7 MB for each option the venue lists.
CACHE_HISTORY_PER_INSTRUMENT = 16


def config_path(entry: str) -> str:
    """The strategy's config class, by convention: the entry's class name with `Config`.

    The manifest's `code.entry` names one class, so `strategy:Seller` is configured by
    `strategy:SellerConfig`.
    """
    return f"{entry}Config"


def strategy_class(entry: str) -> Any:
    module_name, class_name = entry.split(":")
    cls = getattr(importlib.import_module(module_name), class_name)
    wants = getattr(cls, "INTERFACE_VERSION", 1)
    if not isinstance(wants, int) or wants > INTERFACE_VERSION:
        raise SystemExit(
            f"{entry} is written for platform interface {wants}; this one is {INTERFACE_VERSION}"
        )
    return cls


def declared_market(cls: Any) -> Market | None:
    market = getattr(cls, "MARKET", None)
    if market is not None and not isinstance(market, Market):
        raise SystemExit(f"{cls.__name__}.MARKET must be a sunshine.Market")
    return market


def load_strategy(entry: str, settings: dict[str, Any]) -> Any:
    module_name = entry.split(":")[0]
    config_class = getattr(importlib.import_module(module_name), config_path(entry).split(":")[1])
    return strategy_class(entry)(config_class(**settings))


def build_node(
    strategy: str,
    venue: str,
    families: list[str],
    environment: str,
    proxy_url: str,
    ws_url: str | None = None,
    market: Market | None = None,
) -> LiveNode:
    # Without a declared market: the options, and the inverse perpetual, which gives the
    # family's index stream an instrument id.
    types = (
        [OKXInstrumentType.OPTION, OKXInstrumentType.SWAP]
        if market is None
        else [getattr(OKXInstrumentType, t) for t in market.instrument_types]
    )
    okx = OKXEnvironment.LIVE if environment == "live" else OKXEnvironment.DEMO
    return (
        LiveNode.builder(f"HOSTED-{strategy}", TraderId(f"HOSTED-{strategy}"), Environment.LIVE)
        .with_logging(LoggerConfig(stdout_level=LogLevel.INFO))
        .with_cache_config(CacheConfig(tick_capacity=CACHE_HISTORY_PER_INSTRUMENT))
        .with_timeout_connection(CONNECT_TIMEOUT_SECS)
        # The warden answers for the orders and positions the node had before it started.
        .with_reconciliation(True)
        .add_data_client(
            None,
            OKXDataClientFactory(),
            OKXDataClientConfig(
                instrument_types=types,
                instrument_families=families if market is None else list(market.families),
                environment=okx,
                proxy_url=proxy_url,
                base_url_ws_public=f"{ws_url}/ws/v5/public" if ws_url else None,
                base_url_ws_business=f"{ws_url}/ws/v5/business" if ws_url else None,
            ),
        )
        .add_exec_client(
            CLIENT_NAME,
            WardenExecutionClientFactory(),
            WardenExecConfig(
                strategy=strategy,
                socket=str(SANDBOX / "sock" / "orders.sock"),
                venue=venue,
                currency=None if market is None else market.currency,
            ),
        )
        .build()
    )


def main() -> None:
    strategy = os.environ["ARB_STRATEGY_ID"]
    entry = os.environ["HOSTED_ENTRY"]
    settings: dict[str, Any] = json.loads((SANDBOX / "settings.json").read_text())
    port = Relay(str(SANDBOX / "sock" / "egress.sock")).start()
    proxy_url = f"http://127.0.0.1:{port}"
    # For the code's own HTTPS (urllib, httpx, websockets read these): the same one way out.
    os.environ["HTTPS_PROXY"] = os.environ["https_proxy"] = proxy_url
    # Appended, so the bundle cannot replace a module the runner itself uses.
    sys.path.append(str(SANDBOX / "code"))
    node = build_node(
        strategy,
        os.environ["HOSTED_VENUE"],
        [f for f in os.environ["HOSTED_FAMILIES"].split(",") if f],
        os.environ.get("ARB_ENV", "demo"),
        proxy_url,
        # Set by the self-test and the tests only, for their stand-in venue (`fake_okx`).
        os.environ.get("HOSTED_OKX_WS_URL"),
        declared_market(strategy_class(entry)),
    )
    strategy_code = load_strategy(entry, settings)
    node.add_strategy(strategy_code)
    node.add_actor(Panel(Commands(strategy_code)))
    try:
        node.run()
    finally:
        node.dispose()


if __name__ == "__main__":
    main()
