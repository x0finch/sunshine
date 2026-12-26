// Says when to buy a BTC option on a turn of the trend. It never trades.
//
// Once a day, on the price at 09:00 UTC: the 6-day average crosses the 60-day one, and volatility is
// low against its own last year. Then the option of about 14 days and a delta near 0.40, a call on
// the way up and a put on the way down, held to expiry. The figures are the ones the rule was tested
// with over past years, which is why the owner cannot change them here.
import Decimal from "decimal.js";
import type { Context } from "sunshine";

const COIN = "BTC";
const FAST_DAYS = 6;
const SLOW_DAYS = 60;
/** By then the slow average has forgotten where it started. */
const HISTORY_DAYS = 250;
const RANK_DAYS = 365;
const LEAST_RANK_DAYS = RANK_DAYS * 0.8;
const MAX_RANK = 0.38;
const [MIN_DAYS, TARGET_DAYS, MAX_DAYS] = [8, 14, 21];
const TARGET_DELTA = 0.4;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PRICE_AT = 9 * HOUR;
const CHECK_AT = PRICE_AT + 5 * MINUTE;
const RETRY = 5 * MINUTE;
const GIVE_UP = 45 * MINUTE;
/** Later than this the price has moved on from the one the rule was tested with. */
const TOO_LATE = 6 * HOUR;
const DERIBIT = "https://www.deribit.com/api/v2/public";
/** Deribit gives no more hours than this at once. */
const PRICE_HOURS = 5000;
const DVOL_HOURS = 1000;

type Right = "C" | "P";
interface Signal {
  verdict: "stayed" | "turned" | "turned_dear";
  right: Right;
  price: number;
  fast: number;
  slow: number;
  volatility: number;
  rank: number;
}
export interface Quote {
  instrument: string;
  right: Right;
  strike: number;
  days: number;
  /** In coin, for one coin. */
  ask: Decimal;
  /** Coins in one contract, and the fewest contracts it sells. */
  unit: Decimal;
  least: Decimal;
}
interface Instrument {
  instrument_name: string;
  option_type: "call" | "put";
  settlement_currency: string;
  is_active: boolean;
  strike: number;
  expiration_timestamp: number;
  contract_size: number;
  min_trade_amount: number;
}

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const back = (day: string, days: number): string => dayOf(Date.parse(day) - days * DAY);
const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const percent = (share: number, digits = 0): string => `${(share * 100).toFixed(digits)}%`;
const spoken = (day: string): string => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;

function averages(values: number[], days: number): [before: number, now: number] {
  const alpha = 2 / (days + 1);
  let [before, now] = [values[0]!, values[0]!];
  for (const value of values.slice(1)) [before, now] = [now, alpha * value + (1 - alpha) * now];
  return [before, now];
}

/** What the rule says of a day; `prices` end with it, `past` are the volatilities before it. */
export function judge(prices: number[], past: number[], volatility: number): Signal {
  const [fastBefore, fast] = averages(prices, FAST_DAYS);
  const [slowBefore, slow] = averages(prices, SLOW_DAYS);
  const up = fast > slow;
  const rank = past.filter((v) => v < volatility).length / past.length;
  const turned = up !== fastBefore > slowBefore;
  return {
    verdict: !turned ? "stayed" : rank < MAX_RANK ? "turned" : "turned_dear",
    ...{ right: up ? "C" : "P", price: prices.at(-1)!, fast, slow, volatility, rank },
  };
}

/** The offered option nearest the wanted expiry, then the wanted delta. */
export function choose(
  quotes: Quote[],
  right: Right,
  deltaOf: (instrument: string) => number | null,
): (Quote & { delta: number }) | null {
  const off = (q: Quote): number => Math.abs(q.days - TARGET_DAYS);
  const usable = quotes
    .filter((q) => q.right === right && q.days >= MIN_DAYS && q.days <= MAX_DAYS)
    .sort((a, b) => off(a) - off(b) || a.days - b.days || a.strike - b.strike);
  const far = (delta: number): Decimal => new Decimal(delta).abs().minus(TARGET_DELTA).abs();
  return (
    usable
      .filter((q) => q.days === usable[0]!.days)
      .flatMap((q) => {
        const delta = deltaOf(q.instrument);
        return delta === null ? [] : { ...q, delta };
      })
      .sort((a, b) => far(a.delta).cmp(far(b.delta)) || a.strike - b.strike)[0] ?? null
  );
}

