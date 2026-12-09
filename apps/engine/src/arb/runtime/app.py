from __future__ import annotations

import json
import logging
import math
import os
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from decimal import Decimal

import yaml
from nautilus_trader.adapters.okx import (
    OKXDataClientConfig,
    OKXDataClientFactory,
    OKXEnvironment,
    OKXExecutionClientConfig,
    OKXExecutionClientFactory,
    OKXInstrumentType,
    OKXMarginMode,
)
from nautilus_trader.common import CacheConfig, Environment, LogLevel
from nautilus_trader.config import LiveExecutionEngineConfig, LiveRiskEngineConfig, LoggerConfig
from nautilus_trader.live import LiveNode
from nautilus_trader.model import AccountId, TraderId
from nautilus_trader.trading import ImportableStrategyConfig

from arb.config import (
    CONFIG_DIR,
    RiskSettings,
    Runtime,
    StrategySettings,
    load_collar,
    load_risk,
    load_strategy,
    load_trend,
    trading_enabled,
)
from arb.control.service import ControlService
from arb.control.telegram import TelegramControl
from arb.control.types import Section, Tool
from arb.core.decision import StrategyParams
from arb.core.ports import Store
from arb.items.broker import SignerBroker
from arb.obs.events import EventFanout
from arb.obs.metrics import Metrics
from arb.obs.outbox import Outbox
from arb.risk.gate import RiskGate
from arb.risk.monitor import RiskMonitor
from arb.risk.router import OrderRouter
from arb.runtime import shared, watchdog
from arb.runtime.collar_advisor import CollarAdvisor
from arb.runtime.deribit_dvol import daily_volatility
from arb.runtime.fear_greed import fear_greed
from arb.runtime.host import OptionSellerHost
from arb.runtime.okx_rest import CANDLE_PAGE, OkxRest
from arb.runtime.poller import VenuePoller
from arb.runtime.signer_route import signer_from_env
from arb.runtime.trend_advisor import TrendAdvisor
from arb.store.memory import MemoryStore
from arb.store.mirrored import MirroredStore
from arb.store.postgres import PostgresStore, pending_migrations
from arb.strategies import sma_strike

log = logging.getLogger(__name__)

ENV_FILE = "env/live.yaml"
LIVE_STRATEGY_PATH = "arb.runtime.host:OptionSellerHost"
ACCOUNT_ID = "OKX-001"
POLL_INTERVAL_SECS = 5.0
CONNECT_TIMEOUT_SECS = 60
POSITION_CHECK_INTERVAL_SECS = 60.0
OPEN_CHECK_INTERVAL_SECS = 10.0
# The cache reserves this much history for every instrument it hears about, and OKX pushes
# a status for every option it lists at each settlement. The default of 10,000 took about
# 0.7 MB per contract, more than the machine has. Only the latest value is ever read.
CACHE_HISTORY_PER_INSTRUMENT = 16


def _okx_environment(runtime: Runtime) -> OKXEnvironment:
    return OKXEnvironment.LIVE if runtime.environment == "live" else OKXEnvironment.DEMO


