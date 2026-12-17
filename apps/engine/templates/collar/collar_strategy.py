"""Lists collars that cost nothing for a holder of BTC, as a hosted strategy. Advice only: it
never places an order.

The bundle is all its code. It imports nothing of the service but the platform interface
(`sunshine`).

Once a day it reads the index, four years of its daily closes and the Crypto Fear & Greed
index. When the price is near its high while the rise has slowed, it sends every collar
that costs nothing (a put bought at the offer and the highest call of the same expiry whose
bid pays for it), once per spell. Its command 计算领口方案 sends the same list at any
moment, whatever the rule says. The mood index is shown, never used by the rule.

Why this rule: against plain holding since 2020, on traded option prices, collars put on by
signs of strength (greed, distance above an average, a fast rise) lost, because a collar
loses when the price keeps running; the one that held up fires when the rise has stalled. It
is not a top signal: of its seven spells two were cycle highs, three were pullbacks of 17 to
27% and two were followed by a further rise; it missed a high that came straight after a
fast rise.
"""

from __future__ import annotations

import os
from typing import Any

from nautilus_trader.config import StrategyConfig
from nautilus_trader.trading import Strategy

import sunshine
from sunshine.commands import Command, Reply

from collar_advisor import Advisor
from collar_market import Reads
from collar_settings import SETTINGS, Settings, refuse_unknown

OFFERS = "offers"


class CollarAdvisorConfig(StrategyConfig):
    """The bundle's `settings.json`. Values marked "backtest" come from the strategy's
    backtest (seven spells since 2020, two at a cycle high, one cycle high missed):

    - `check_time_utc` ("HH:MM", backtest), `delay_mins` (the wait after it before the day's
      data is read), `catchup_hours` (how late a day may still be looked at);
    - `repeat_after_days`: a spell lasted up to 13 days in the backtest, so one message
      covers it;
    - `high_days`: "the high" is the highest daily close over this long; four years span a
      cycle. `near_high` (backtest), `rise_days` (backtest), `max_rise` (backtest): the
      signal is a price at most `near_high` below the high that rose less than `max_rise`
      in `rise_days`;
    - `expiry_days` ({min, max}): 60 to 90 days held up across the backtest's settings and
      30 days did not; `floors`: how far below the price a put may sit, one offer for each;
      `floor_slack`: a listed strike this far from a floor still counts as it;
    - `family` and `index_symbol`: the options it lists and the index it reads.
    """

    def __init__(self, **settings: Any) -> None:
        refuse_unknown(settings)
        super().__init__()
        for name in SETTINGS:
            setattr(self, name, settings.get(name))


class CollarAdvisor(Strategy):
    INTERFACE_VERSION = 2
    # It trades nothing, and a node cannot load nothing: with no instrument type the venue's
    # adapter loads every spot pair. The inverse perpetual is one instrument.
    MARKET = sunshine.Market(["SWAP"], ["BTC-USD"], "BTC")

    def __init__(self, config: CollarAdvisorConfig) -> None:
        # The framework, refused by the config class, makes it without arguments and sets
        # each setting on it as an attribute; refused here, the strategy is not added.
        refuse_unknown(vars(config))
        super().__init__(config)
        self._settings = Settings(vars(config))
        self._fresh_run()

    def _fresh_run(self) -> None:
        """What one run of the strategy uses, from its start to its stop."""
        self._reads = Reads(os.environ.get("ARB_ENV", "demo") != "live")
        self._advisor = Advisor(self._settings, self._reads)

    def on_start(self) -> None:
        self._advisor.start()

    def on_stop(self) -> None:
        self._advisor.close()
        self._reads.close()
        self._fresh_run()

    # -- its command and report (`sunshine.commands`) -------------------------------------

    def commands(self) -> list[Command]:
        return [Command(OFFERS, "🛡 计算领口方案")]

    def on_command(self, command: str, data: str | None) -> Reply:
        if command != OFFERS:
            return Reply("这个选项已经不在了，请刷新页面")
        self._advisor.ask()
        return Reply("已开始计算领口方案。结果稍后发到 Telegram。只提示，不下单。")

    def report(self) -> dict[str, Any]:
        return self._advisor.report()
