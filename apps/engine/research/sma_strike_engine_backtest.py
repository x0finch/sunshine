"""The SMA-strike rule on NautilusTrader's own `BacktestEngine`, fed real Deribit prints.

Same data and same decision code as `service_rule_backtest.py`, but the engine keeps the
books: one inverse `CryptoOption` per contract that printed, trade ticks at the traded
price, market orders filled by the simulated venue, expiry settled by the engine against
the index.

A contract that did not print in a day's window would leave the venue with a price from an
earlier day, so a breach buy-back would fill, and the position would be marked, at a price
from before the move. Each day, every contract the rule could be holding (it printed on an
earlier day with a tenor the rule accepts, and has not expired) that did not print gets one
repriced tick at the close of the window: the reference's own `value`, which is
Black-Scholes at the implied volatility traded that day at the nearest tenor and strike. A
contract that printed keeps its real prints and gets no repriced tick. The output counts
fills and daily marks by the kind of tick behind them: `real`, `repriced`, or `stale` (the
contract's last tick is older than the day's window; expected to be zero).

Assumptions that differ from the service and from the reference script:

- The cache holds the 09:00-10:00 UTC prints of each day. The strategy decides at 10:00,
  when the window has closed, so it only sees prints that already happened. The signal
  still uses the reference's daily spot (median index of the first 25 prints).
- "Listed" on a day means: printed in that day's window, so an open always fills at a real
  print. Bid, ask and mark of a contract are all its last tick.
- A repriced tick uses only that day's window (spot and implied volatilities), is stamped
  one nanosecond before the decision, and inherits the reference's conventions: whole days
  to expiry, the day's median spot, the previous day's market on a day with no cached
  trades, 50% volatility when nothing traded. It is rounded to the price tick and floored
  at one tick. It is a model value with no bid-ask spread, not a price anyone traded at.
- Orders are market orders. The venue's book is the last tick of the contract (L1 built
  from trade ticks), so every fill is at a print or a repriced value at most an hour old.
  Ticks carry no size here, so depth is unlimited. Short options lock no margin, so
  leverage is never limited by the venue.
- Fee: 3 bp of the underlying per contract, capped by the framework's fee model at 12.5%
  of the premium as on Deribit (the reference has no cap; it binds only on fills below
  0.0024). The engine charges nothing at expiry.
- Expiry is 08:00 UTC. The engine settles at the latest index value it has by then; the
  only one in the cache outside the window is the hourly BTC-PERPETUAL open. The reference
  settles at the next window's spot instead.
- Contract terms are Deribit's: 1 BTC multiplier, 0.1 lot, 0.0001 price tick (the finest
  increment in the cache; Deribit's coarser tick above 0.005 is not modelled).

    uv run python research/sma_strike_engine_backtest.py            # 1x
    uv run python research/sma_strike_engine_backtest.py 1 2        # 1x and 2x
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import statistics
import sys
import time
from dataclasses import dataclass, field
from decimal import Decimal

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.common import CacheConfig, LogLevel
from nautilus_trader.config import LoggerConfig
from nautilus_trader.execution import CappedOptionFeeModel
from nautilus_trader.model import (
    AccountType,
    AggressorSide,
    CryptoOption,
    Currency,
    IndexInstrument,
    IndexPriceUpdate,
    InstrumentId,
    Money,
    OmsType,
    OrderSide,
    Price,
    Quantity,
    Symbol,
    TradeId,
    TradeTick,
    Venue,
)
from nautilus_trader.model import OptionKind as VenueOptionKind
from nautilus_trader.trading import Strategy

sys.path.insert(0, str(pathlib.Path(__file__).parent))

import service_rule_backtest as reference

from arb.core.decision import Action, StrategyParams, decide
from arb.core.types import DailyPrice, OptionContract, OptionKind, OptionQuote, Position

CACHE = pathlib.Path(__file__).parent / ".cache"
FIRST_DAY = dt.date(2023, 10, 20)
START_DAY = dt.date(2023, 11, 25)
END_DAY = dt.date(2026, 11, 24)

VENUE = Venue("DERIBIT")
BTC = Currency.from_str("BTC")
USD = Currency.from_str("USD")
# The engine looks the settlement price up under `<underlying>.<venue>`.
INDEX_ID = InstrumentId.from_str("BTC.DERIBIT")
FAMILY = "BTC-USD"

SEC = 1_000_000_000
HOUR = 3600 * SEC
DAY = 24 * HOUR
WINDOW_OPEN_HOUR = 9
DECISION_HOUR = 10
# Orders sent at the decision fill at the same timestamp; the mark must come after them.
MARK_DELAY = 60 * SEC
# A repriced tick must reach the venue after the window's prints and before the decision.
REPRICE_LEAD = 1
REPRICED_ID = "BS"
EXPIRY_HOUR = 8
SPOT_SAMPLE = 25

FEE_RATE = Decimal("0.0003")
STARTING_BTC = Decimal(1)
PRICE_TICK = "0.0001"
PRICE_PRECISION = 4
LOT = "0.1"
SIZE_PRECISION = 1
MULTIPLIER = "1"
# The cached prints have no size; a large one keeps the venue from filling partially.
PRINT_SIZE = Quantity.from_str("1000.0")

MA_WINDOW = 30
MIN_DAYS, MAX_DAYS, TARGET_DAYS = 8, 21, 14
MAX_SPREAD_RATIO = Decimal("0.25")
HISTORY_DAYS = 40


def ns(moment: dt.datetime) -> int:
    return int(moment.timestamp()) * SEC


def at_hour(day: dt.date, hour: int) -> int:
    return ns(dt.datetime.combine(day, dt.time(hour), dt.UTC))


@dataclass(slots=True)
class Market:
    instruments: list[CryptoOption] = field(default_factory=list)
    data: list[TradeTick | IndexPriceUpdate] = field(default_factory=list)
    spot: dict[dt.date, Decimal] = field(default_factory=dict)
    printed: dict[dt.date, list[InstrumentId]] = field(default_factory=dict)
    trade_ticks: int = 0
    repriced_ticks: int = 0
    index_updates: int = 0


def option(name: str, expiry: dt.date, strike: str, kind: str) -> CryptoOption:
    listed = at_hour(FIRST_DAY, 0)
    return CryptoOption(
        instrument_id=InstrumentId.from_str(f"{name}.{VENUE}"),
        raw_symbol=Symbol(name),
        underlying=BTC,
        quote_currency=USD,
        settlement_currency=BTC,
        is_inverse=True,
        option_kind=VenueOptionKind.PUT if kind == "P" else VenueOptionKind.CALL,
        strike_price=Price.from_str(strike),
        # The cache does not say when a contract was listed.
        activation_ns=listed,
        expiration_ns=at_hour(expiry, EXPIRY_HOUR),
        price_precision=PRICE_PRECISION,
        size_precision=SIZE_PRECISION,
        price_increment=Price.from_str(PRICE_TICK),
        size_increment=Quantity.from_str(LOT),
        ts_event=listed,
        ts_init=listed,
        multiplier=Quantity.from_str(MULTIPLIER),
        lot_size=Quantity.from_str(LOT),
        min_quantity=Quantity.from_str(LOT),
    )


def index_instrument() -> IndexInstrument:
    listed = at_hour(FIRST_DAY, 0)
    return IndexInstrument(
        instrument_id=INDEX_ID,
        raw_symbol=Symbol("BTC"),
        currency=USD,
        price_precision=2,
        size_precision=0,
        price_increment=Price.from_str("0.01"),
        size_increment=Quantity.from_str("1"),
        ts_event=listed,
        ts_init=listed,
    )


def index_update(value: float, ts: int) -> IndexPriceUpdate:
    return IndexPriceUpdate(INDEX_ID, Price.from_str(f"{value:.2f}"), ts, ts)


def trade_tick(instrument_id: InstrumentId, price: float, trade_id: str, ts: int) -> TradeTick:
    return TradeTick(
        instrument_id,
        Price.from_str(f"{price:.{PRICE_PRECISION}f}"),
        PRINT_SIZE,
        AggressorSide.NO_AGGRESSOR,
        TradeId(trade_id),
        ts,
        ts,
    )


def load_market() -> Market:
    market = Market()
    ids: dict[str, InstrumentId] = {}
    # Contracts the rule could be holding: once printed with a tenor it accepts, unexpired.
    holdable: dict[str, OptionContract] = {}
    priced = None
    day = FIRST_DAY
    while day <= END_DAY:
        path = CACHE / f"{day}.json"
        rows = json.loads(path.read_text()) if path.exists() else []
        if rows:
            market.spot[day] = Decimal(str(statistics.median(r[3] for r in rows[:SPOT_SAMPLE])))
        elif day - dt.timedelta(days=1) in market.spot:
            # A day with no cached trades reuses the previous day's spot, as the reference does.
            market.spot[day] = market.spot[day - dt.timedelta(days=1)]
        # A day with no cached trades is valued on the previous day's market, as the
        # reference does.
        priced = reference.load_day(day) or priced
        holdable = {n: c for n, c in holdable.items() if c.expiry.date() > day}
        printed: dict[InstrumentId, None] = {}
        last_index = None
        for i, (name, price, _iv, index, ts_ms) in enumerate(rows):
            _, code, strike, kind = name.split("-")
            expiry = dt.datetime.strptime(code, "%d%b%y").date()
            if expiry <= day or price <= 0:
                continue
            if name not in ids:
                instrument = option(name, expiry, strike, kind)
                market.instruments.append(instrument)
                ids[name] = instrument.id
            if MIN_DAYS <= (expiry - day).days <= MAX_DAYS and name not in holdable:
                holdable[name] = reference.contract_for(expiry, float(strike), kind == "P")
            ts = ts_ms * 1_000_000
            market.data.append(trade_tick(ids[name], price, f"{day:%y%m%d}-{i}", ts))
            market.trade_ticks += 1
            printed[ids[name]] = None
            if index != last_index:
                market.data.append(index_update(index, ts))
                market.index_updates += 1
                last_index = index
        market.printed[day] = list(printed)
        if priced and day >= START_DAY:
            spot, surface = priced[:2]
            ts = at_hour(day, DECISION_HOUR) - REPRICE_LEAD
            for name, contract in holdable.items():
                if ids[name] in printed:
                    continue
                # An inverse contract cannot be valued at a zero price, and the venue
                # quotes nothing below one tick.
                price = max(reference.value(spot, surface, contract, day), float(PRICE_TICK))
                trade_id = f"{REPRICED_ID}-{day:%y%m%d}-{market.repriced_ticks}"
                market.data.append(trade_tick(ids[name], price, trade_id, ts))
                market.repriced_ticks += 1
        day += dt.timedelta(days=1)

    hourly = CACHE / "hourly.json"
    if not hourly.exists():
        raise SystemExit(f"{hourly} is missing: run research/service_rule_backtest.py once")
    last = at_hour(END_DAY, DECISION_HOUR) + HOUR
    for ts_ms, opened, _high, _low in json.loads(hourly.read_text()):
        ts = ts_ms * 1_000_000
        in_window = (ts % DAY) // HOUR == WINDOW_OPEN_HOUR
        # Inside the window the prints carry the real index; the perpetual fills the rest.
        if ts <= last and not (in_window and market.printed.get(day_of(ts))):
            market.data.append(index_update(opened, ts))
            market.index_updates += 1
    return market


def day_of(ts: int) -> dt.date:
    return dt.datetime.fromtimestamp(ts // SEC, dt.UTC).date()


class SmaStrikeSeller(Strategy):
    # The framework builds strategies from a config object alone, so the collaborators
    # are keyword-only here and swallowed in `__new__`.
    def __new__(cls, *, market: Market, params: StrategyParams) -> SmaStrikeSeller:
        return super().__new__(cls)

    def __init__(self, *, market: Market, params: StrategyParams) -> None:
        super().__init__()
        self.market = market
        self.params = params
        self.contracts: dict[InstrumentId, OptionContract] = {}
        self.held: InstrumentId | None = None
        self.today = START_DAY
        self.pending: dict[str, object] = {}
        self.events: list[dict[str, object]] = []
        self.marks: list[tuple[dt.date, Decimal, str | None]] = []
        self.stats = dict(opened=0, breach=0, expired=0, skipped=0, unsettled=0, rejected=0)
        self.fills = dict(real=0, repriced=0, stale=0)
        self.mark_days = dict(real=0, repriced=0, stale=0)
        self.premium = Decimal(0)
        self.paid = Decimal(0)
        self.fees = Decimal(0)

    def on_start(self) -> None:
        # A timer first fires one interval after its start time.
        first = at_hour(START_DAY, DECISION_HOUR) - DAY
        self.clock.set_timer_ns("decide", DAY, first, None, self.on_decision_time)
        self.clock.set_timer_ns("mark", DAY, first + MARK_DELAY, None, self.on_mark_time)

    def on_decision_time(self, event: object) -> None:
        self.today = day_of(event.ts_event)
        self.step()

    def on_mark_time(self, event: object) -> None:
        source = self.price_source(self.held) if self.held is not None else None
        if source is not None:
            self.mark_days[source] += 1
        self.marks.append((day_of(event.ts_event), self.equity(marked=True), source))

    def price_source(self, instrument_id: InstrumentId) -> str:
        last = self.cache.trade(instrument_id)
        if last.ts_event < at_hour(self.today, WINDOW_OPEN_HOUR):
            return "stale"
        return "repriced" if str(last.trade_id).startswith(REPRICED_ID) else "real"

    def equity(self, marked: bool = False) -> Decimal:
        if marked:
            return self.portfolio.equity(VENUE)[BTC].as_decimal()
        return self.portfolio.account(VENUE).balance_total(BTC).as_decimal()

    def contract(self, instrument_id: InstrumentId) -> OptionContract:
        known = self.contracts.get(instrument_id)
        if known is None:
            inst = self.cache.instrument(instrument_id)
            known = OptionContract(
                instrument_id=str(instrument_id),
                family=FAMILY,
                kind=OptionKind.PUT if inst.option_kind == VenueOptionKind.PUT else OptionKind.CALL,
                strike=inst.strike_price.as_decimal(),
                expiry=dt.datetime.fromtimestamp(inst.expiration_ns // SEC, dt.UTC),
                multiplier=inst.multiplier.as_decimal(),
                lot_size=inst.lot_size.as_decimal(),
                min_quantity=inst.min_quantity.as_decimal(),
                price_tick=inst.price_increment.as_decimal(),
            )
            self.contracts[instrument_id] = known
        return known

    def quotes(self) -> list[OptionQuote]:
        out = []
        for instrument_id in self.market.printed.get(self.today, []):
            last = self.cache.trade(instrument_id)
            price = last.price.as_decimal()
            seen = dt.datetime.fromtimestamp(last.ts_event / SEC, dt.UTC)
            out.append(OptionQuote(self.contract(instrument_id), price, price, None, price, seen))
        return out

    def step(self) -> None:
        today = self.today
        history = [
            DailyPrice(day, self.market.spot[day])
            for i in range(HISTORY_DAYS, -1, -1)
            if (day := today - dt.timedelta(days=i)) in self.market.spot
        ]
        position = None
        if self.held is not None:
            position = Position(self.contract(self.held), self.portfolio.net_position(self.held))
        # Quotes only matter when flat; skipping them while holding saves the cache reads.
        quotes = self.quotes() if position is None else []
        equity = self.equity()
        d = decide(today, history, position, quotes, equity, self.params)
        if d.action is Action.SKIP:
            self.stats["skipped"] += 1
            return
        if d.action is Action.AWAIT_SETTLEMENT:
            # The engine should have settled at 08:00, two hours before this check.
            self.stats["unsettled"] += 1
            return
        if d.action is Action.HOLD or (d.action is Action.OPEN and today >= END_DAY):
            return
        instrument_id = InstrumentId.from_str(d.contract.instrument_id)
        instrument = self.cache.instrument(instrument_id)
        self.pending = dict(
            day=str(today),
            action=d.action.value,
            contract=d.contract.instrument_id,
            qty=float(d.contracts),
            spot=float(d.signal.price),
            sma=float(d.signal.moving_average),
            equity=float(equity),
            source=self.price_source(instrument_id),
        )
        # A market order: the simulated book is the contract's last tick on both sides,
        # so a limit at that tick would fill at the same price.
        self.submit_order(
            self.order_factory.market(
                instrument_id=instrument_id,
                order_side=OrderSide.SELL if d.action is Action.OPEN else OrderSide.BUY,
                quantity=instrument.make_qty(float(d.contracts)),
                reduce_only=d.action is Action.CLOSE,
            )
        )

    def on_order_filled(self, event: object) -> None:
        contract = self.contract(event.instrument_id)
        amount = event.last_px.as_decimal() * event.last_qty.as_decimal() * contract.multiplier
        if event.commission.currency == BTC:
            self.fees += event.commission.as_decimal()
        if event.order_side == OrderSide.SELL:
            self.premium += amount
            self.stats["opened"] += 1
            self.fills[self.pending["source"]] += 1
            self.held = event.instrument_id
            self.events.append({**self.pending, "px": float(event.last_px)})
            return
        self.paid += amount
        if str(event.client_order_id).startswith("EXPIRATION"):
            self.stats["expired"] += 1
            self.events.append(
                dict(
                    day=str(day_of(event.ts_event)),
                    action="EXPIRED",
                    contract=contract.instrument_id,
                    qty=float(event.last_qty),
                    px=float(event.last_px),
                )
            )
        else:
            self.stats["breach"] += 1
            self.fills[self.pending["source"]] += 1
            self.events.append({**self.pending, "px": float(event.last_px)})

    def on_position_closed(self, event: object) -> None:
        bought_back = not str(event.closing_order_id).startswith("EXPIRATION")
        self.held = None
        if bought_back:
            # Flat again on the same day: the rule looks for the next contract at once.
            self.step()

    def on_order_rejected(self, event: object) -> None:
        self.stats["rejected"] += 1

    def on_order_denied(self, event: object) -> None:
        self.stats["rejected"] += 1


def run(market: Market, leverage: Decimal) -> tuple[dict[str, object], list[dict[str, object]]]:
    engine = BacktestEngine(
        BacktestEngineConfig(
            run_analysis=False,
            # The cache preallocates its tick history per instrument (10,000 by default,
            # about 1.4 MB each); only the last print of a contract is ever read.
            cache=CacheConfig(tick_capacity=1),
            logging=LoggerConfig(stdout_level=LogLevel.ERROR, is_colored=False),
        )
    )
    engine.add_venue(
        venue=VENUE,
        oms_type=OmsType.NETTING,
        account_type=AccountType.MARGIN,
        starting_balances=[Money.from_str(f"{STARTING_BTC} BTC")],
        fee_model=CappedOptionFeeModel(FEE_RATE, FEE_RATE),
    )
    engine.add_instrument(index_instrument())
    for instrument in market.instruments:
        engine.add_instrument(instrument)
    engine.add_data(market.data)
    params = StrategyParams(MA_WINDOW, MIN_DAYS, MAX_DAYS, TARGET_DAYS, leverage, MAX_SPREAD_RATIO)
    strategy = SmaStrikeSeller(market=market, params=params)
    engine.add_strategy(strategy)
    engine.run()

    peak, max_dd = STARTING_BTC, Decimal(0)
    for _day, mark, _source in strategy.marks:
        peak = max(peak, mark)
        max_dd = min(max_dd, mark / peak - 1)
    final = strategy.marks[-1][1]
    years = (END_DAY - START_DAY).days / 365
    result = {
        "leverage": f"{leverage.normalize()}x",
        "cagr%": round((float(final / STARTING_BTC) ** (1 / years) - 1) * 100, 1),
        "maxdd%": round(float(max_dd) * 100, 1),
        "pnl": round(float(final - STARTING_BTC), 3),
        **strategy.stats,
        **{f"fill_{k}": v for k, v in strategy.fills.items()},
        **{f"mark_{k}": v for k, v in strategy.mark_days.items()},
        "premium": round(float(strategy.premium), 3),
        "paid": round(float(strategy.paid), 3),
        "fees": round(float(strategy.fees), 3),
    }
    events = [
        *strategy.events,
        *({"day": str(d), "mark": float(m), "source": s} for d, m, s in strategy.marks),
    ]
    engine.dispose()
    return result, events


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("leverage", nargs="*", default=["1"], help="one run per value")
    parser.add_argument("--events", help="write fills and daily marks to <path>.<leverage>.json")
    args = parser.parse_args()

    started = time.perf_counter()
    market = load_market()
    loaded = time.perf_counter()
    print(
        f"{START_DAY} -> {END_DAY}: {len(market.instruments)} contracts, "
        f"{market.trade_ticks} trade ticks, {market.repriced_ticks} repriced ticks, "
        f"{market.index_updates} index updates "
        f"(loaded in {loaded - started:.1f}s)"
    )
    results = []
    for value in args.leverage:
        result, events = run(market, Decimal(value))
        results.append(result)
        if args.events:
            pathlib.Path(f"{args.events}.{value}.json").write_text(json.dumps(events, indent=0))
    columns = list(results[0])
    print(" ".join(f"{c:>13}" for c in columns))
    for result in results:
        print(" ".join(f"{result[c]!s:>13}" for c in columns))
    print(f"engine runs: {time.perf_counter() - loaded:.1f}s")


if __name__ == "__main__":
    main()