export class Strategy {
  tick(ctx: Context): void {
    const { memory } = ctx;
    const now = ctx.now.getTime();
    // The day of the last check that was due.
    const day = dayOf(now - CHECK_AT);
    const late = now - Date.parse(day) - CHECK_AT;
    if (memory.done === day || now < (memory.retry_at ?? 0)) return;
    try {
      this.decide(ctx, day, late <= TOO_LATE);
      memory.done = day;
      delete memory.retry_at;
    } catch (e) {
      ctx.log(`${day}: ${e instanceof Error ? e.message : String(e)}`);
      memory.retry_at = now + RETRY;
      if (late < GIVE_UP) return;
      ctx.move("gave_up");
      if (late > TOO_LATE) return;
      memory.done = day;
      ctx.notify("今天没算出来", "数据没取到，今天不给结论，明天照常检查。");
    }
  }

  /** `tell`: whether there is still time to act on it; the page shows it either way. */
  decide(ctx: Context, day: string, tell: boolean): void {
    const { memory } = ctx;
    const days = Array.from({ length: RANK_DAYS }, (_, i) => back(day, i + 1));
    const volatilities = this.volatilities(ctx, day);
    const past = days.map((d) => volatilities[d]).filter((v) => v !== null && v !== undefined);
    if (past.length < LEAST_RANK_DAYS)
      throw new Error(`volatility of ${past.length} of ${RANK_DAYS} days`);
    const signal = judge(this.prices(ctx, day), past, volatilities[day]!);
    const advice = signal.verdict !== "stayed" && tell ? this.advise(ctx, day, signal) : {};
    const { fast, slow, rank, volatility, price } = signal;
    const cheap = rank < MAX_RANK;
    ctx.move(signal.verdict);
    ctx.report({
      ...{ contract: "", delta: "", ask: "", cost: "", size: "", ...advice },
      ...{ day: spoken(day), last: memory.last ?? "还没有" },
      waiting: `均线${fast > slow ? "下穿" : "上穿"}${cheap ? "" : "，并且期权变便宜"}`,
      ...{ price: `$${whole(price)}`, fast: `$${whole(fast)}`, slow: `$${whole(slow)}` },
      ...{ volatility: percent(volatility, 1), rank: `${percent(rank)} 的日子` },
      cheap: cheap ? "够便宜" : "偏贵",
    });
    ctx.log(`${day}: ${JSON.stringify(signal)}`);
  }

  /** Tells the owner, and returns what the page shows of the option to buy. */
  advise(ctx: Context, day: string, signal: Signal): Record<string, string> {
    const { right, verdict, fast, slow, price, volatility, rank } = signal;
    const call = right === "C";
    const why =
      `趋势${call ? "向上" : "向下"}：${FAST_DAYS} 日均线 ${whole(fast)} ${call ? "上穿" : "下穿"} ` +
      `${SLOW_DAYS} 日均线 ${whole(slow)}，现价 ${whole(price)}。\n` +
      `波动率 ${percent(volatility, 1)}，比过去一年里 ${percent(rank)} 的日子高，` +
      `低于 ${percent(MAX_RANK)} 才买。\n`;
    const tell = (what: string, more: string): void => {
      ctx.memory.last = `${spoken(day)} ${what}`;
      ctx.notify(what, why + more);
    };
    if (verdict === "turned_dear") {
      tell("趋势掉头但期权偏贵，这次不买", "按规则跳过，等下一次掉头。");
      return {};
    }
    const kind = call ? "看涨" : "看跌";
    const quote = choose(
      this.quotes(ctx, day),
      right,
      (instrument) =>
        this.ask(ctx, "ticker", { instrument_name: instrument }).greeks?.delta ?? null,
    );
    if (quote === null) {
      tell(
        `想买${kind}期权，但没有合适的合约`,
        `${MIN_DAYS} 到 ${MAX_DAYS} 天后到期的合约里没有带卖价和 Delta 的，这次跳过。`,
      );
      return {};
    }
    const each = quote.ask.mul(quote.unit);
    const dollars = each.mul(price);
    const count = new Decimal(1000).div(dollars).div(quote.least).floor().mul(quote.least);
    const least = quote.least.toFixed();
    const shown = {
      contract: quote.instrument,
      delta: Math.abs(quote.delta).toFixed(2),
      ask: `${quote.ask.toFixed()} ${COIN}`,
      cost: `${each.toFixed()} ${COIN}，约 ${dollars.toFixed(2)} U`,
      size: count.gt(0) ? `${count.toFixed()} 张` : `不够最少的 ${least} 张`,
    };
    tell(
      `建议买入${kind}期权`,
      `Deribit 合约 ${shown.contract}，Delta ${shown.delta}，${quote.days} 天后到期。\n` +
        `卖一价 ${shown.ask}，每张 ${shown.cost}，最少买 ${least} 张。\n` +
        `每 1,000 U 能买：${shown.size}。\n` +
        "买入后一直拿到到期，中途不加仓、不止损。亏损最多是付出的权利金。",
    );
    return shown;
  }

