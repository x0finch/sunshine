// Sells one BTC option struck at the 30-day average of spot, about two weeks out.
//
// Spot above the average: a put; else a call. Decided once a day at 09:00 UTC, an hour after OKX
// settles. Bought back when spot has crossed the strike, else held to expiry. What is held is read
// from the venue on every tick and never remembered, so a position opened elsewhere is taken over
// as it is.
import Decimal from "decimal.js";
import type { Context, EndedOrder } from "sunshine";

const FAMILY = "BTC-USD";
const COIN = "BTC";
const CHECK_HOUR = 9;
const AVERAGE_DAYS = 30;
const STRIKES_PER_SIDE = 3;
// Prices no order goes beyond, as shares of the mark: the limits of the service before this one.
const SELL_FLOOR = "0.80";
const BUY_CAP = "1.50";
const OPEN_TRIES = 8;
const LINE_POINTS = 24;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RIGHTS = { C: "看涨", P: "看跌" };

export type Right = keyof typeof RIGHTS;
type Row = Record<string, any>;
type Level = [price: Decimal, size: Decimal];
interface Held {
  instrument: string;
  /** Held with a margin of its own, it is closed only by an order that says so. */
  isolated: boolean;
  size: Decimal;
  price: Decimal;
  mark: Decimal | null;
  gain: Decimal;
}
interface Account {
  equity: Decimal;
  floating: Decimal;
  held: Held[];
}

const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();
const number = (text: unknown): Decimal | null =>
  text === undefined || text === null || text === "" ? null : new Decimal(text as string);
const whole = (value: Decimal.Value): string =>
  Number(new Decimal(value).toFixed(0)).toLocaleString("en-US");
const signed = (value: Decimal, digits: number): string =>
  `${value.isNegative() ? "" : "+"}${value.toFixed(digits)}`;
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
/** The day as a number of days, so that two can be told apart. */
const dayNumber = (at: number): number => Math.floor(at / DAY);

function parts(instrument: string): { day: string; strike: Decimal; right: Right } {
  const [, , day, strike, right] = instrument.split("-");
  return { day: day!, strike: new Decimal(strike!), right: right as Right };
}
/** From where on a sold option costs more at expiry than it brought, both counted in coin. */
function risk(instrument: string, price: Decimal): string {
  const { strike, right } = parts(instrument);
  return right === "P"
    ? `到期价低于 ${whole(strike.div(price.plus(1)))} 开始亏，跌得越多亏得越多，没有上限。`
    : `到期价高于 ${whole(strike.div(new Decimal(1).minus(price)))} 开始亏，涨得越多亏得越多，最多亏掉名义本金。`;
}
/** Options end at 08:00 UTC of the day in their name. */
function expiryOf(instrument: string): number {
  const { day } = parts(instrument);
  const [y, m, d] = [day.slice(0, 2), day.slice(2, 4), day.slice(4)].map(Number);
  return Date.UTC(2000 + y!, m! - 1, d, 8);
}
function named(instrument: string): string {
  const { day, strike, right } = parts(instrument);
  const date = `${Number(day.slice(2, 4))} 月 ${Number(day.slice(4))} 日`;
  return `${COIN} ${whole(strike)} ${RIGHTS[right]} ${date}`;
}

/** What one sold option brings at expiry, drawn with the price of the coin upright: how much is won
 * or lost at each price, and where that stands now. `size` is in coin, fees are left out. */
