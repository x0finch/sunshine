// Sells one BTC option struck at the 30-day average of spot, about two weeks out.
//
// Spot above the average: a put; else a call. Decided once a day at 09:00 UTC, an hour after OKX
// settles. Bought back when spot has crossed the strike, else held to expiry. What is held is read
// from OKX and never remembered, so a position opened elsewhere is taken over as it is.
import Decimal from "decimal.js";
import type { Action, Context, EndedOrder, Owned, Reducer } from "sunshine";

const FAMILY = "BTC-USD";
const COIN = "BTC";
const CHECK_HOUR = 9;
/** How long after the check it may still sell. */
const WINDOW_HOURS = 6;
const AVERAGE_DAYS = 30;
const STRIKES_PER_SIDE = 3;
const EXPIRY_DAYS = { least: 8, most: 21, target: 14 };
// In percent: of the middle price, of the equity without the position, and of the day's first equity.
const MAX_SPREAD = 25;
const EMERGENCY_LOSS = 15;
const MAX_DAILY_LOSS = 8;
// Prices no order goes beyond, as shares of the mark.
const SELL_FLOOR = "0.80";
const BUY_CAP = "1.50";
const OPEN_TRIES = 8;
const BY_HAND = "你点了“立即平仓”";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RIGHTS = { C: "看涨", P: "看跌" };

type Right = keyof typeof RIGHTS;
type Status =
  | "watching" // nothing held, nothing to do today
  | "seeking" // looking for an option to sell
  | "openPending" // the order to sell waits for its end
  | "settling" // filled; what OKX shows as held may be a moment behind
  | "holding"
  | "exiting" // to be bought back, at a fair price
  | "closePending" // the order to buy back waits for its end
  | "kept" // the owner said no to buying back today
  | "unclear"; // what is held is not one sold option
interface Held {
  instrument: string;
  /** Held with a margin of its own, it is closed only by an order that says so. */
  isolated: boolean;
  /** Contracts; below zero when sold. */
  size: string;
  /** What one BTC of it was sold for, in BTC. */
  price: string;
  mark: string | null;
  gain: string;
  /** How many BTC one contract is; null while OKX does not say. */
  unit: string | null;
}
/** The order that waits for its end. Its end names only itself, so what it was of is kept here. */
interface Asked {
  id: string;
  instrument: string;
}
interface State {
  status: Status;
  /** The day whose decision is still open; empty once it is made. */
  due: string;
  tries: number;
  /** Why it is bought back; empty when it is not to be. */
  reason: string;
  asked: Asked | null;
  /** When it was last filled or could not propose; nothing is read into the position until later. */
  quietUntil: number;
  /** What it sold itself, so that it is not told as taken over. */
  opened: string;
  /** Why it stopped opening; empty again once the owner let it go on. */
  halted: string;
  dayOpen: { day: string; equity: string } | null;
  prices: Record<string, string>;
  told: Record<string, string>;
  funds: number | null;
  summary: string;
  spot: string;
  average: string | null;
  /** How much the option held is taken to swing in a year, as a share; only the page draws from it. */
  vol: number | null;
  held: Held[];
  decision: string;
  /** When it was made, in milliseconds; the page says it in the owner's own time. */
  decidedAt: number | null;
}
type Now = State & Readonly<Owned>;
type Handler = (state: Now, ctx: Context) => void | Promise<void>;
type Row = Record<string, string>;
type Level = [price: Decimal, size: Decimal];
type Order = Parameters<Context["okx"]["proposeOrder"]>[0]["order"];

export const initial: State = {
  ...{ status: "watching", due: "", tries: 0, reason: "", asked: null, quietUntil: 0 },
  ...{ opened: "", halted: "", dayOpen: null, prices: {}, told: {}, funds: null },
  ...{ summary: "空仓", spot: "", average: null, vol: null, held: [] },
  ...{ decision: "还没有做过决策", decidedAt: null },
};