  // What it reads.

  ask(ctx: Context, what: string, query: Record<string, unknown>): any {
    const answer = ctx.read(`${DERIBIT}/${what}`, query);
    if (answer.result === undefined)
      throw new Error(`${what}: Deribit ${answer.error?.code} ${answer.error?.message}`);
    return answer.result;
  }

  /** The price at 09:00 UTC of each day up to this one, the oldest first. */
  prices(ctx: Context, day: string): number[] {
    const days = Array.from({ length: HISTORY_DAYS }, (_, i) => back(day, HISTORY_DAYS - 1 - i));
    const oldest = Date.parse(days[0]!) + PRICE_AT;
    const found = new Map<string, number>();
    for (let end = Date.parse(day) + PRICE_AT; end >= oldest; end -= PRICE_HOURS * HOUR) {
      const { ticks, open } = this.ask(ctx, "get_tradingview_chart_data", {
        ...{ instrument_name: `${COIN}-PERPETUAL`, resolution: "60" },
        start_timestamp: `${Math.max(oldest, end - (PRICE_HOURS - 1) * HOUR)}`,
        end_timestamp: `${end}`,
      }) as { ticks: number[]; open: number[] };
      for (const [i, at] of ticks.entries())
        if (at % DAY === PRICE_AT) found.set(dayOf(at), open[i]!);
    }
    return days.map((d) => {
      const price = found.get(d);
      if (price === undefined) throw new Error(`no price of ${d}`);
      return price;
    });
  }

  /** The volatility index at 09:00 UTC by day, kept in memory; only what is missing is read. */
  volatilities(ctx: Context, day: string): Record<string, number | null> {
    const days = Array.from({ length: RANK_DAYS + 1 }, (_, i) => back(day, i));
    const kept: Record<string, number | null> = ctx.memory.volatilities ?? {};
    const have = Object.fromEntries(days.filter((d) => d in kept).map((d) => [d, kept[d]!]));
    for (;;) {
      const next = days.find((d) => !(d in have));
      if (next === undefined) break;
      const end = Date.parse(next) + PRICE_AT;
      const start = end - (DVOL_HOURS - 1) * HOUR;
      const answer = this.ask(ctx, "get_volatility_index_data", {
        ...{ currency: COIN, resolution: "3600" },
        ...{ start_timestamp: `${start}`, end_timestamp: `${end}` },
      });
      for (const [at, open] of answer.data as number[][])
        if (at! % DAY === PRICE_AT) have[dayOf(at!)] = open! / 100;
      if (!(day in have)) throw new Error(`no volatility of ${day}`);
      // A day it does not have is not asked for again.
      for (const d of days) if (Date.parse(d) + PRICE_AT >= start) have[d] ??= null as never;
    }
    return (ctx.memory.volatilities = have);
  }

  /** Every option on offer. */
  quotes(ctx: Context, day: string): Quote[] {
    const options = { currency: COIN, kind: "option" };
    const books: { instrument_name: string; ask_price: number | null }[] = this.ask(
      ctx,
      "get_book_summary_by_currency",
      options,
    );
    const asks = new Map(books.map((b) => [b.instrument_name, b.ask_price]));
    const listed: Instrument[] = this.ask(ctx, "get_instruments", { ...options, expired: false });
    return listed.flatMap((i) => {
      const ask = asks.get(i.instrument_name);
      if (!i.is_active || i.settlement_currency !== COIN || !ask) return [];
      return {
        ...{ instrument: i.instrument_name, right: i.option_type === "call" ? "C" : "P" },
        ...{ strike: i.strike, ask: new Decimal(ask) },
        days: (Date.parse(dayOf(i.expiration_timestamp)) - Date.parse(day)) / DAY,
        ...{ unit: new Decimal(i.contract_size), least: new Decimal(i.min_trade_amount) },
      };
    });
  }
}