function payoff(held: Held, size: Decimal, spot: Decimal): Row | null {
  const { strike, right } = parts(held.instrument);
  const call = right === "C";
  const even = call ? strike.div(new Decimal(1).minus(held.price)) : strike.div(held.price.plus(1));
  if (!even.isFinite() || even.lte(0) || size.lte(0)) return null;
  const made = (at: Decimal): Decimal =>
    held.price.minus(Decimal.max(0, call ? at.minus(strike) : strike.minus(at)).div(at)).mul(size);
  const lowest = Decimal.min(strike, even, spot);
  const highest = Decimal.max(strike, even, spot);
  const room = Decimal.max(
    even.minus(strike).abs().mul(2),
    highest.minus(lowest).mul(0.6),
    strike.mul(0.03),
  );
  const low = Decimal.max(lowest.minus(room), lowest.div(2));
  const high = highest.plus(room);
  const [safe, bad] = call ? [low, high] : [high, low];
  const point = (at: Decimal, gain: Decimal): Row => ({
    value: [Number(gain.toFixed(6)), Number(at.toFixed(0))],
    name: `到期价 ${whole(at)}\n${gain.toFixed(4) === "0.0000" || gain.toFixed(4) === "-0.0000" ? "不赚不亏" : `${gain.isNegative() ? "亏" : "赚"} ${gain.abs().toFixed(4)} ${COIN}`}`,
  });
  const line = (from: Decimal, to: Decimal): Row[] =>
    Array.from({ length: LINE_POINTS + 1 }, (_, i) => {
      const at = from.plus(to.minus(from).mul(i).div(LINE_POINTS));
      return point(at, made(at));
    });
  const most = held.price.mul(size);
  const least = Decimal.min(made(bad), held.gain);
  const furthest = Decimal.max(most, held.gain, least.abs().mul(0.1));
  // The strike and where losing begins are named on their far sides, and today's price beside them or,
  // where it loses, at the empty right: no two names meet however near the prices are.
  const mark = (at: Decimal, name: string, position: string, along = 0): Row => ({
    yAxis: Number(at.toFixed(0)),
    name: `${whole(at)} ${name}`,
    label: { position, distance: [along, 4] },
  });
  const [above, below] = ["insideStartTop", "insideStartBottom"] as const;
  return {
    low: Number(low.toFixed(0)),
    high: Number(high.toFixed(0)),
    least: Number(least.mul(1.15).toFixed(6)),
    most: Number(furthest.mul(1.35).toFixed(6)),
    ticks: [0, Number(most.toSignificantDigits(3))],
    gain: [...line(safe, strike), ...line(strike, even)],
    loss: line(even, bad),
    marks: [
      mark(even, "开始亏", call ? above : below),
      mark(strike, "止损价", call ? below : above),
      made(spot).isNegative() ? mark(spot, "现在", "insideEndTop") : mark(spot, "现在", above, 110),
    ],
    now: [[Number(held.gain.toFixed(6)), Number(spot.toFixed(0))]],
  };
}

/** What was decided, its day as one says it. */
const told = (decision: string): string =>
  decision.replace(
    /^\d{4}-(\d\d)-(\d\d) /,
    (_, month, day) => `${Number(month)} 月 ${Number(day)} 日`,
  );

/** Out of the money; a price right at the strike is not. */
const outside = (right: Right, strike: Decimal, spot: Decimal): boolean =>
  right === "P" ? strike.lt(spot) : strike.gt(spot);

function pickExpiry(
  now: number,
  expiries: number[],
  p: { least: number; most: number; target: number },
): number | null {
  const far = expiries
    .map((at) => ({ at, days: dayNumber(at) - dayNumber(now) }))
    .filter((e) => e.days >= p.least && e.days <= p.most)
    .sort((a, b) => Math.abs(a.days - p.target) - Math.abs(b.days - p.target) || a.days - b.days);
  return far[0]?.at ?? null;
}

/** The few on each side of the average, the nearest first; one farther off is another trade than
 * this one. */
function nearStrikes(rows: Row[], average: Decimal): Row[] {
  const off = (r: Row): Decimal => new Decimal(r.stk).minus(average);
  const nearest = (side: Row[]): Row[] =>
    side.sort((a, b) => off(a).abs().cmp(off(b).abs())).slice(0, STRIKES_PER_SIDE);
  const below = nearest(rows.filter((r) => off(r).lte(0)));
  const above = nearest(rows.filter((r) => off(r).gt(0)));
  // Of two as near, the lower one.
  return [...below, ...above].sort(
    (a, b) => off(a).abs().cmp(off(b).abs()) || new Decimal(a.stk).cmp(b.stk),
  );
}

