// Says when a collar costs a holder of BTC little upside, and lists those that cost nothing: buy a
// put, sell a call that pays for it. It never trades.
//
// The rule does not call a top. It marks the days on which the price sits near its highest while the
// rise has slowed. Its figures are the ones it was tested with over past years, which is why the
// owner cannot change them here.
import Decimal from "decimal.js";
import type { Context } from "sunshine";

const COIN = "BTC";
const HIGH_DAYS = 1460;
const RISE_DAYS = 30;
const NEAR_HIGH = 0.03;
const MAX_RISE = 0.1;
const [MIN_DAYS, MAX_DAYS] = [45, 120];
/** How far below the price the put may sit, one offer for each and expiry. */
const FLOORS = [0.05, 0.1, 0.15, 0.2, 0.25];
/** A listed strike this far from a wanted floor still counts as that floor. */
const SLACK = 0.03;
/** A signal lasts for days, and is told once in so many. */
const REPEAT_DAYS = 14;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CHECK_AT = 9 * HOUR + 7 * MINUTE;
const RETRY = 5 * MINUTE;
const GIVE_UP = 45 * MINUTE;
const TOO_LATE = 6 * HOUR;
const DERIBIT = "https://www.deribit.com/api/v2/public";
/** Deribit gives no more hours than this at once. */
const HOURS = 5000;
const MOOD = "https://api.alternative.me/fng/";
const MOODS: Record<string, string> = {
  "Extreme Fear": "极度恐惧",
  Fear: "恐惧",
  Neutral: "中性",
  Greed: "贪婪",
  "Extreme Greed": "极度贪婪",
};

export type Closes = Record<string, number | null>;
interface Instrument {
  instrument_name: string;
  option_type: "call" | "put";
  settlement_currency: string;
  is_active: boolean;
  strike: number;
  expiration_timestamp: number;
  contract_size: number;
}
interface Reading {
  high: number;
  /** Negative: how far the price is below the high. */
  fromHigh: number;
  rise: number;
  fired: boolean;
}
export interface Quote {
  instrument: string;
  right: "C" | "P";
  strike: number;
  /** The day it ends on. */
  expiry: string;
  bid: Decimal | null;
  ask: Decimal | null;
  unit: Decimal;
}
interface Looked {
  reading: Reading;
  price: number;
  mood: string;
  found: Collar[];
}
interface Collar {
  put: Quote;
  call: Quote;
  /** In coin, for each coin protected. */
  credit: Decimal;
}

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
const back = (day: string, days: number): string => dayOf(Date.parse(day) - days * DAY);
const between = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / DAY;
const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const signed = (share: number, digits: number): string =>
  `${share < 0 ? "" : "+"}${(share * 100).toFixed(digits)}%`;
const spoken = (day: string): string => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;

/** Where the price stands against its high and its own recent rise. */
export function read(closes: Closes, price: number, today: string): Reading {
  const past = Object.entries(closes)
    .filter((e): e is [string, number] => e[1] !== null && e[0] < today)
    .filter(([day]) => day >= back(today, HIGH_DAYS))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const earlier = past.filter(([day]) => day <= back(today, RISE_DAYS)).at(-1);
  if (!earlier || between(past.at(-1)![0], today) > 2)
    throw new Error("daily prices do not reach back far enough or stop early");
  if (between(past[0]![0], today) < HIGH_DAYS / 2)
    throw new Error("too little history to call anything a high");
  const high = Math.max(price, ...past.map(([, close]) => close));
  const fromHigh = price / high - 1;
  const rise = price / earlier[1] - 1;
  return { high, fromHigh, rise, fired: fromHigh >= -NEAR_HIGH && rise < MAX_RISE };
}

/** Every collar that costs nothing: for each expiry and floor the put nearest that floor, with the
 * highest call whose bid pays for the put's offer. */