// What it does in each state when something happens. What is not here is ignored there.
const machine: Record<Status, { [K in Action["type"]]?: Handler }> = {
  watching: { tick: begin, refresh: reconcile },
  seeking: { tick: tryOpen },
  openPending: {},
  settling: { tick: settled },
  holding: { tick: watch },
  exiting: { tick: tryClose },
  closePending: {},
  kept: { daily: resume, midnight: resume, refresh: reconcile },
  unclear: { refresh: reconcile },
};
const SUMMARY: Record<Status, string> = {
  ...{ watching: "空仓", seeking: "找合约", openPending: "等开仓", settling: "核对持仓" },
  ...{ holding: "持仓中", exiting: "准备平仓", closePending: "等平仓", kept: "今天先留着" },
  unclear: "等你看账户",
};

export const reducer: Reducer<State> = async (state, action, ctx) => {
  if (action.type === "start") {
    // Started anew while it waits for an order: only it knows which.
    if (state.asked) await ctx.okx.followOrder({ orderId: state.asked.id });
    return;
  }
  if (action.type === "daily") state.due = today(ctx);
  if (action.type === "orderEnded") ended(state, action.order, ctx);
  else if (action.type === "closeNow") await closeNow(state, ctx);
  else if (action.type === "openAgain") openAgain(state, ctx);
  else {
    if (action.type === "refresh") {
      await look(state, ctx);
      await readPrices(state, ctx);
      await readVol(state, ctx);
    }
    await machine[state.status][action.type]?.(state, ctx);
  }
  state.summary = SUMMARY[state.status];
};

function ended(state: Now, order: EndedOrder, ctx: Context): void {
  const { asked } = state;
  if (asked?.id !== order.id) return;
  state.asked = null;
  if (order.result === "filled") {
    state.status = "settling";
    // A little time, so that what OKX shows as held has what was just filled.
    state.quietUntil = ctx.now.getTime() + 20_000;
    if (order.kind === "close") return;
    state.opened = asked.instrument;
    return decide(state, ctx, `已卖出 ${named(asked.instrument)}`);
  }
  if (order.result === "rejected") ctx.log(`OKX 没有收这张单：${order.reason}`);
  // The owner said no. One left unsigned, or taken back, is asked again.
  const refused = order.result === "void" && order.why === "rejected";
  if (order.kind === "open") {
    state.status = refused ? "watching" : "seeking";
    if (refused) decide(state, ctx, "你拒绝了开仓，今天不再提");
    return;
  }
  state.status = refused ? "kept" : "exiting";
  if (!refused) return;
  state.reason = "";
  if (ctx.now.getUTCHours() >= CHECK_HOUR) decide(state, ctx, "你拒绝了平仓，下次检查时再看");
}

// Nothing held.

async function begin(state: Now, ctx: Context): Promise<void> {
  if (!state.due) return;
  state.tries = 0;
  state.status = "seeking";
  await tryOpen(state, ctx);
}

/** Brings the state in line with what is held. */
function reconcile(state: Now, ctx: Context): void {
  if (ctx.now.getTime() < state.quietUntil) return;
  const { held } = state;
  if (held.length === 0) {
    if (state.status !== "watching") ctx.log("仓位已经没有了：到期结算，或者平掉了");
    state.status = "watching";
    state.reason = "";
    return;
  }
  const short = sold(state);
  if (short === null) {
    state.status = "unclear";
    state.reason = "";
    return once(state, ctx, "odd", "先不动，等你看一下账户", "期权仓位不是“只有一个卖出仓位”");
  }
  if (state.status === "kept") return;
  state.status = "holding";
  if (state.opened !== short.instrument)
    ctx.notify(
      "接管了现有仓位",
      `卖出 ${named(short.instrument)} × ${plain(new Decimal(short.size).neg())}，` +
        `开仓均价 ${plain(short.price)} ${COIN}`,
    );
  state.opened = short.instrument;
}