/** How much of the size these price levels take, and the last price that needs. */
function fillPrice(levels: Level[], size: Decimal): { size: Decimal; limit: Decimal | null } {
  let taken = new Decimal(0);
  let limit: Decimal | null = null;
  for (const [price, there] of levels) {
    if (taken.gte(size)) break;
    taken = taken.plus(there);
    limit = price;
  }
  return { size: Decimal.min(taken, size), limit };
}

export class Strategy {
  tick(ctx: Context): void {
    this.step(ctx);
  }

  command(ctx: Context, name: string): void {
    if (name === "close_now") this.closeNow(ctx);
    else if (name === "clear_halt") {
      delete ctx.memory.halt;
      delete ctx.memory.day_open;
      delete ctx.memory.left_open;
      this.step(ctx);
    }
  }

  order(ctx: Context, order: EndedOrder): void {
    const { memory } = ctx;
    // A little time, so that the venue's position shows what was just filled.
    const seconds = order.state === "filled" ? 20 : order.state === "unfilled" ? 10 : 60;
    memory.quiet_until = ctx.now.getTime() + seconds * 1000;
    if (order.kind === "open") {
      if (order.state === "filled") {
        memory.opened = order.order.instrument;
        this.done(ctx, `已卖出 ${named(memory.opened)}`);
      } else if (order.state === "rejected") this.done(ctx, "你拒绝了开仓，今天不再提");
      ctx.move("open_ended");
    } else {
      if (order.state === "rejected") {
        delete memory.close;
        memory.left_open = dayOf(ctx.now.getTime());
        if (ctx.now.getUTCHours() >= CHECK_HOUR)
          this.done(ctx, "你拒绝了平仓，明天 09:00 UTC 再检查");
      }
      ctx.move("close_ended");
    }
  }

  // One pass.

  step(ctx: Context): void {
    const account = this.account(ctx);
    const { held } = account;
    const spot = new Decimal(
      this.get(ctx, "/api/v5/market/index-tickers", { instId: FAMILY })[0]!.idxPx,
    );
    const prices = this.prices(ctx);
    const busy = (): boolean => Object.keys(ctx.orders).length > 0;
    if ((ctx.state === "opening" || ctx.state === "closing") && !busy())
      // How it ended was never heard; the venue's position says it anyway.
      ctx.move(ctx.state === "opening" ? "open_ended" : "close_ended");
    const quiet = ctx.now.getTime() < (ctx.memory.quiet_until ?? 0);
    const short = held.length === 1 && held[0]!.size.isNegative() ? held[0]! : null;
    const odd = held.length > 0 && short === null;
    if (odd) this.once(ctx, "odd", "先不动，等你看一下账户", "期权仓位不是“只有一个卖出仓位”");
    const free = (): boolean => !quiet && !busy() && !odd;
    if (free()) this.follow(ctx, short);
    this.guard(ctx, account, short);
    if (free()) {
      this.daily(ctx, short, prices, spot, account.equity);
      if (short && ctx.memory.close !== undefined && !busy()) this.buyBack(ctx, short);
    }
    this.show(ctx, account, spot, prices);
  }

  /** Brings the state in line with what the venue says is held. */
  follow(ctx: Context, short: Held | null): void {
    if (short && ctx.state === "watching") {
      ctx.move("found");
      const { opened } = ctx.memory;
      delete ctx.memory.opened;
      if (opened !== short.instrument)
        ctx.notify(
          "接管了现有仓位",
          `卖出 ${named(short.instrument)} × ${plain(short.size.neg())}，` +
            `开仓均价 ${plain(short.price)} ${COIN}`,
        );
    } else if (!short && ctx.state === "holding") {
      ctx.move("gone");
      delete ctx.memory.close;
      ctx.log("仓位已经没有了：到期结算，或者平掉了");
    }
  }

