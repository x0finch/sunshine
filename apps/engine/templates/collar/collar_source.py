"""Lists collars that cost nothing for a holder of BTC, as a data source. It only reads and
reports: a data source has no way to place an order.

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

from sunshine.commands import Command, Reply

from collar_advisor import Advisor
from collar_market import Reads
from collar_settings import Settings, refuse_unknown

OFFERS = "offers"
# The look at a start reads four years of closes, a few seconds of requests; the runner asks
# for the first report at once and for the next only a schedule's period later.
FIRST_LOOK_WAIT_SECS = 20.0


class CollarAdvisor:
    """The bundle's `settings.json`. Values marked "backtest" come from the rule's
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

    INTERFACE_VERSION = 3

    def __init__(self, settings: dict[str, Any]) -> None:
        refuse_unknown(settings)
        self._reads = Reads(os.environ.get("ARB_ENV", "demo") != "live")
        self._advisor = Advisor(Settings(settings), self._reads)
        # It looks and sends on a thread of its own, so a press is answered at once and no
        # report but the first waits for the venue.
        self._advisor.start()
        self._reported = False

    def close(self) -> None:
        self._advisor.close()
        self._reads.close()

    # -- its command and report (`sunshine.commands`, `sunshine.source`) -------------------

    def commands(self) -> list[Command]:
        return [Command(OFFERS, "🛡 计算领口方案")]

    def on_command(self, command: str, data: str | None) -> Reply:
        if command != OFFERS:
            return Reply("这个选项已经不在了，请刷新页面")
        self._advisor.ask()
        return Reply("已开始计算领口方案。结果稍后发到 Telegram。只提示，不下单。")

    def read(self) -> dict[str, Any]:
        if not self._reported:
            self._advisor.await_first_look(FIRST_LOOK_WAIT_SECS)
            self._reported = True
        return self._advisor.report()
