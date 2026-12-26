// Says when to buy a BTC option on a turn of the trend. It never trades.
//
// Once a day, on the price at 09:00 UTC: the 6-day average crosses the 60-day one, and volatility is
// low against its own last year. Then the option of about 14 days and a delta near 0.40, a call on
// the way up and a put on the way down, held to expiry. The figures are the ones the rule was tested
// with over past years, which is why the owner cannot change them here.
import Decimal from "decimal.js";
import type { Context } from "sunshine";

const COIN = "BTC";
const FAMILY = "BTC-USD";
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
const PAGES = 15;
const DVOL = "https://www.deribit.com/api/v2/public/get_volatility_index_data";
/** Deribit gives no more hours than this at once. */
const DVOL_HOURS = 1000;

type Row = Record<string, any>;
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
  delta: number;
  ask: Decimal;
  unit: Decimal;
  lot: Decimal;
  least: Decimal;
}

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const back = (day: string, days: number): string => dayOf(Date.parse(day) - days * DAY);
const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const percent = (share: number, digits = 0): string => `${(share * 100).toFixed(digits)}%`;
const spoken = (day: string): string => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;
/** The day in an option's name. */
const expiryOf = (instrument: string): string =>
  `20${instrument.split("-")[2]!.replace(/(..)(..)(..)/, "$1-$2-$3")}`;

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
export function choose(quotes: Quote[], right: Right): Quote | null {
  const off = (q: Quote): number => Math.abs(q.days - TARGET_DAYS);
  const far = (q: Quote): Decimal => new Decimal(q.delta).abs().minus(TARGET_DELTA).abs();
  const usable = quotes.filter(
    (q) => q.right === right && q.ask.gt(0) && q.days >= MIN_DAYS && q.days <= MAX_DAYS,
  );
  return (
    usable.sort(
      (a, b) => off(a) - off(b) || a.days - b.days || far(a).cmp(far(b)) || a.strike - b.strike,
    )[0] ?? null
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
      if (!this.prices(ctx, day) || !this.volatilities(ctx, day)) return;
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
    const past = days.map((d) => memory.volatilities[d]).filter((v) => typeof v === "number");
    if (past.length < LEAST_RANK_DAYS)
      throw new Error(`volatility of ${past.length} of ${RANK_DAYS} days`);
    const prices = Array.from(
      { length: HISTORY_DAYS },
      (_, i) => memory.prices[back(day, HISTORY_DAYS - 1 - i)] as number,
    );
    const signal = judge(prices, past, memory.volatilities[day]);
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
    const quote = choose(this.quotes(ctx, day), right);
    if (quote === null) {
      tell(
        `想买${kind}期权，但没有合适的合约`,
        `${MIN_DAYS} 到 ${MAX_DAYS} 天后到期的合约里没有带卖价和 Delta 的，这次跳过。`,
      );
      return {};
    }
    const each = quote.ask.mul(quote.unit);
    const dollars = each.mul(price);
    const equity = this.equity(ctx);
    const budget = equity?.mul(ctx.params.budget).div(100);
    const lots = budget?.div(each).div(quote.lot).floor().mul(quote.lot);
    const count = lots?.gte(quote.least) ? lots : new Decimal(0);
    const size =
      equity === null
        ? "没取到账户权益"
        : `${count.toFixed()} 张，约 ${count.mul(each).toFixed()} ${COIN}`;
    const thousand = new Decimal(1000).div(dollars).floor().toFixed();
    const shown = {
      contract: quote.instrument,
      delta: Math.abs(quote.delta).toFixed(2),
      ask: `${quote.ask.toFixed()} ${COIN}`,
      cost: `${each.toFixed()} ${COIN}，约 ${dollars.toFixed(2)} U`,
      size,
    };
    tell(
      `建议买入${kind}期权`,
      `合约 ${shown.contract}，Delta ${shown.delta}，${quote.days} 天后到期。\n` +
        `卖一价 ${shown.ask}，每张 ${shown.cost}。\n` +
        (equity === null
          ? ""
          : `按账户 ${equity.toFixed(4)} ${COIN} 的 ${ctx.params.budget}%：${size}。\n`) +
        `每 1,000 U 预算约 ${thousand} 张。\n` +
        "买入后一直拿到到期，中途不加仓、不止损。亏损最多是付出的权利金。",
    );
    return shown;
  }

  // What it reads.

  get(ctx: Context, path: string, query: Record<string, unknown>): Row[] {
    const answer = ctx.read(path, query);
    if (String(answer.code) !== "0") throw new Error(`${path}: OKX ${answer.code} ${answer.msg}`);
    return answer.data;
  }

  /** The index at 09:00 UTC by day; false while there is more to read in the next call. */
  prices(ctx: Context, day: string): boolean {
    const days = Array.from({ length: HISTORY_DAYS }, (_, i) => back(day, i));
    const have = this.kept(ctx, "prices", days);
    for (let page = 0; page < PAGES; page++) {
      const next = days.find((d) => !(d in have));
      if (next === undefined) return true;
      const rows = this.get(ctx, "/api/v5/market/history-index-candles", {
        ...{ instId: FAMILY, bar: "1H", limit: 100 },
        after: Date.parse(next) + PRICE_AT + 1,
      }) as unknown as string[][];
      for (const [at, open] of rows)
        if (Number(at) % DAY === PRICE_AT) have[dayOf(Number(at))] = Number(open);
      if (!(next in have)) throw new Error(`no price of ${next}`);
    }
    return days.every((d) => d in have);
  }

  /** Deribit's index at 09:00 UTC by day, as OKX publishes no past volatility. */
  volatilities(ctx: Context, day: string): boolean {
    const days = Array.from({ length: RANK_DAYS + 1 }, (_, i) => back(day, i));
    const have = this.kept(ctx, "volatilities", days);
    for (let page = 0; page < PAGES; page++) {
      const next = days.find((d) => !(d in have));
      if (next === undefined) return true;
      const end = Date.parse(next) + PRICE_AT;
      const start = end - (DVOL_HOURS - 1) * HOUR;
      const answer = ctx.read(DVOL, {
        ...{ currency: COIN, resolution: "3600" },
        ...{ start_timestamp: `${start}`, end_timestamp: `${end}` },
      });
      for (const [at, open] of answer.result.data as number[][])
        if (at! % DAY === PRICE_AT) have[dayOf(at!)] = open! / 100;
      if (!(day in have)) throw new Error(`no volatility of ${day}`);
      // A day it does not have is not asked for again.
      for (const d of days) if (Date.parse(d) + PRICE_AT >= start) have[d] ??= null;
    }
    return days.every((d) => d in have);
  }

  /** What memory holds of these days, and of no other. */
  kept(ctx: Context, name: string, days: string[]): Record<string, number | null> {
    const wanted = new Set(days);
    const have = Object.entries<number | null>(ctx.memory[name] ?? {});
    return (ctx.memory[name] = Object.fromEntries(have.filter(([d]) => wanted.has(d))));
  }

  quotes(ctx: Context, day: string): Quote[] {
    const family = { instFamily: FAMILY };
    const options = { instType: "OPTION", ...family };
    const by = (rows: Row[]): Map<string, Row> => new Map(rows.map((r) => [r.instId, r]));
    const tickers = by(this.get(ctx, "/api/v5/market/tickers", options));
    const greeks = by(this.get(ctx, "/api/v5/public/opt-summary", family));
    return this.get(ctx, "/api/v5/public/instruments", options).flatMap((r) => {
      const ask = tickers.get(r.instId)?.askPx;
      const delta = greeks.get(r.instId)?.deltaBS;
      if (r.state !== "live" || r.settleCcy !== COIN || !ask || !delta) return [];
      return {
        ...{ instrument: r.instId, right: r.optType, strike: Number(r.stk), delta: Number(delta) },
        days: (Date.parse(expiryOf(r.instId)) - Date.parse(day)) / DAY,
        ask: new Decimal(ask),
        unit: new Decimal(r.ctVal).mul(r.ctMult),
        ...{ lot: new Decimal(r.lotSz), least: new Decimal(r.minSz) },
      };
    });
  }

  /** Null when it cannot be read: the advice stands without it. */
  equity(ctx: Context): Decimal | null {
    try {
      const rows = this.get(ctx, "/api/v5/account/balance", { ccy: COIN });
      const own = rows[0]?.details.find((d: Row) => d.ccy === COIN);
      return own?.eq ? new Decimal(own.eq) : null;
    } catch (e) {
      ctx.log(`equity: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}