  /** Watches the losses; it only ever stops opening and asks to close. */
  guard(ctx: Context, { equity, floating }: Account, short: Held | null): void {
    const { memory, params } = ctx;
    const today = dayOf(ctx.now.getTime());
    if (memory.day_open?.day !== today) memory.day_open = { day: today, equity: plain(equity) };
    const first = new Decimal(memory.day_open.equity);
    const fallen = first.gt(0) ? first.minus(equity).div(first).mul(100) : new Decimal(0);
    if (fallen.gt(params.max_daily_loss))
      this.halt(ctx, `权益今天跌了 ${fallen.toFixed(1)}%，超过 ${params.max_daily_loss}%`);
    const base = equity.minus(floating);
    if (!short || floating.gte(0) || base.lte(0)) return;
    const lost = floating.neg().div(base).mul(100);
    if (lost.lte(params.emergency_loss)) return;
    const why = `仓位浮亏到了权益的 ${lost.toFixed(1)}%，超过 ${params.emergency_loss}%`;
    this.halt(ctx, why);
    if (memory.left_open !== today) memory.close ??= why;
  }

  halt(ctx: Context, why: string): void {
    if (ctx.memory.halt !== undefined) return;
    ctx.memory.halt = why;
    ctx.notify("停止开新仓", `${why}。看过之后，在页面上点“解除停手”`);
  }

  // The day's decision.

  daily(
    ctx: Context,
    short: Held | null,
    prices: Record<string, string>,
    spot: Decimal,
    equity: Decimal,
  ): void {
    const { memory } = ctx;
    const now = ctx.now.getTime();
    const today = dayOf(now);
    const due = dayNumber(now) * DAY + CHECK_HOUR * HOUR;
    if (now < due || memory.done === today || memory.close !== undefined) return;
    if (now - due > ctx.params.window * HOUR) return this.done(ctx, "过了今天的决策时间，没有操作");
    const average = this.average(prices, now);
    if (average === null) {
      if (now - due > 5 * MINUTE)
        this.once(ctx, "prices", "今天的决策在等价格", "30 天的 09:00 价格还不齐");
      return;
    }
    const price = new Decimal(prices[today]!);
    if (short) return this.checkHeld(ctx, short.instrument, price);
    if (memory.halt !== undefined) return this.done(ctx, "已停手，不开新仓");
    if (!ctx.opens) return this.done(ctx, "已暂停开仓");
    this.sell(ctx, price, average, spot, equity, due);
  }

  checkHeld(ctx: Context, instrument: string, price: Decimal): void {
    const { strike, right } = parts(instrument);
    // Settling; the day goes on once the venue shows it gone.
    if (dayNumber(expiryOf(instrument)) <= dayNumber(ctx.now.getTime())) return;
    if (outside(right, strike, price))
      return this.done(ctx, `继续持有：${whole(price)} 没有碰到行权价 ${whole(strike)}`);
    ctx.memory.close = `09:00 UTC 的价格 ${whole(price)} 碰到了行权价 ${whole(strike)}`;
  }

  sell(
    ctx: Context,
    price: Decimal,
    average: Decimal,
    spot: Decimal,
    equity: Decimal,
    due: number,
  ): void {
    const { memory, params: p } = ctx;
    const now = ctx.now.getTime();
    const today = dayOf(now);
    const count: number = memory.tries?.day === today ? memory.tries.count : 0;
    if (count >= OPEN_TRIES) return this.skip(ctx, `提了 ${count} 次都没有成交`);
    if (p.min_days > p.target_days || p.target_days > p.max_days)
      return this.skip(ctx, "参数要满足：最短到期 ≤ 目标到期 ≤ 最长到期");
    const right = price.gt(average) ? "P" : "C";
    const row = this.choose(ctx, right, average, [price, spot]);
    if (typeof row === "string") return this.skip(ctx, row);
    const instrument: string = row.instId;
    const unit = new Decimal(row.ctVal).mul(row.ctMult);
    const lots = (size: Decimal): Decimal => size.div(row.lotSz).floor().mul(row.lotSz);
    const wanted = lots(equity.mul(p.leverage).div(unit));
    if (wanted.lt(row.minSz)) return this.skip(ctx, "权益不够卖一张");
    const mark = this.mark(ctx, instrument);
    if (mark === null) return;
    const bids = this.book(ctx, instrument, "bids");
    const found = fillPrice(
      bids.filter(([at]) => at.gte(mark.mul(SELL_FLOOR))),
      wanted,
    );
    const size = lots(found.size);
    if (found.limit === null || size.lt(row.minSz))
      return this.once(ctx, "bids", "先不提开仓单", "买价太低，价格合适了再提");
    const side = right === "P" ? "高于" : "不高于";
    const why =
      `09:00 UTC 价格 ${whole(price)} ${side} 30 天均线 ${whole(average)}，卖${RIGHTS[right]}。` +
      `标记价 ${plain(mark)}，名义 ${plain(size.mul(unit))} ${COIN}，权益 ${equity.toFixed(4)} ${COIN}。` +
      risk(instrument, found.limit);
    const left = (due + p.window * HOUR - now) / MINUTE;
    const order = { instrument, side: "sell", size: plain(size), price: plain(found.limit) };
    if (!this.propose(ctx, "open", order, why, Math.min(60, Math.max(5, left)))) return;
    memory.tries = { day: today, count: count + 1 };
    memory.decision = `${today} 提出卖出 ${named(instrument)}`;
    ctx.move("open_proposed");
  }