async function tryOpen(state: Now, ctx: Context): Promise<void> {
  if (ctx.now.getTime() < state.quietUntil) return;
  await look(state, ctx);
  if (state.held.length) return reconcile(state, ctx);
  const until = Date.parse(state.due) + (CHECK_HOUR + WINDOW_HOURS) * HOUR;
  if (!state.due || ctx.now.getTime() > until)
    return rest(state, ctx, "过了今天的决策时间，没有操作");
  if (state.halted) return rest(state, ctx, "已停止开仓，等你点“允许再开仓”");
  if (state.tries >= OPEN_TRIES) return skip(state, ctx, `提了 ${state.tries} 次都没有成交`);
  const seen = await pricesOf(state, ctx);
  if (seen === null) return;
  await sell(state, ctx, seen, until);
}

async function sell(
  state: Now,
  ctx: Context,
  { price, average }: { price: Decimal; average: Decimal },
  until: number,
): Promise<void> {
  const right = price.gt(average) ? "P" : "C";
  const row = await choose(ctx, right, average, [price, new Decimal(state.spot)]);
  if (typeof row === "string") return skip(state, ctx, row);
  const instrument = row.instId!;
  const unit = new Decimal(row.ctVal!).mul(row.ctMult!);
  const lots = (size: Decimal): Decimal => size.div(row.lotSz!).floor().mul(row.lotSz!);
  const equity = new Decimal(state.funds ?? 0);
  const wanted = lots(equity.mul(state.leverage).div(unit));
  if (wanted.lt(row.minSz!)) return skip(state, ctx, "权益不够卖一张");
  const mark = await markOf(ctx, instrument);
  if (mark === null) return;
  const levels = await book(ctx, instrument, "bids");
  const bids = levels.filter(([at]) => at.gte(mark.mul(SELL_FLOOR)));
  const found = fillPrice(bids, wanted);
  const size = lots(found.size);
  if (found.limit === null || size.lt(row.minSz!))
    return once(state, ctx, "bids", "先不提开仓单", "买价太低，价格合适了再提");
  const why =
    `今天检查时价格 ${whole(price)} ${right === "P" ? "高于" : "不高于"} 30 天均线 ${whole(average)}，` +
    `卖${RIGHTS[right]}。标记价 ${plain(mark)}，名义 ${plain(size.mul(unit))} ${COIN}，` +
    `权益 ${equity.toFixed(4)} ${COIN}。${risk(instrument, found.limit)}`;
  const minutes = Math.min(60, Math.max(5, (until - ctx.now.getTime()) / MINUTE));
  const order = { instrument, side: "sell" as const, size: plain(size), price: plain(found.limit) };
  const proposed = await propose(state, ctx, "open", order, why, minutes);
  if (!proposed) return;
  state.tries += 1;
  state.status = "openPending";
  said(state, ctx, `提出卖出 ${named(instrument)}`);
}

async function settled(state: Now, ctx: Context): Promise<void> {
  if (ctx.now.getTime() < state.quietUntil) return;
  await look(state, ctx);
  // Bought back in part, the rest is still to go.
  if (sold(state) && state.reason) state.status = "exiting";
  else reconcile(state, ctx);
}

// Something held.

async function watch(state: Now, ctx: Context): Promise<void> {
  const lost = await look(state, ctx);
  const short = sold(state);
  if (short === null) return reconcile(state, ctx);
  if (lost) state.reason = lost;
  else if (state.due) await checkStrike(state, ctx, short);
  if (!state.reason) return;
  state.status = "exiting";
  await tryClose(state, ctx);
}