def _build_node(
    runtime: Runtime, settings: StrategySettings, risk: RiskSettings, with_exec: bool
) -> LiveNode:
    # The inverse perpetual is loaded only so the index stream has an instrument id to
    # arrive on; nothing ever trades it.
    instrument_types = [OKXInstrumentType.OPTION, OKXInstrumentType.SWAP]
    families = [settings.family]
    environment = _okx_environment(runtime)
    # The adapter's own clients ignore the proxy environment variables.
    proxy_url = os.environ.get("OKX_PROXY_URL") or None
    label = runtime.environment.upper()
    builder = (
        LiveNode.builder(f"SUNSHINE-{label}", TraderId(f"SUNSHINE-{label}"), Environment.LIVE)
        .with_logging(LoggerConfig(stdout_level=LogLevel.INFO))
        .with_cache_config(CacheConfig(tick_capacity=CACHE_HISTORY_PER_INSTRUMENT))
        .with_risk_engine_config(
            LiveRiskEngineConfig(
                bypass=False,
                max_order_submit_rate=risk.engine_submit_rate,
                max_order_modify_rate=risk.engine_modify_rate,
            )
        )
        .with_timeout_connection(CONNECT_TIMEOUT_SECS)
        .add_data_client(
            None,
            OKXDataClientFactory(),
            OKXDataClientConfig(
                instrument_types=instrument_types,
                instrument_families=families,
                environment=environment,
                proxy_url=proxy_url,
            ),
        )
    )
    if with_exec:
        builder = builder.with_exec_engine_config(
            LiveExecutionEngineConfig(
                reconciliation=True,
                open_check_interval_secs=OPEN_CHECK_INTERVAL_SECS,
                position_check_interval_secs=POSITION_CHECK_INTERVAL_SECS,
            )
        ).add_exec_client(
            None,
            OKXExecutionClientFactory(),
            OKXExecutionClientConfig(
                account_id=AccountId(ACCOUNT_ID),
                margin_mode=OKXMarginMode.CROSS,
                instrument_types=instrument_types,
                instrument_families=families,
                environment=environment,
                proxy_url=proxy_url,
            ),
        )
    return builder.build()


def _build_store(
    runtime: Runtime, strategy: str, on_error: Callable[[str], None]
) -> tuple[Store, MirroredStore | None]:
    if runtime.database_url is None:
        if os.environ.get("FLY_APP_NAME"):
            raise RuntimeError("DATABASE_URL is required when running on Fly")
        log.warning("no DATABASE_URL: state is kept in memory and lost on restart")
        return MemoryStore(), None
    # Migrating on start let one deploy change the live schema unreviewed; a human runs them.
    pending = pending_migrations(runtime.database_url)
    if pending:
        raise RuntimeError(
            f"pending migrations: {', '.join(pending)}; "
            "run `uv run python -m arb.cli migrate` first"
        )
    mirrored = MirroredStore(
        PostgresStore(runtime.database_url, strategy),
        on_error=on_error,
    )
    mirrored.start(datetime.now(UTC).date())
    return mirrored, mirrored


def option_seller_wiring(
    runtime: Runtime,
    store: Store,
    events: EventFanout,
    poller: VenuePoller,
    metrics: Metrics,
    outbox: Outbox,
    bots: list[TelegramControl],
    sections: Sequence[Section] = (),
    signer: SignerBroker | None = None,
) -> Callable[[OptionSellerHost, StrategySettings, RiskSettings], None]:
    """How an option-selling strategy built by the framework gets its risk layer.

    Shared by the live node and the validation node, so both run the same gate, router,
    monitor and daily cycle; only the venue behind them differs.
    """

    def wire(host: OptionSellerHost, settings: StrategySettings, risk: RiskSettings) -> None:
        gate = RiskGate(risk.limits, host, store, trading_enabled)
        router = OrderRouter(gate, host, store, events, runtime.dry_run)
        monitor = RiskMonitor(risk.limits, host, store, host, events, host.emergency_close)
        control = ControlService(
            strategies=[sma_strike.control(settings, risk.limits)],
            store=store,
            admins=runtime.telegram_admin_ids,
            status=lambda: host.status,
            enqueue=host.actions.put,
            now=lambda: datetime.now(UTC),
            viewer_chats=runtime.telegram_viewer_chats,
            sections=sections,
        )

        def params() -> StrategyParams:
            return sma_strike.resolve(settings.params, control.snapshot(sma_strike.NAME))

        polling_here = os.environ.get("TELEGRAM_CONTROL") != "supervisor"
        if polling_here and (runtime.telegram_admin_ids or runtime.telegram_viewer_chats):
            # Buttons only where this process's bot is listening for them.
            events.set_keyboard(control.keyboard)
        events.set_used_params(lambda: control.describe_used(sma_strike.NAME))
        cycle = sma_strike.build(
            settings,
            host,
            router,
            store,
            events,
            params_source=params,
            paused=lambda: control.is_paused(sma_strike.NAME),
            on_opened=lambda: control.record_open(sma_strike.NAME),
        )
        host.bind(
            poller,
            metrics,
            cycle,
            monitor,
            store,
            events,
            outbox,
            runtime.dry_run,
            sma_strike.NAME,
            # Read on every tick, so it must not overwrite what the decision recorded.
            params=lambda: sma_strike.resolve(settings.params, control.params(sma_strike.NAME)),
            alive_url=runtime.heartbeat_alive_url,
            signer=signer,
        )
        if not polling_here:
            # The supervisor polls the token for every strategy; one poller per token.
            log.info("telegram control is in the supervisor")
        elif runtime.telegram_token and (
            runtime.telegram_admin_ids or runtime.telegram_viewer_chats
        ):
            bots.append(TelegramControl(runtime.telegram_token, control))
        else:
            log.warning("telegram control is off: it needs a bot token and a chat or operator id")

    return wire