  /** The instrument to sell, or in words why there is none. */
  choose(ctx: Context, right: Right, average: Decimal, spots: Decimal[]): Row | string {
    const p = ctx.params;
    const query = { instType: "OPTION", instFamily: FAMILY };
    const rows = this.get(ctx, "/api/v5/public/instruments", query).filter(
      (r) => r.state === "live" && r.settleCcy === COIN,
    );
    const expiry = pickExpiry(
      ctx.now.getTime(),
      rows.map((r) => expiryOf(r.instId)),
      { least: p.min_days, most: p.max_days, target: p.target_days },
    );
    if (expiry === null) return "没有合适的到期日";
    const listed = rows.filter((r) => r.optType === right && expiryOf(r.instId) === expiry);
    return (
      nearStrikes(listed, average).find(
        (r) =>
          spots.every((s) => outside(right, new Decimal(r.stk), s)) && this.quoted(ctx, r.instId),
      ) ?? "均线附近没有可以卖的虚值期权"
    );
  }

  quoted(ctx: Context, instrument: string): boolean {
    const row = this.get(ctx, "/api/v5/market/ticker", { instId: instrument })[0]!;
    const bid = number(row.bidPx);
    const ask = number(row.askPx);
    if (!bid || !ask || bid.lte(0) || ask.lt(bid)) return false;
    const spread = ask.minus(bid).div(ask.plus(bid).div(2)).mul(100);
    return spread.lte(ctx.params.max_spread);
  }

  // Buying back.

  closeNow(ctx: Context): void {
    if (Object.keys(ctx.orders).length)
      return ctx.notify("没有平仓", "上一张单还没有结束，先处理它，再点“立即平仓”");
    const { held } = this.account(ctx);
    const short = held[0];
    if (held.length !== 1 || !short!.size.isNegative())
      return ctx.notify("没有平仓", "现在没有可以平的卖出仓位");
    this.follow(ctx, short!);
    ctx.memory.close = "你点了“立即平仓”";
    delete ctx.memory.left_open;
    // Closed by hand, it is not to be opened again the same day.
    this.halt(ctx, "你点了“立即平仓”");
    this.buyBack(ctx, short!);
  }

  buyBack(ctx: Context, short: Held): void {
    const { instrument } = short;
    if (expiryOf(instrument) <= ctx.now.getTime()) return;
    const mark = this.mark(ctx, instrument);
    if (mark === null) return;
    const asks = this.book(ctx, instrument, "asks");
    const { size, limit } = fillPrice(
      asks.filter(([at]) => at.lte(mark.mul(BUY_CAP))),
      short.size.neg(),
    );
    if (limit === null)
      return this.once(ctx, "asks", "先不提平仓单", "卖价太贵或者没有卖价，价格合适了再提");
    const order = {
      ...{ instrument, side: "buy", size: plain(size), price: plain(limit) },
      ...(short.isolated && { margin: "isolated" }),
    };
    if (this.propose(ctx, "close", order, `${ctx.memory.close}。标记价 ${plain(mark)}。`, 30))
      ctx.move("close_proposed");
  }

