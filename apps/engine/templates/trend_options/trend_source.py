"""Tells the human when to buy a BTC option and which one, as a data source. It only reads
and reports: a data source has no way to place an order.

The bundle is all its code. It imports nothing of the service but the platform interface
(`sunshine`).

Each time it is read (its manifest's `run.every_secs`) it takes one turn. Once a day, a few
minutes after the check time: the fast and slow exponential averages of the index at the check
time; on the day they cross, the rank of Deribit's 30-day volatility index against its last
year; when that is low enough, the listed OKX option nearest the wanted expiry and
Black-Scholes delta that has an offer. The human gets one notice: the contract, its offer, the
cost of one contract and how many a share of the account's equity buys. The option is meant to
be held to expiry. It does not report how an option it advised ended.

Without data it tries again every five minutes for 45 minutes, then says once that the day
has no verdict. Started later than the catch-up window after the check, it says nothing that
day. The day it decided and the last notice are kept in its storage; its report shows the
latest verdict, the two averages, how dear options are, what it waits for and that notice.

It declares no command. It is enabled with a read-only key, for the account's equity.
"""

from __future__ import annotations

import logging
import os
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any, ClassVar

import httpx

import sunshine

from trend_advisor import SETTINGS, Advisor, Settings
from trend_market import Deribit, OkxPublic

log = logging.getLogger(__name__)


def _refuse_unknown(names: Any) -> None:
    """An approved setting this class does not read would be ignored without a word: a
    misspelt check time would advise at another."""
    unknown = sorted(set(names) - set(SETTINGS))
    if unknown:
        raise ValueError(f"unknown settings for the trend advisor: {', '.join(unknown)}")


def _say(text: str) -> bool:
    """What the human hears from this source's code, marked as such by the warden."""
    try:
        return sunshine.notify(text[: sunshine.MAX_TEXT])
    except Exception as error:
        log.warning(f"notice not sent: {error}")
        return False


class TrendOptions:
    """The bundle's `settings.json`. Values marked "backtest" come from the rule's backtest on
    BTC (35 trades, 2020-09 to 2026-11); it is not confirmed on another asset:

    - `family` and `index_symbol`: the options it picks from and the index it reads;
    - `volatility_currency`: Deribit's 30-day volatility index of this coin stands in for
      at-the-money implied volatility (on the backtest's 44 crosses since 2022 it gave the
      same verdict 40 times);
    - `check_time_utc` ("HH:MM", backtest), `delay_mins` (it waits this long for the hourly
      bars), `catchup_hours` (how late a day may still be decided);
    - `fast_days`, `slow_days` (backtest), `history_days` (daily prices read, so the slow
      average has forgotten where it started);
    - `rank_window_days`, `max_rank` (backtest): it buys only when today's volatility is below
      this share of the window's days;
    - `expiry_days` ({min, max, target}) and `target_delta` (backtest);
    - `budget`: the share of equity to spend on premium for one signal. Six signals in ten
      lose all of it;
    - `display_timezone`: the zone a notice gives the expiry in.
    """

    INTERFACE_VERSION = 3
    # Replaced by the tests only, with their stand-in for the two venues' HTTP; they replace
    # `wall_clock` too.
    TRANSPORT: ClassVar[httpx.BaseTransport | None] = None

    @staticmethod
    def wall_clock() -> datetime:
        return datetime.now(UTC)

    def __init__(self, raw: dict[str, Any]) -> None:
        _refuse_unknown(raw)
        settings = Settings(raw)
        params, check = settings.params, settings.check_time
        self._okx = OkxPublic(os.environ.get("ARB_ENV", "demo") != "live", check, self.TRANSPORT)
        self._deribit = Deribit(self.TRANSPORT)
        okx, deribit = self._okx, self._deribit

        def equity() -> Decimal | None:
            """The account's equity in the family's coin, as the warden reads it from the
            venue just now; None when it cannot, and the notice then sizes per budget only."""
            try:
                read = sunshine.account(settings.coin).get("equity")
            except Exception as error:
                log.warning(f"equity not read: {error}")
                return None
            return None if read is None else Decimal(str(read))

        self._advisor = Advisor(
            settings,
            prices=lambda: okx.daily_index_prices(settings.index_symbol, params.history_days),
            volatility=lambda now: deribit.daily_volatility(
                settings.volatility_currency, params.rank_window_days + 1, check.hour, now
            ),
            chain=lambda: okx.option_chain(settings.family),
            equity=equity,
            send=_say,
            recall=sunshine.recall,
            remember=sunshine.remember,
            now=self.wall_clock,
        )

    def poll(self) -> None:
        """One turn of the advisor, taken before each report."""
        self._advisor.poll()

    def report(self) -> dict[str, Any]:
        return self._advisor.report()

    def read(self) -> dict[str, Any]:
        self.poll()
        return self.report()