async function checkStrike(state: Now, ctx: Context, { instrument }: Held): Promise<void> {
  const { strike, right } = parts(instrument);
  // Settling; the day goes on once OKX shows it gone.
  if (dayOf(expiryOf(instrument)) <= today(ctx)) return;
  const seen = await pricesOf(state, ctx);
  if (seen === null) return;
  const at = whole(seen.price);
  if (outside(right, strike, seen.price))
    decide(state, ctx, `继续持有：${at} 没有碰到行权价 ${whole(strike)}`);
  else state.reason = `今天检查时的价格 ${at} 碰到了行权价 ${whole(strike)}`;
}

function resume(state: Now): void {
  state.status = "holding";
}

async function closeNow(state: Now, ctx: Context): Promise<void> {
  if (state.status === "openPending" || state.status === "closePending")
    return ctx.notify("没有平仓", "上一张单还没有结束，先处理它，再点“立即平仓”");
  await look(state, ctx);
  if (sold(state) === null) return ctx.notify("没有平仓", "现在没有可以平的卖出仓位");
  // Closed by hand, it is not to be opened again by itself.
  halt(state, ctx, BY_HAND);
  state.due = "";
  state.reason = BY_HAND;
  state.quietUntil = 0;
  state.status = "exiting";
  await tryClose(state, ctx);
}

async function tryClose(state: Now, ctx: Context): Promise<void> {
  if (ctx.now.getTime() < state.quietUntil) return;
  await look(state, ctx);
  const short = sold(state);
  if (short === null) return reconcile(state, ctx);
  const { instrument } = short;
  if (expiryOf(instrument) <= ctx.now.getTime()) return;
  const mark = await markOf(ctx, instrument);
  if (mark === null) return;
  const levels = await book(ctx, instrument, "asks");
  const asks = levels.filter(([at]) => at.lte(mark.mul(BUY_CAP)));
  const { size, limit } = fillPrice(asks, new Decimal(short.size).neg());
  if (limit === null)
    return once(state, ctx, "asks", "先不提平仓单", "卖价太贵或者没有卖价，价格合适了再提");
  const order = {
    ...{ instrument, side: "buy" as const, size: plain(size), price: plain(limit) },
    ...(short.isolated && { margin: "isolated" as const }),
  };
  const why = `${state.reason}。标记价 ${plain(mark)}。`;
  const proposed = await propose(state, ctx, "close", order, why, 30);
  if (proposed) state.status = "closePending";
}

async function propose(
  state: Now,
  ctx: Context,
  kind: "open" | "close",
  order: Order,
  why: string,
  minutes: number,
): Promise<boolean> {
  try {
    const { orderId } = await ctx.okx.proposeOrder({ kind, order, why, minutes });
    state.asked = { id: orderId, instrument: order.instrument };
    return true;
  } catch (e) {
    // Thrown on, it would come again every minute and nothing of this one be kept.
    const said = e instanceof Error ? e.message : String(e);
    state.quietUntil = ctx.now.getTime() + 10 * MINUTE;
    ctx.log(`${kind} ${JSON.stringify(order)}: ${said}`);
    const what = kind === "open" ? "开仓" : "平仓";
    once(state, ctx, `refused ${kind}`, `${what}单提不出来`, said.slice(0, 200));
    return false;
  }
}

// What it reads.

const market = async (
  ctx: Context,
  path: string,
  query: Record<string, unknown>,
): Promise<Row[]> => {
  const rows = await ctx.okx.readMarket({ path: `/api/v5/${path}`, query });
  return rows as Row[];
};

/** Reads the account and the price into the state, and stops opening when too much was lost. Gives
 * why the position is to be bought back at once, or null. */