  propose(
    ctx: Context,
    kind: "open" | "close",
    order: object,
    why: string,
    minutes: number,
  ): boolean {
    try {
      ctx.propose(kind, order, why, minutes);
      return true;
    } catch (e) {
      // Thrown on, it would come again at every tick and nothing of this one be kept.
      const said = e instanceof Error ? e.message : String(e);
      ctx.memory.quiet_until = ctx.now.getTime() + 10 * MINUTE;
      ctx.log(`${kind} ${JSON.stringify(order)}: ${said}`);
      const what = kind === "open" ? "开仓" : "平仓";
      this.once(ctx, `refused ${kind}`, `${what}单提不出来`, said.slice(0, 200));
      return false;
    }
  }

  // What it reads.

  get(ctx: Context, path: string, query: Record<string, unknown>): Row[] {
    const answer = ctx.read(path, query);
    // An error must never pass for "nothing held".
    if (String(answer.code) !== "0") throw new Error(`${path}: OKX ${answer.code} ${answer.msg}`);
    return answer.data;
  }

  account(ctx: Context): Account {
    const balance = this.get(ctx, "/api/v5/account/balance", { ccy: COIN });
    const own = balance[0]?.details.find((d: Row) => d.ccy === COIN);
    const query = { instType: "OPTION", instFamily: FAMILY };
    const held = this.get(ctx, "/api/v5/account/positions", query)
      .map((r): Held => {
        const size = number(r.pos) ?? new Decimal(0);
        return {
          instrument: r.instId,
          isolated: r.mgnMode === "isolated",
          size: r.posSide === "short" ? size.abs().neg() : size,
          price: number(r.avgPx) ?? new Decimal(0),
          mark: number(r.markPx),
          gain: number(r.upl) ?? new Decimal(0),
        };
      })
      // Settled at 08:00, a row may stand there for a moment.
      .filter((h) => !h.size.isZero());
    return {
      equity: number(own?.eq) ?? new Decimal(0),
      floating: held.reduce((sum, h) => sum.plus(h.gain), new Decimal(0)),
      held,
    };
  }

  mark(ctx: Context, instrument: string): Decimal | null {
    const query = { instType: "OPTION", instId: instrument };
    const mark = number(this.get(ctx, "/api/v5/public/mark-price", query)[0]?.markPx);
    return mark?.gt(0) ? mark : null;
  }

  book(ctx: Context, instrument: string, side: "asks" | "bids"): Level[] {
    const rows = this.get(ctx, "/api/v5/market/books", { instId: instrument, sz: 50 });
    return ((rows[0]?.[side] ?? []) as string[][])
      .map((r): Level => [new Decimal(r[0]!), new Decimal(r[1]!)])
      .filter(([price]) => price.gt(0));
  }

  /** The index at 09:00 UTC by day, kept in memory; only what is missing is read. */
  prices(ctx: Context): Record<string, string> {
    const now = ctx.now.getTime();
    const last = ctx.now.getUTCHours() < CHECK_HOUR ? now - DAY : now;
    // One day more than the average takes: before today's price is in, yesterday's stands.
    const days = Array.from({ length: AVERAGE_DAYS + 1 }, (_, i) => dayOf(last - i * DAY));
    const have: Record<string, string> = {};
    for (const [day, price] of Object.entries<string>(ctx.memory.prices ?? {}))
      if (days.includes(day)) have[day] = price;
    let after = "";
    for (let seen = 0; seen < 10 && days.some((d) => !(d in have)); seen++) {
      const rows = this.get(ctx, "/api/v5/market/history-index-candles", {
        ...{ instId: FAMILY, bar: "1H", limit: 100 },
        ...(after && { after }),
      });
      if (!rows.length) break;
      for (const [at, open] of rows as unknown as string[][]) {
        const day = dayOf(Number(at));
        if (new Date(Number(at)).getUTCHours() === CHECK_HOUR && days.includes(day))
          have[day] = open!;
      }
      after = (rows.at(-1) as unknown as string[])[0]!;
      if (dayOf(Number(after) - HOUR) < days.at(-1)!) break;
    }
    ctx.memory.prices = have;
    return have;
  }

