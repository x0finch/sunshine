from __future__ import annotations

from arb.config import StrategySettings
from arb.core.cycle import DailyCycle
from arb.core.ports import Events, MarketView, Store
from arb.risk.router import OrderRouter

NAME = "sma_strike"
CONFIG_FILE = "strategy.sma_strike.yaml"
STRATEGY_ID = "SmaStrike-001"


def build(
    settings: StrategySettings,
    market: MarketView,
    router: OrderRouter,
    store: Store,
    events: Events,
) -> DailyCycle:
    """Sell a roughly two-week option struck at the 30-day moving average.

    Above the average sell the put, below it the call. Check once a day and buy back
    when spot crosses the held strike. The rules live in `arb.core.decision`; this only
    binds them to their parameters.
    """
    return DailyCycle(
        params=settings.params,
        chaser_params=settings.chaser,
        market=market,
        router=router,
        store=store,
        events=events,
        check_time=settings.check_time,
        catchup=settings.catchup,
    )
