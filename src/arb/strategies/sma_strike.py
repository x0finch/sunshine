from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import replace
from decimal import Decimal

from arb.config import StrategySettings
from arb.control.service import StrategyControl
from arb.control.tunables import InvalidValue, RiskDirection, Tunable
from arb.core.cycle import DailyCycle
from arb.core.decision import StrategyParams
from arb.core.ports import Events, MarketView, Store
from arb.risk.limits import RiskLimits
from arb.risk.router import OrderRouter

NAME = "sma_strike"
TITLE = "均线期权"
CONFIG_FILE = "strategy.sma_strike.yaml"
STRATEGY_ID = "SmaStrike-001"

D = Decimal
TUNABLES = (
    Tunable(
        "leverage", "杠杆", False, D("0.1"), D("3"),
        choices=("1", "1.5", "2"), risk=RiskDirection.HIGHER_IS_RISKIER,
    ),
    Tunable("target_days", "到期目标天数", True, D(3), D(45)),
    Tunable("min_days", "最短到期天数", True, D(1), D(45)),
    Tunable("max_days", "最长到期天数", True, D(2), D(60)),
    Tunable(
        "max_spread_ratio", "价差上限", False, D("0.05"), D("0.5"),
        risk=RiskDirection.HIGHER_IS_RISKIER,
    ),
)  # fmt: skip


def _defaults(params: StrategyParams) -> dict[str, Decimal]:
    return {
        "leverage": params.leverage,
        "target_days": D(params.target_days),
        "min_days": D(params.min_days),
        "max_days": D(params.max_days),
        "max_spread_ratio": params.max_spread_ratio,
    }


def _validate(values: Mapping[str, Decimal]) -> None:
    if not values["min_days"] <= values["target_days"] <= values["max_days"]:
        raise InvalidValue("需要满足：最短到期天数 ≤ 到期目标天数 ≤ 最长到期天数")


def control(settings: StrategySettings, limits: RiskLimits) -> StrategyControl:
    return StrategyControl(
        name=NAME,
        title=TITLE,
        tunables=TUNABLES,
        defaults=_defaults(settings.params),
        caps={"leverage": limits.max_leverage},
        validate=_validate,
    )


def resolve(base: StrategyParams, values: Mapping[str, Decimal]) -> StrategyParams:
    return replace(
        base,
        leverage=values["leverage"],
        target_days=int(values["target_days"]),
        min_days=int(values["min_days"]),
        max_days=int(values["max_days"]),
        max_spread_ratio=values["max_spread_ratio"],
    )


def build(
    settings: StrategySettings,
    market: MarketView,
    router: OrderRouter,
    store: Store,
    events: Events,
    params_source: Callable[[], StrategyParams] | None = None,
    paused: Callable[[], bool] = lambda: False,
    on_opened: Callable[[], None] = lambda: None,
) -> DailyCycle:
    """Sell a roughly two-week option struck at the 30-day moving average.

    Above the average sell the put, below it the call. Check once a day and buy back
    when spot crosses the held strike. The rules live in `arb.core.decision`; this only
    binds them to their parameters, which an operator may adjust at runtime.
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
        params_source=params_source,
        paused=paused,
        on_opened=on_opened,
    )