  /** Of the 30 days up to this one; null while one is missing. */
  average(prices: Record<string, string>, at: number): Decimal | null {
    const days = Array.from({ length: AVERAGE_DAYS }, (_, i) => dayOf(at - i * DAY));
    if (days.some((d) => !(d in prices))) return null;
    return Decimal.sum(...days.map((d) => prices[d]!)).div(AVERAGE_DAYS);
  }

  // What it says.

  done(ctx: Context, text: string): void {
    const today = dayOf(ctx.now.getTime());
    ctx.memory.done = today;
    ctx.memory.decision = `${today} ${text}`;
    ctx.log(text);
  }

  skip(ctx: Context, why: string): void {
    this.done(ctx, `没有开仓：${why}`);
    ctx.notify("今天没有开仓", why);
  }

  /** At most once a day for each thing. */
  once(ctx: Context, key: string, what: string, more: string): void {
    const told = (ctx.memory.told ??= {});
    const today = dayOf(ctx.now.getTime());
    if (told[key] === today) return;
    told[key] = today;
    ctx.notify(what, more);
  }

  /** How much coin one contract is; null while OKX does not say. Kept, as it never changes. */
  unit(ctx: Context, instrument: string): Decimal | null {
    const { memory } = ctx;
    if (memory.unit?.instrument !== instrument) {
      const query = { instType: "OPTION", instFamily: FAMILY, instId: instrument };
      try {
        const row = this.get(ctx, "/api/v5/public/instruments", query)[0]!;
        const size = new Decimal(row.ctVal).mul(row.ctMult);
        memory.unit = { instrument, size: plain(size) };
      } catch (e) {
        // Only the drawing needs it; the pass that watches the position must not fail for it.
        ctx.log(`${instrument}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }
    return new Decimal(memory.unit.size);
  }

  show(
    ctx: Context,
    { equity, held }: Account,
    spot: Decimal,
    prices: Record<string, string>,
  ): void {
    const last = Object.keys(prices).sort().at(-1);
    const average = last ? this.average(prices, Date.parse(last)) : null;
    let distance = "没有仓位";
    const position = held.map((h) => {
      const { strike, right } = parts(h.instrument);
      const room = right === "P" ? spot.minus(strike) : strike.minus(spot);
      distance = `${signed(room.div(spot).mul(100), 1)}%`;
      const left = (expiryOf(h.instrument) - ctx.now.getTime()) / DAY;
      return [
        `${h.size.isNegative() ? "卖出" : "买入"} ${named(h.instrument)}`,
        plain(h.size.abs()),
        plain(h.price),
        // OKX works it out to sixteen digits.
        h.mark === null ? "没有" : plain(h.mark.toSignificantDigits(4)),
        `${left.toFixed(1)} 天`,
        `${signed(h.gain, 5)} ${COIN}`,
      ];
    });
    const { halt, close, decision } = ctx.memory;
    const short = held.length === 1 && held[0]!.size.isNegative() ? held[0]! : null;
    const unit = short && this.unit(ctx, short.instrument);
    ctx.report({
      price: `$${whole(spot)}`,
      average: average === null ? "还不齐" : `$${whole(average)}`,
      distance,
      position,
      sold: short ? "yes" : "no",
      won: short && `${signed(short.gain, 5)} ${COIN}`,
      most: short && unit && `${plain(short.price.mul(short.size.abs()).mul(unit))} ${COIN}`,
      payoff: short && unit && payoff(short, short.size.abs().mul(unit), spot),
      decision: decision === undefined ? "还没有做过决策" : told(decision),
      halted: halt === undefined ? "no" : "yes",
      halt: `已停止开新仓：${halt ?? ""}`,
      planned: close === undefined ? "no" : "yes",
      closing: close ?? "",
    });
    ctx.metric("funds", equity);
  }
}
