"""The validation environment: live market data, simulated execution, no key that can trade.

Everything here is the framework's own: the sandbox environment, the simulated execution
client with the venue's fee model, and strategies loaded from configuration. Which
strategies run is decided by `config/env/sandbox.yaml`, not by code.
"""

from __future__ import annotations

import logging
import os
from dataclasses import replace
from decimal import Decimal
from typing import Any

import yaml
from nautilus_trader.adapters.okx import (
    OKX_VENUE,
    OKXDataClientConfig,
    OKXDataClientFactory,
    OKXEnvironment,
    OKXInstrumentType,
)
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
from nautilus_trader.config import DataClientConfig, LiveRiskEngineConfig, LoggerConfig
from nautilus_trader.execution import CappedOptionFeeModel, StaticLatencyModel
from nautilus_trader.live import LiveNode
from nautilus_trader.model import AccountId, AccountType, BookType, Money, OmsType, TraderId
from nautilus_trader.trading import ImportableStrategyConfig

from arb.config import CONFIG_DIR, Runtime, load_strategy
from arb.control.paper import PaperControl, StatusBoard
from arb.control.telegram import TelegramControl
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics, PaperMetrics
from arb.obs.outbox import Outbox
from arb.runtime import settlement_index, shared, watchdog
from arb.runtime.app import POLL_INTERVAL_SECS, option_seller_wiring
from arb.runtime.okx_rest import OkxRest
from arb.runtime.poller import VenuePoller
from arb.store.memory import MemoryStore

log = logging.getLogger(__name__)

ENV_FILE = "env/sandbox.yaml"
CONNECT_TIMEOUT_SECS = 60
NANOS_PER_MS = 1_000_000


def _latency(venue: dict[str, Any]) -> StaticLatencyModel:
    return StaticLatencyModel(base_latency_nanos=int(venue["order_latency_ms"]) * NANOS_PER_MS)


def _add_polymarket(builder: Any, venue: dict[str, Any]) -> Any:
    instruments = venue["instruments"]
    return builder.add_data_client(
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
    ).add_simulated_exec_client(
        "POLYMARKET",
        SandboxExecutionClientFactory(),
        SandboxExecutionClientConfig(
            venue=POLYMARKET_VENUE,
            starting_balances=[Money.from_str(venue["starting_balance"])],
            account_id=AccountId("POLYMARKET-PAPER"),
            account_type=AccountType.CASH,
            oms_type=OmsType.NETTING,
            # Fills come from the top of the quote stream.
            book_type=BookType.L1_MBP,
            fee_model=PolymarketFeeModel(),
            latency_model=_latency(venue),
            bar_execution=False,
            trade_execution=False,
        ),
    )


def _add_okx(builder: Any, venue: dict[str, Any]) -> Any:
    fees = venue["fees"]
    settlement_index.configure(venue["family"].split("-")[0])
    builder = builder.add_data_client(
        settlement_index.CLIENT_NAME, settlement_index.SettlementIndexFactory, DataClientConfig()
    )
    return builder.add_data_client(
        None,
        OKXDataClientFactory(),
        OKXDataClientConfig(
            # The perpetual is loaded only so the index stream has an instrument id.
            instrument_types=[OKXInstrumentType.OPTION, OKXInstrumentType.SWAP],
            instrument_families=[venue["family"]],
            environment=OKXEnvironment.LIVE,
            proxy_url=os.environ.get("OKX_PROXY_URL") or None,
        ),
    ).add_simulated_exec_client(
        "OKX",
        SandboxExecutionClientFactory(),
        SandboxExecutionClientConfig(
            venue=OKX_VENUE,
            starting_balances=[Money.from_str(venue["starting_balance"])],
            account_id=AccountId("OKX-PAPER"),
            account_type=AccountType.MARGIN,
            oms_type=OmsType.NETTING,
            book_type=BookType.L1_MBP,
            fee_model=CappedOptionFeeModel(
                Decimal(fees["maker"]), Decimal(fees["taker"]), Decimal(fees["premium_cap"])
            ),
            latency_model=_latency(venue),
            bar_execution=False,
            trade_execution=False,
        ),
    )


