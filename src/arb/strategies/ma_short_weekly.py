from __future__ import annotations

from arb.config import StrategySettings
from arb.core.cycle import DailyCycle
from arb.core.ports import Events, MarketView, Store
from arb.risk.router import OrderRouter

NAME = "ma_short_weekly"
CONFIG_FILE = "strategy.ma_short_weekly.yaml"
STRATEGY_ID = "MaShortWeekly-001"


def build(
    settings: StrategySettings,
    market: MarketView,
    router: OrderRouter,
    store: Store,
    events: Events,
) -> DailyCycle:
    """Sell a weekly out-of-the-money option on the side the moving average points to.

    Above the 30-day average sell puts, otherwise sell calls; flip by buying back first.
    The rules live in `arb.core.decision`; this only binds them to their parameters.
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