export function offers(quotes: Quote[], price: number, today: string): Collar[] {
  const found = new Map<string, Collar>();
  const expiries = [...new Set(quotes.map((q) => q.expiry))]
    .filter((e) => between(today, e) >= MIN_DAYS && between(today, e) <= MAX_DAYS)
    .sort();
  for (const expiry of expiries) {
    const listed = quotes.filter((q) => q.expiry === expiry).sort((a, b) => a.strike - b.strike);
    const puts = listed.filter((q) => q.right === "P" && q.ask && q.strike < price);
    const calls = listed.filter((q) => q.right === "C" && q.bid && q.strike > price).reverse();
    for (const floor of FLOORS) {
      const wanted = price * (1 - floor);
      const off = (q: Quote): number => Math.abs(q.strike - wanted);
      const put = puts.filter((q) => off(q) / price <= SLACK).sort((a, b) => off(a) - off(b))[0];
      const call = put && calls.find((q) => q.bid!.gte(put.ask!));
      if (call)
        found.set(`${put.instrument} ${call.instrument}`, {
          ...{ put, call, credit: call.bid!.minus(put.ask!) },
        });
    }
  }
  return [...found.values()].sort((a, b) =>
    a.put.expiry === b.put.expiry
      ? b.put.strike - a.put.strike
      : a.put.expiry < b.put.expiry
        ? -1
        : 1,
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
      const looked = this.look(ctx);
      memory.done = day;
      delete memory.retry_at;
      const due = !memory.told || between(memory.told, day) >= REPEAT_DAYS;
      if (looked.reading.fired && due && late <= TOO_LATE) this.tell(ctx, day, looked);
    } catch (e) {
      ctx.log(`${day}: ${e instanceof Error ? e.message : String(e)}`);
      memory.retry_at = now + RETRY;
      if (late < GIVE_UP) return;
      ctx.move("gave_up");
      if (late > TOO_LATE) return;
      memory.done = day;
      ctx.notify("今天没算出来", "数据没取到，明天照常检查。");
    }
  }

  command(ctx: Context, name: string): void {
    if (name !== "offers") return;
    try {
      this.look(ctx);
    } catch (e) {
      ctx.log(e instanceof Error ? e.message : String(e));
      ctx.notify("领口方案没算出来", "行情数据暂时取不到，请稍后再点。");
    }
  }

  /** Reads everything afresh and puts it on the page. */
  look(ctx: Context): Looked {
    const today = dayOf(ctx.now.getTime());
    const closes = this.closes(ctx, today);
    const now = ctx.now.getTime();
    const price = this.hours(ctx, now - 2 * HOUR, now).at(-1)?.close;
    if (price === undefined) throw new Error("no price of now");
    const reading = read(closes, price, today);
    const mood = this.mood(ctx);
    const found = offers(this.quotes(ctx), price, today);
    ctx.move(reading.fired ? "fired" : "calmed");
    ctx.report({
      day: `${spoken(today)} ${ctx.now.toISOString().slice(11, 16)} UTC`,
      ...{ price: `$${whole(price)}`, mood },
      ...{ from_high: signed(reading.fromHigh, 1), rise: signed(reading.rise, 1) },
      last: ctx.memory.told ? spoken(ctx.memory.told) : "还没有",
      count: found.length,
      offers: found.map(({ put, call, credit }) => [
        spoken(put.expiry),
        `${whole(put.strike)}（${signed(put.strike / price - 1, 0)}）`,
        `${whole(call.strike)}（${signed(call.strike / price - 1, 0)}）`,
        put.ask!.toFixed(),
        call.bid!.toFixed(),
        `${credit.toFixed()} ${COIN}`,
      ]),
      how: found.length
        ? `每持有 1 ${COIN}：买看跌保底、卖看涨封顶，两边各 ${new Decimal(1).div(found[0]!.put.unit).toFixed()} 张。` +
          "净收按读取时的盘口算，下单前以实际盘口为准。保底越近，封顶也越近。只给一部分币做，其余留着吃上涨。"
        : "",
    });
    ctx.log(`${today}: ${JSON.stringify({ price, ...reading, offers: found.length })}`);
    return { reading, price, mood, found };
  }

  tell(ctx: Context, day: string, { reading, price, mood, found }: Looked): void {
    ctx.memory.told = day;
    ctx.report({ last: spoken(day) });
    ctx.notify(
      "价格在高位停住了，可以看看领口",
      `${COIN} ${whole(price)}，离 4 年高点 ${whole(reading.high)} 有 ${signed(reading.fromHigh, 1)}，` +
        `近 ${RISE_DAYS} 天 ${signed(reading.rise, 1)}，贪婪指数 ${mood}。\n` +
        "这不是见顶信号，只表示现在买保险不花钱、被封顶的风险相对小。\n" +
        (found.length
          ? `此刻有 ${found.length} 个不花钱的领口，都在它的页面上。`
          : "此刻没有不花钱的领口：卖看涨收的钱不够付看跌。") +
        "\n2020 年至今信号响过 7 次：2 次是大顶，5 次不是；3 个大顶漏过 1 个。",
    );
  }

  // What it reads.

  ask(ctx: Context, what: string, query: Record<string, unknown>): any {
    const answer = ctx.read(`${DERIBIT}/${what}`, query);
    if (answer.result === undefined)
      throw new Error(`${what}: Deribit ${answer.error?.code} ${answer.error?.message}`);
    return answer.result;
  }

  hours(ctx: Context, start: number, end: number): { at: number; close: number }[] {
    const { ticks, close } = this.ask(ctx, "get_tradingview_chart_data", {
      ...{ instrument_name: `${COIN}-PERPETUAL`, resolution: "60" },
      ...{ start_timestamp: `${start}`, end_timestamp: `${end}` },
    }) as { ticks: number[]; close: number[] };
    return ticks.map((at, i) => ({ at, close: close[i]! }));
  }

  /** The price at the end of each day, kept in memory; only what is missing is read. */
  closes(ctx: Context, today: string): Closes {
    const days = Array.from({ length: HIGH_DAYS }, (_, i) => back(today, i + 1));
    const kept: Closes = ctx.memory.closes ?? {};
    const have: Closes = Object.fromEntries(
      days.filter((d) => d in kept).map((d) => [d, kept[d]!]),
    );
    for (;;) {
      const next = days.find((d) => !(d in have));
      if (next === undefined) break;
      const end = Date.parse(next) + 23 * HOUR;
      const start = end - (HOURS - 1) * HOUR;
      for (const { at, close } of this.hours(ctx, start, end))
        if (at % DAY === 23 * HOUR) have[dayOf(at)] = close;
      if (!(days[0]! in have)) throw new Error(`no close of ${days[0]}`);
      // A day it does not have is not asked for again.
      for (const d of days) if (Date.parse(d) + 23 * HOUR >= start) have[d] ??= null;
    }
    return (ctx.memory.closes = have);
  }

  quotes(ctx: Context): Quote[] {
    const options = { currency: COIN, kind: "option" };
    const summaries: { instrument_name: string; bid_price: number; ask_price: number }[] = this.ask(
      ctx,
      "get_book_summary_by_currency",
      options,
    );
    const books = new Map(summaries.map((b) => [b.instrument_name, b]));
    const listed: Instrument[] = this.ask(ctx, "get_instruments", { ...options, expired: false });
    const price = (given: number | null | undefined): Decimal | null =>
      given ? new Decimal(given) : null;
    return listed
      .filter((i) => i.is_active && i.settlement_currency === COIN)
      .map((i) => ({
        ...{ instrument: i.instrument_name, right: i.option_type === "call" ? "C" : "P" },
        ...{ strike: i.strike, expiry: dayOf(i.expiration_timestamp) },
        bid: price(books.get(i.instrument_name)?.bid_price),
        ask: price(books.get(i.instrument_name)?.ask_price),
        unit: new Decimal(i.contract_size),
      }));
  }

  /** Shown beside the rule and never part of it, so that it may fail. */
  mood(ctx: Context): string {
    try {
      const [today] = ctx.read(MOOD, { limit: "1" }).data;
      return `${today.value}，${MOODS[today.value_classification] ?? today.value_classification}`;
    } catch (e) {
      ctx.log(`mood: ${e instanceof Error ? e.message : String(e)}`);
      return "没取到";
    }
  }
}
