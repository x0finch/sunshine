"""Runs a hosted strategy's code, inside its confinement (`arb.supervisor.sandbox`).

The code is a NautilusTrader strategy: the bundle's entry `module:Class` names a `Strategy`
subclass, and `module:ClassConfig` its `StrategyConfig`, built from the approved settings.
It is loaded by import path into a live node of its own, like a built-in strategy, so it has
the framework's subscriptions, instruments, clock, timers, cache and portfolio.

What the node can reach is what the confinement leaves:
- market data: the OKX data client, with the strategy's read-only key (OKX_API_*), through
  the egress proxy, which opens tunnels to the manifest's hosts only;
- orders: one execution client (`exec_client`), which turns every order command into an
  order request to the warden. The gate, the `OrderRouter` and the item key are there.
It has no trading client, no item key, no database and no other network.

Its lifecycle is the platform's (`arb.hosted.lifecycle`): started with the process, stopped
while it is HALTED and resumed when a human lifts the halt, stopped when the process stops.

A node that cannot connect, and an error in the strategy's `on_start`, end the process; the
supervisor restarts it with backoff and halts the strategy if it keeps failing.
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

from arb.config import CONFIG_DIR, load_risk
from arb.hosted.exec_client import CLIENT_NAME, WardenExecConfig, WardenExecutionClientFactory
from arb.hosted.lifecycle import Lifecycle, asker
from arb.hosted.relay import Relay

SANDBOX = Path(os.environ.get("HOSTED_SANDBOX", "/sandbox"))
CONNECT_TIMEOUT_SECS = 60
# As on the built-in live node: the cache reserves this much history per instrument, and
# the default of 10,000 costs about 0.7 MB for each option the venue lists.
CACHE_HISTORY_PER_INSTRUMENT = 16


def config_path(entry: str) -> str:
    """The strategy's config class, by convention: the entry's class name with `Config`.

    The manifest's `code.entry` names one class, so `strategy:Seller` is configured by
    `strategy:SellerConfig`.
    """
    return f"{entry}Config"


def load_strategy(entry: str, settings: dict[str, Any]) -> Any:
    """The entry's strategy, configured by its config class from the bundle's settings."""
    module_name, class_name = entry.split(":")
    module = importlib.import_module(module_name)
    config_class = getattr(module, config_path(entry).split(":")[1])
    return getattr(module, class_name)(config_class(**settings))


def build_node(
    strategy: str, risk_file: str, environment: str, proxy_url: str, ws_url: str | None = None
) -> LiveNode:
    limits = load_risk(CONFIG_DIR / risk_file).limits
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
                # The inverse perpetual gives the family's index stream an instrument id.
                instrument_types=[OKXInstrumentType.OPTION, OKXInstrumentType.SWAP],
                instrument_families=list(limits.allowed_families),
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
                venue=limits.venue,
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
    node = build_node(
        strategy,
        os.environ["HOSTED_RISK_FILE"],
        os.environ.get("ARB_ENV", "demo"),
        proxy_url,
        # Set by the self-test and the tests only, for their stand-in venue (`fake_okx`).
        os.environ.get("HOSTED_OKX_WS_URL"),
    )
    # Appended, so the bundle cannot replace a module the runner itself uses.
    sys.path.append(str(SANDBOX / "code"))
    strategy_code = load_strategy(entry, settings)
    node.add_strategy(strategy_code)
    node.add_actor(Lifecycle(strategy_code, asker(str(SANDBOX / "sock" / "orders.sock"))))
    try:
        node.run()
    finally:
        node.dispose()


if __name__ == "__main__":
    main()