async function look(state: Now, ctx: Context): Promise<string | null> {
  const balances = await ctx.okx.readAccount({
    path: "/api/v5/account/balance",
    query: { ccy: COIN },
  });
  const [balance] = balances as { details: Row[] }[];
  const equity = new Decimal(balance?.details.find((d) => d.ccy === COIN)?.eq || 0);
  const positions = await ctx.okx.readAccount({
    path: "/api/v5/account/positions",
    query: { instType: "OPTION", instFamily: FAMILY },
  });
  const [index] = await market(ctx, "market/index-tickers", { instId: FAMILY });
  state.spot = index!.idxPx!;
  state.funds = equity.toNumber();
  // Settled at 08:00, a row may stand there for a moment.
  const rows = (positions as Row[]).filter((r) => !new Decimal(r.pos || 0).isZero());
  const held: Held[] = [];
  for (const r of rows) {
    const size = new Decimal(r.pos!);
    const unit = await unitOf(state, ctx, r.instId!);
    held.push({
      instrument: r.instId!,
      isolated: r.mgnMode === "isolated",
      size: plain(r.posSide === "short" ? size.abs().neg() : size),
      ...{ price: plain(r.avgPx || 0), mark: r.markPx || null, gain: plain(r.upl || 0), unit },
    });
  }
  state.held = held;
  return guard(state, ctx, equity);
}

function guard(state: Now, ctx: Context, equity: Decimal): string | null {
  const day = today(ctx);
  if (state.dayOpen?.day !== day) state.dayOpen = { day, equity: plain(equity) };
  const first = new Decimal(state.dayOpen.equity);
  const fallen = first.gt(0) ? first.minus(equity).div(first).mul(100) : new Decimal(0);
  if (fallen.gt(MAX_DAILY_LOSS))
    halt(state, ctx, `权益今天跌了 ${fallen.toFixed(1)}%，超过 ${MAX_DAILY_LOSS}%`);
  const short = sold(state);
  const floating = new Decimal(short?.gain ?? 0);
  const base = equity.minus(floating);
  if (floating.gte(0) || base.lte(0)) return null;
  const lost = floating.neg().div(base).mul(100);
  if (lost.lte(EMERGENCY_LOSS)) return null;
  const why = `仓位浮亏到了权益的 ${lost.toFixed(1)}%，超过 ${EMERGENCY_LOSS}%`;
  halt(state, ctx, why);
  return why;
}

/** Stops opening, until the owner lets it go on. */
function halt(state: Now, ctx: Context, why: string): void {
  if (state.halted) return;
  state.halted = why;
  ctx.notify("停止开仓", `${why}。你点“允许再开仓”之前，它不会再开`);
}

/** The owner lets it go on: the day is counted from there. */
function openAgain(state: Now, ctx: Context): void {
  if (!state.halted) return ctx.notify("没有变化", "它现在本来就可以开仓");
  ctx.log(`你允许再开仓。之前停下是因为：${state.halted}`);
  state.halted = "";
  state.dayOpen = null;
}

