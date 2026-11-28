"""The validation environment: live market data, simulated execution, no trading keys.

Everything here is the framework's own: the sandbox environment, the simulated execution
client with the venue's fee model, and strategies loaded from configuration. Which
strategies run is decided by `config/env/sandbox.yaml`, not by code.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

import yaml
from nautilus_trader.adapters.polymarket import (
    POLYMARKET_VENUE,
    PolymarketDataClientConfig,
    PolymarketDataClientFactory,
    PolymarketFeeModel,
    PolymarketInstrumentProviderConfig,
    PolymarketUpDownEventSlugConfig,
)
from nautilus_trader.adapters.sandbox import (
    SandboxExecutionClientConfig,
    SandboxExecutionClientFactory,
)
from nautilus_trader.common import Environment, LogLevel
from nautilus_trader.config import LiveRiskEngineConfig, LoggerConfig
from nautilus_trader.execution import StaticLatencyModel
from nautilus_trader.live import LiveNode
from nautilus_trader.model import AccountId, AccountType, BookType, Money, OmsType, TraderId
from nautilus_trader.trading import ImportableStrategyConfig

from arb.obs.metrics import PaperMetrics
from arb.obs.outbox import Outbox
from arb.runtime import shared, watchdog

log = logging.getLogger(__name__)

CONFIG_DIR = Path(os.environ.get("ARB_CONFIG_DIR", "config"))
ENV_FILE = "env/sandbox.yaml"
ACCOUNT_ID = "POLYMARKET-PAPER"
CONNECT_TIMEOUT_SECS = 60
NANOS_PER_MS = 1_000_000


def _build_node(venue: dict[str, Any]) -> LiveNode:
    instruments = venue["instruments"]
    return (
        LiveNode.builder("SUNSHINE-SANDBOX", TraderId("SUNSHINE-SANDBOX"), Environment.SANDBOX)
        .with_logging(LoggerConfig(stdout_level=LogLevel.WARNING, is_colored=False))
        # A simulated venue has nothing to reconcile against.
        .with_reconciliation(reconciliation=False)
        .with_risk_engine_config(LiveRiskEngineConfig(bypass=False))
        .with_timeout_connection(CONNECT_TIMEOUT_SECS)
        .add_data_client(
            None,
            PolymarketDataClientFactory(),
            PolymarketDataClientConfig(
                instrument_config=PolymarketInstrumentProviderConfig(
                    event_slug_builder=PolymarketUpDownEventSlugConfig(
                        assets=list(instruments["assets"]),
                        interval_mins=int(instruments["interval_mins"]),
                        periods=int(instruments["periods"]),
                    ),
                ),
                # The default of an hour would let a universe of a few windows go stale.
                update_instruments_interval_mins=1,
                # With the default the stream goes silent on a one-sided book and the
                # last two-sided quote would look current.
                drop_quotes_missing_side=False,
                # The adapter's clients ignore the proxy environment variables.
                proxy_url=os.environ.get("POLYMARKET_PROXY_URL") or None,
            ),
        )
        .add_simulated_exec_client(
            venue["name"],
            SandboxExecutionClientFactory(),
            SandboxExecutionClientConfig(
                venue=POLYMARKET_VENUE,
                starting_balances=[Money.from_str(venue["starting_balance"])],
                account_id=AccountId(ACCOUNT_ID),
                account_type=AccountType.CASH,
                oms_type=OmsType.NETTING,
                # Fills come from the top of the quote stream.
                book_type=BookType.L1_MBP,
                fee_model=PolymarketFeeModel(),
                latency_model=StaticLatencyModel(
                    base_latency_nanos=int(venue["order_latency_ms"]) * NANOS_PER_MS
                ),
                bar_execution=False,
                trade_execution=False,
            ),
        )
        .build()
    )


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # httpx logs full request URLs at INFO, and the Telegram URL carries the bot token.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    watchdog.enable()

    env = yaml.safe_load((CONFIG_DIR / ENV_FILE).read_text())
    metrics = PaperMetrics()
    metrics.serve(int(os.environ.get("METRICS_PORT", "9091")))
    outbox = Outbox(
        os.environ.get("TELEGRAM_BOT_TOKEN") or None, os.environ.get("TELEGRAM_CHAT_ID") or None
    )
    outbox.start()
    shared.provide(shared.Services(metrics=metrics, outbox=outbox))

    node = _build_node(env["venue"])
    for strategy in env["strategies"]:
        node.add_strategy_from_config(
            ImportableStrategyConfig(
                strategy_path=strategy["strategy_path"],
                config_path=strategy["config_path"],
                config=strategy["config"],
            )
        )
        log.info("loaded strategy %s", strategy["config"].get("strategy_id"))
    watchdog.arm(watchdog.STARTUP_SECS)
    try:
        node.run()
    finally:
        node.dispose()
        outbox.close()
        watchdog.disarm()