def trend_advisor(
    entry: dict[str, str], runtime: Runtime, poller: VenuePoller, outbox: Outbox
) -> tuple[TrendAdvisor, OkxRest]:
    """An advisor with its own read-only client: it shares nothing with the order path
    but the account's equity, which it only reads."""
    settings = load_trend(CONFIG_DIR / entry["settings_file"])
    check, params = settings.check_time, settings.params
    rest = OkxRest(
        demo=runtime.environment != "live",
        check_time_ms=(check.hour * 3600 + check.minute * 60) * 1000,
    )
    pages = math.ceil(params.history_days * 24 / CANDLE_PAGE) + 2

    def equity() -> Decimal | None:
        account = poller.account()
        return account.equity if account else None

    advisor = TrendAdvisor(
        settings,
        prices=lambda: rest.daily_index_prices(settings.index_symbol, params.history_days, pages),
        volatility=lambda now: daily_volatility(
            settings.volatility_currency, params.rank_window_days + 1, check.hour, now
        ),
        chain=lambda: rest.option_chain(settings.family),
        equity=equity,
        send=outbox.message,
    )
    return advisor, rest


def collar_advisor(
    entry: dict[str, str], runtime: Runtime, outbox: Outbox
) -> tuple[CollarAdvisor, OkxRest]:
    settings = load_collar(CONFIG_DIR / entry["settings_file"])
    rest = OkxRest(demo=runtime.environment != "live", check_time_ms=0)
    advisor = CollarAdvisor(
        settings,
        history=lambda days: rest.daily_index_closes(settings.index_symbol, days),
        price=lambda: rest.index_price(settings.index_symbol),
        chain=lambda: rest.option_chain(settings.family),
        mood=fear_greed,
        send=outbox.message,
    )
    return advisor, rest