/** Only the drawing needs it: the pass that watches the position must not fail for it. */
async function unitOf(state: Now, ctx: Context, instrument: string): Promise<string | null> {
  const known = state.held.find((h) => h.instrument === instrument)?.unit;
  if (known) return known;
  try {
    const query = { instType: "OPTION", instFamily: FAMILY, instId: instrument };
    const [row] = await market(ctx, "public/instruments", query);
    return plain(new Decimal(row!.ctVal!).mul(row!.ctMult!));
  } catch (e) {
    ctx.log(`${instrument}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Of the option that is sold; as unitOf, only the drawing needs it. */
async function readVol(state: Now, ctx: Context): Promise<void> {
  const short = sold(state);
  state.vol = null;
  if (short === null) return;
  try {
    const rows = await market(ctx, "public/opt-summary", { instFamily: FAMILY });
    const vol = Number(rows.find((r) => r.instId === short.instrument)?.markVol);
    state.vol = vol > 0 ? vol : null;
  } catch (e) {
    ctx.log(`${short.instrument}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The index at 09:00 UTC by day, kept; only what is missing is read. */
async function readPrices(state: Now, ctx: Context): Promise<void> {
  const now = ctx.now.getTime();
  const last = ctx.now.getUTCHours() < CHECK_HOUR ? now - DAY : now;
  // One day more than the average takes: before today's price is in, yesterday's stands.
  const days = Array.from({ length: AVERAGE_DAYS + 1 }, (_, i) => dayOf(last - i * DAY));
  const have = Object.fromEntries(Object.entries(state.prices).filter(([d]) => days.includes(d)));
  let after = "";
  for (let seen = 0; seen < 10 && days.some((d) => !(d in have)); seen++) {
    const query = { instId: FAMILY, bar: "1H", limit: 100, ...(after && { after }) };
    const candles = await ctx.okx.readMarket({
      path: "/api/v5/market/history-index-candles",
      query,
    });
    const rows = candles as string[][];
    if (!rows.length) break;
    for (const [at, open] of rows) {
      const day = dayOf(Number(at));
      if (new Date(Number(at)).getUTCHours() === CHECK_HOUR && days.includes(day))
        have[day] = open!;
    }
    after = rows.at(-1)![0]!;
    if (dayOf(Number(after) - HOUR) < days.at(-1)!) break;
  }
  state.prices = have;
  const newest = Object.keys(have).sort().at(-1);
  state.average = (newest && averageOf(have, Date.parse(newest))?.toFixed(2)) || null;
}

/** Of the 30 days up to this one; null while one is missing. */
function averageOf(prices: Record<string, string>, at: number): Decimal | null {
  const days = Array.from({ length: AVERAGE_DAYS }, (_, i) => dayOf(at - i * DAY));
  if (days.some((d) => !(d in prices))) return null;
  return Decimal.sum(...days.map((d) => prices[d]!)).div(AVERAGE_DAYS);
}

/** What the day is decided on; null while a price is missing. */
async function pricesOf(
  state: Now,
  ctx: Context,
): Promise<{ price: Decimal; average: Decimal } | null> {
  await readPrices(state, ctx);
  const average = averageOf(state.prices, ctx.now.getTime());
  if (average) return { price: new Decimal(state.prices[today(ctx)]!), average };
  if (ctx.now.getTime() - Date.parse(state.due) > CHECK_HOUR * HOUR + 5 * MINUTE)
    once(state, ctx, "prices", "今天的决策在等价格", "30 天的检查时价格还不齐");
  return null;
}

/** The instrument to sell, or in words why there is none. */
async function choose(
  ctx: Context,
  right: Right,
  average: Decimal,
  spots: Decimal[],
): Promise<Row | string> {
  const listed = await market(ctx, "public/instruments", {
    instType: "OPTION",
    instFamily: FAMILY,
  });
  const rows = listed.filter((r) => r.state === "live" && r.settleCcy === COIN);
  const now = Date.parse(today(ctx));
  const { least, most, target } = EXPIRY_DAYS;
  const [expiry] = rows
    .map((r) => ({ at: expiryOf(r.instId!), days: Math.floor((expiryOf(r.instId!) - now) / DAY) }))
    .filter((e) => e.days >= least && e.days <= most)
    .sort((a, b) => Math.abs(a.days - target) - Math.abs(b.days - target) || a.days - b.days);
  if (expiry === undefined) return "没有合适的到期日";
  const ofDay = rows.filter((r) => r.optType === right && expiryOf(r.instId!) === expiry.at);
  // The nearest that is out of the money at every price seen, and quoted well enough.
  for (const r of nearStrikes(ofDay, average)) {
    if (!spots.every((s) => outside(right, new Decimal(r.stk!), s))) continue;
    const fair = await quoted(ctx, r.instId!);
    if (fair) return r;
  }
  return "均线附近没有可以卖的虚值期权";
}

/** The few on each side of the average, the nearest first; one farther off is another trade than
 * this one. */
function nearStrikes(rows: Row[], average: Decimal): Row[] {
  const off = (r: Row): Decimal => new Decimal(r.stk!).minus(average);
  // Of two as near, the lower one.
  const nearest = (side: Row[]): Row[] =>
    side.sort((a, b) => off(a).abs().cmp(off(b).abs()) || off(a).cmp(off(b)));
  const below = nearest(rows.filter((r) => off(r).lte(0))).slice(0, STRIKES_PER_SIDE);
  const above = nearest(rows.filter((r) => off(r).gt(0))).slice(0, STRIKES_PER_SIDE);
  return nearest([...below, ...above]);
}

async function quoted(ctx: Context, instrument: string): Promise<boolean> {
  const [row] = await market(ctx, "market/ticker", { instId: instrument });
  const [bid, ask] = [new Decimal(row?.bidPx || 0), new Decimal(row?.askPx || 0)];
  if (bid.lte(0) || ask.lt(bid)) return false;
  return ask.minus(bid).div(ask.plus(bid).div(2)).mul(100).lte(MAX_SPREAD);
}

async function markOf(ctx: Context, instrument: string): Promise<Decimal | null> {
  const [row] = await market(ctx, "public/mark-price", { instType: "OPTION", instId: instrument });
  const mark = new Decimal(row?.markPx || 0);
  return mark.gt(0) ? mark : null;
}

async function book(ctx: Context, instrument: string, side: "asks" | "bids"): Promise<Level[]> {
  const books = await ctx.okx.readMarket({
    path: "/api/v5/market/books",
    query: { instId: instrument, sz: 50 },
  });
  const [row] = books as Record<string, string[][]>[];
  return (row?.[side] ?? [])
    .map((r): Level => [new Decimal(r[0]!), new Decimal(r[1]!)])
    .filter(([price]) => price.gt(0));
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

// What it says.

/** What it did about the day, and when; no time is in the words, which the engine writes in UTC. */
function said(state: Now, ctx: Context, text: string): void {
  state.decision = text;
  state.decidedAt = ctx.now.getTime();
}
/** The day's decision is made. */
function decide(state: Now, ctx: Context, text: string): void {
  state.due = "";
  said(state, ctx, text);
  ctx.log(text);
}
function rest(state: Now, ctx: Context, text: string): void {
  state.status = "watching";
  decide(state, ctx, text);
}
function skip(state: Now, ctx: Context, why: string): void {
  rest(state, ctx, `没有开仓：${why}`);
  ctx.notify("今天没有开仓", why);
}
/** At most once a day for each thing. */
function once(state: Now, ctx: Context, key: string, what: string, more: string): void {
  if (state.told[key] === today(ctx)) return;
  state.told[key] = today(ctx);
  ctx.notify(what, more);
}

// Names and numbers.

function sold({ held }: Pick<State, "held">): Held | null {
  return held.length === 1 && Number(held[0]!.size) < 0 ? held[0]! : null;
}
function plain(value: Decimal.Value): string {
  return new Decimal(value).toFixed();
}
function whole(value: Decimal.Value): string {
  return Number(new Decimal(value).toFixed(0)).toLocaleString("en-US");
}
function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}
function today(ctx: Context): string {
  return dayOf(ctx.now.getTime());
}
function parts(instrument: string): { day: string; strike: Decimal; right: Right } {
  const [, , day, strike, right] = instrument.split("-");
  return { day: day!, strike: new Decimal(strike!), right: right as Right };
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
/** Out of the money; a price right at the strike is not. */
function outside(right: Right, strike: Decimal, spot: Decimal): boolean {
  return right === "P" ? strike.lt(spot) : strike.gt(spot);
}
/** From where on a sold option costs more at expiry than it brought, both counted in coin. */
function risk(instrument: string, price: Decimal): string {
  const { strike, right } = parts(instrument);
  return right === "P"
    ? `到期价低于 ${whole(strike.div(price.plus(1)))} 开始亏，跌得越多亏得越多，没有上限。`
    : `到期价高于 ${whole(strike.div(new Decimal(1).minus(price)))} 开始亏，涨得越多亏得越多，最多亏掉名义本金。`;
}