def _build_node(venues: dict[str, Any]) -> LiveNode:
    builder = (
        LiveNode.builder("SUNSHINE-SANDBOX", TraderId("SUNSHINE-SANDBOX"), Environment.SANDBOX)
        .with_logging(LoggerConfig(stdout_level=LogLevel.WARNING, is_colored=False))
        # A simulated venue has nothing to reconcile against.
        .with_reconciliation(reconciliation=False)
        .with_risk_engine_config(LiveRiskEngineConfig(bypass=False))
        .with_timeout_connection(CONNECT_TIMEOUT_SECS)
    )
    if "polymarket" in venues:
        builder = _add_polymarket(builder, venues["polymarket"])
    if "okx" in venues:
        builder = _add_okx(builder, venues["okx"])
    node: LiveNode = builder.build()
    return node


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # httpx logs full request URLs at INFO, and the Telegram URL carries the bot token.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    watchdog.enable()

    if OkxRest.has_credentials():
        raise RuntimeError("the validation environment must not hold trading keys")
    env = yaml.safe_load((CONFIG_DIR / ENV_FILE).read_text())
    # Orders here reach only a simulated venue, so nothing is held back as a dry run.
    # Its bot answers status questions only, and must be its own: Telegram hands a bot's
    # messages to one poller, so sharing the live bot would steal the live app's commands.
    runtime = replace(
        Runtime.from_env().read_only(),
        dry_run=False,
        database_url=None,
        database_path=None,
        heartbeat_alive_url=None,
        heartbeat_decision_url=None,
    )
    paper = PaperMetrics()
    metrics = Metrics(paper.registry)
    paper.serve(runtime.metrics_port)
    outbox = Outbox(runtime.telegram_token, runtime.telegram_chat_id)
    outbox.start()
    board = StatusBoard()
    paper_control = PaperControl(board, runtime.telegram_viewer_chats)
    shared.provide(
        shared.Services(
            metrics=paper,
            outbox=outbox,
            board=board,
            keyboard=paper_control.keyboard if runtime.telegram_token else tuple,
        )
    )

    closers = []
    bots: list[TelegramControl] = []
    for strategy in env["strategies"]:
        if not strategy["config"].get("simulated"):
            continue
        # An option seller needs the index history and the shared risk wiring.
        settings = load_strategy(CONFIG_DIR / strategy["config"]["settings_file"])
        events = EventFanout(metrics, outbox, None, dry_run=False, simulated=True)
        check = settings.check_time
        rest = OkxRest(demo=False, check_time_ms=(check.hour * 3600 + check.minute * 60) * 1000)
        poller = VenuePoller(
            rest=rest,
            currency=settings.family.split("-")[0],
            family=settings.family,
            index_symbol=settings.index_symbol,
            history_days=settings.params.ma_window,
            check_time=check,
            interval_secs=POLL_INTERVAL_SECS,
            with_account=False,
            paper_equity=None,
            on_error=events.alert,
        )
        shared.provide_wiring(
            option_seller_wiring(runtime, MemoryStore(), events, poller, metrics, outbox, bots)
        )
        poller.start()
        closers += [poller.close, rest.close]

    node = _build_node(env["venues"])
    for strategy in env["strategies"]:
        node.add_strategy_from_config(
            ImportableStrategyConfig(
                strategy_path=strategy["strategy_path"],
                config_path=strategy["config_path"],
                config=strategy["config"],
            )
        )
        log.info("loaded strategy %s", strategy["config"].get("strategy_id"))
    # A strategy is wired when the framework builds it, so the bots exist only now.
    # One token allows one poller: the paper page gets the bot unless an option seller
    # has already taken it for its own page.
    if not bots and runtime.telegram_token:
        bots.append(TelegramControl(runtime.telegram_token, paper_control))
    for bot in bots:
        bot.start()
    watchdog.arm(watchdog.STARTUP_SECS)
    try:
        node.run()
    finally:
        node.dispose()
        for bot in bots:
            bot.close()
        for close in closers:
            close()
        outbox.close()
        watchdog.disarm()