def build_advisors(
    listed: list[dict[str, str]], runtime: Runtime, poller: VenuePoller, outbox: Outbox
) -> tuple[list[tuple[TrendAdvisor | CollarAdvisor, OkxRest]], list[Section]]:
    """Each advisor by the `advisor` name in its settings file, and its page for the bot."""
    advisors: list[tuple[TrendAdvisor | CollarAdvisor, OkxRest]] = []
    sections: list[Section] = []
    for entry in listed:
        kind = yaml.safe_load((CONFIG_DIR / entry["settings_file"]).read_text())["advisor"]
        if kind == "trend_options":
            trend, client = trend_advisor(entry, runtime, poller, outbox)
            advisors.append((trend, client))
            sections.append(Section("trend", "📈 趋势提示", trend.summary, trend.status_lines))
        elif kind == "collar":
            collar, client = collar_advisor(entry, runtime, outbox)
            advisors.append((collar, client))
            ask = Tool("offers", "🛡 计算领口方案", collar.on_request)
            sections.append(
                Section("collar", "🛡 领口提示", collar.summary, collar.status_lines, (ask,))
            )
        else:
            raise RuntimeError(f"unknown advisor: {kind}")
    return advisors, sections


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # httpx logs full request URLs at INFO, and the Telegram URL carries the bot token.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    watchdog.enable()

    runtime = Runtime.from_env()
    env = yaml.safe_load((CONFIG_DIR / ENV_FILE).read_text())
    listed = env["strategies"]
    chosen = os.environ.get("ARB_STRATEGY_ID")
    given = os.environ.get("ARB_STRATEGY_ENTRY")
    if given:
        # Started by the supervisor from the strategy list a human approved in the console.
        entry = json.loads(given)
        if entry["config"]["strategy_id"] != chosen:
            raise RuntimeError("ARB_STRATEGY_ENTRY does not belong to ARB_STRATEGY_ID")
    elif chosen:
        # Started by the supervisor: one process per strategy, each on its own subaccount.
        matches = [e for e in listed if e["config"]["strategy_id"] == chosen]
        if len(matches) != 1:
            raise RuntimeError(f"{chosen} is not listed once in {ENV_FILE}")
        entry = matches[0]
    elif len(listed) != 1:
        raise RuntimeError("the live node runs exactly one strategy on its one account")
    else:
        entry = listed[0]
    if entry["strategy_path"] != LIVE_STRATEGY_PATH or entry["config"].get("simulated"):
        raise RuntimeError("the live node runs only the option seller, on the real account")
    settings = load_strategy(CONFIG_DIR / entry["config"]["settings_file"])
    risk = load_risk(CONFIG_DIR / entry["config"]["risk_file"])

    has_keys = OkxRest.has_credentials()
    if not has_keys and not runtime.dry_run:
        raise RuntimeError("OKX credentials are required unless DRY_RUN is true")
    if not has_keys:
        log.warning("no OKX credentials: public market data only, paper equity for decisions")

    metrics = Metrics()
    metrics.serve(runtime.metrics_port)
    outbox = Outbox(runtime.telegram_token, runtime.telegram_chat_id)
    outbox.start()
    events = EventFanout(metrics, outbox, runtime.heartbeat_decision_url, runtime.dry_run)
    store, mirrored = _build_store(runtime, entry["config"]["strategy_id"], events.alert)

    check = settings.check_time
    rest = OkxRest(
        demo=runtime.environment != "live",
        check_time_ms=(check.hour * 3600 + check.minute * 60) * 1000,
    )
    poller = VenuePoller(
        rest=rest,
        currency=settings.family.split("-")[0],
        family=settings.family,
        index_symbol=settings.index_symbol,
        history_days=settings.params.ma_window,
        check_time=check,
        interval_secs=POLL_INTERVAL_SECS,
        with_account=has_keys,
        paper_equity=runtime.paper_equity,
        on_error=events.alert,
    )
    bots: list[TelegramControl] = []
    advisors, sections = build_advisors(env.get("advisors", []), runtime, poller, outbox)

    signer = signer_from_env(
        entry["config"]["strategy_id"], runtime.environment, runtime.database_url
    )
    if signer is not None and has_keys:
        # Behind the signing machine this process must not be able to trade on its own.
        perm = rest.key_permissions()
        if perm != "read_only":
            raise RuntimeError(f"the OKX key here must be read-only, it has: {perm or 'unknown'}")
    wire = option_seller_wiring(
        runtime, store, events, poller, metrics, outbox, bots, sections, signer
    )
    shared.provide_wiring(wire)
    node = _build_node(runtime, settings, risk, with_exec=has_keys)
    node.add_strategy_from_config(
        ImportableStrategyConfig(
            strategy_path=entry["strategy_path"],
            config_path=entry["config_path"],
            config=entry["config"],
        )
    )
    for bot in bots:
        bot.start()
    poller.start()
    for advisor, _client in advisors:
        advisor.start()
    events.started(runtime.version)
    watchdog.arm(watchdog.STARTUP_SECS)
    try:
        # Connects and reconciles with the venue before the strategy's on_start runs,
        # and returns after a graceful shutdown on SIGTERM or SIGINT.
        node.run()
    finally:
        node.dispose()
        for bot in bots:
            bot.close()
        for advisor, client in advisors:
            advisor.close()
            client.close()
        poller.close()
        rest.close()
        events.stopped(runtime.version)
        if mirrored is not None:
            mirrored.close()
        outbox.close()
        watchdog.disarm()
