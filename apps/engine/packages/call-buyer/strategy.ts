// Buys one BTC call about a month out when volatility is low, and sells it at a profit.
//
// An example of a strategy that trades: every order waits for the owner's signature. It counts in
// BTC, the coin these options are priced and settled in.
import Decimal from "decimal.js";
import type { Action, Context, Owned, Reducer } from "sunshine";

interface Held {
  instrument: string;
  size: string;
  /** How many BTC one contract is. */
  unit: string;
  cost: string;
}
type Status = "watching" | "opening" | "holding" | "closing";
interface State {
  status: Status;
  /** The order that is out, and what it would bring or give away. */
  asked: (Held & { id: string }) | null;
  held: Held | null;
  /** What it could be sold for now, in BTC; null without a quote. */
  worth: string | null;
  banked: string;
  quietUntil: number;
  funds: number;
  summary: string;
  iv: number | null;
  spot: number;
  /** Why it bought what it holds, in the reader's words; empty while it holds nothing. */
  why: string;
}
type Now = State & Readonly<Owned>;
type On<K extends Action["type"]> = Action & { type: K };
type Move<K extends Action["type"]> = (
  state: Now,
  action: On<K>,
  ctx: Context,
) => void | Promise<void>;
type Moves = { [K in Action["type"]]?: Move<K> };

export const initial: State = {
  ...{ status: "watching", asked: null, held: null, worth: null, banked: "0", quietUntil: 0 },
  ...{ funds: 0, summary: "等机会", iv: null, spot: 0, why: "" },
};

const DAY = 86_400_000;
const SUMMARY = { watching: "等机会", opening: "等开仓", holding: "持仓中", closing: "等平仓" };
const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();
/** Options end at 08:00 UTC of the day in their name. */
const expiryOf = (day: string): number =>
  Date.UTC(2000 + Number(day.slice(0, 2)), Number(day.slice(2, 4)) - 1, Number(day.slice(4)), 8);

// What it does in each state when something happens. What is not here is ignored there.
const machine: Record<Status, Moves> = {
  watching: { look: lookToBuy, close: nothingToClose },
  opening: { start: followAgain, look: lookOnly, close: nothingToClose, orderEnded: opened },
  holding: { look: lookToSell, close: closeNow },
  closing: { start: followAgain, look: lookOnly, close: nothingToClose, orderEnded: closed },
};

export const reducer: Reducer<State> = async (state, action, ctx) => {
  const go = <K extends Action["type"]>(type: K, it: On<K>) =>
    machine[state.status][type]?.(state, it, ctx);
  await go(action.type, action);
  // It looks as soon as it starts, and then at its times.
  if (action.type === "start") await go("look", { type: "look" });
  if (action.type === "start") return;
  await value(state, ctx);
  state.summary = SUMMARY[state.status];
};

/** Started anew while it waits for an order: only it knows which, and nobody follows it instead. */
async function followAgain(state: Now, _: Action, ctx: Context): Promise<void> {
  if (state.asked) await ctx.okx.followOrder({ orderId: state.asked.id });
}

async function lookOnly(state: Now, _: Action, ctx: Context): Promise<void> {
  await readMarket(state, ctx);
}

async function lookToBuy(state: Now, _: Action, ctx: Context): Promise<void> {
  const instrument = await readMarket(state, ctx);
  await maybeBuy(state, ctx, instrument);
}

async function lookToSell(state: Now, _: Action, ctx: Context): Promise<void> {
  const instrument = await readMarket(state, ctx);
  if (!over(state.held!, ctx)) return maybeSell(state, ctx);
  // It ended while it was held; what it was worth last is what it made.
  settle(state);
  await maybeBuy(state, ctx, instrument);
}

async function closeNow(state: Now, { share }: On<"close">, ctx: Context): Promise<void> {
  await sell(state, ctx, "你点了“平仓”。", share);
}

function nothingToClose(_: Now, __: Action, ctx: Context): void {
  ctx.notify("没有平仓", "现在没有可以平的仓位");
}

/** Reads the market into the state, and gives the call it would buy. */
async function readMarket(state: Now, ctx: Context): Promise<string | null> {
  const tickers = await ctx.okx.readMarket({
    path: "/api/v5/market/index-tickers",
    query: { instId: "BTC-USD" },
  });
  const [index] = tickers as { idxPx: string }[];
  state.spot = Number(index!.idxPx);
  const summary = await ctx.okx.readMarket({
    path: "/api/v5/public/opt-summary",
    query: { instFamily: "BTC-USD" },
  });
  const options = summary as { instId: string; markVol: string }[];
  const [best] = options
    .map(({ instId, markVol }) => {
      const [, , day, strike, right] = instId.split("-") as string[];
      return {
        ...{ instId, right, iv: Math.round(Number(markVol) * 1000) / 10 },
        left: (expiryOf(day!) - ctx.now.getTime()) / DAY,
        off: Math.abs(state.spot - Number(strike)),
      };
    })
    .filter((c) => c.right === "C" && c.left > 7 && c.iv > 0)
    .sort((a, b) => Math.abs(a.left - 30) - Math.abs(b.left - 30) || a.off - b.off);
  state.iv = best?.iv ?? null;
  return best?.instId ?? null;
}

/** The best price for one BTC, in BTC; null without a quote. */
type Side = "askPx" | "bidPx";
async function quote(ctx: Context, instrument: string, side: Side): Promise<Decimal | null> {
  const query = { instId: instrument };
  const ticker = await ctx.okx.readMarket({ path: "/api/v5/market/ticker", query });
  const [row] = ticker as { askPx: string; bidPx: string }[];
  const price = new Decimal(row?.[side] || 0);
  return price.gt(0) ? price : null;
}

async function maybeBuy(state: Now, ctx: Context, instrument: string | null): Promise<void> {
  if (ctx.now.getTime() < state.quietUntil) return;
  if (instrument === null || state.iv === null || state.iv >= state.buyBelow) return;
  const price = await quote(ctx, instrument, "askPx");
  if (price === null) return;
  const instFamily = instrument.split("-").slice(0, 2).join("-");
  const query = { instType: "OPTION", instFamily, instId: instrument };
  const instruments = await ctx.okx.readMarket({ path: "/api/v5/public/instruments", query });
  const [made] = instruments as { ctVal: string; ctMult: string; lotSz: string }[];
  const unit = new Decimal(made!.ctVal).mul(made!.ctMult);
  const lots = new Decimal(state.budget).div(price.mul(unit).mul(made!.lotSz)).floor();
  if (lots.lt(1)) return;
  const size = lots.mul(made!.lotSz);
  const order = { instrument, side: "buy" as const, size: plain(size), price: plain(price) };
  const why = `平值波动率 ${state.iv}%，低于你设的 ${state.buyBelow}%。最多亏掉付的权利金。`;
  let orderId: string;
  try {
    const proposed = await ctx.okx.proposeOrder({ kind: "open", order, why, minutes: 30 });
    orderId = proposed.orderId;
  } catch (e) {
    // Refused, as while the owner paused opening: it looks again next time.
    return ctx.log(`没有提开仓单：${e instanceof Error ? e.message : String(e)}`);
  }
  const cost = plain(price.mul(size).mul(unit));
  state.asked = { id: orderId, instrument, size: plain(size), unit: plain(unit), cost };
  state.status = "opening";
  const day = `${ctx.now.getUTCMonth() + 1} 月 ${ctx.now.getUTCDate()} 日`;
  state.why = `${day}：平值波动率 ${state.iv}%，低于你设的 ${state.buyBelow}%，期权比平时便宜，所以花 ${cost} BTC 买入。`;
}

async function maybeSell(state: Now, ctx: Context): Promise<void> {
  if (ctx.now.getTime() < state.quietUntil) return;
  await value(state, ctx);
  if (state.worth === null) return;
  const gain = new Decimal(state.worth).div(state.held!.cost).mul(100).minus(100);
  if (gain.lt(state.takeProfit)) return;
  const why = `已经赚了 ${gain.toFixed(0)}%，达到你设的止盈 ${state.takeProfit}%。`;
  await sell(state, ctx, why, 100);
}

async function sell(state: Now, ctx: Context, why: string, share: number): Promise<void> {
  const { instrument, size, unit } = state.held!;
  const price = await quote(ctx, instrument, "bidPx");
  if (price === null) return ctx.notify("平仓单提不出来", "现在没有买价");
  // A part of it is whole contracts, and one at least.
  const part = Decimal.max(1, new Decimal(size).mul(share).div(100).floor());
  const sold = plain(Decimal.min(part, size));
  const order = { instrument, side: "sell" as const, size: sold, price: plain(price) };
  const { orderId } = await ctx.okx.proposeOrder({ kind: "close", order, why, minutes: 15 });
  const cost = plain(price.mul(sold).mul(unit));
  state.asked = { id: orderId, instrument, size: sold, unit, cost };
  state.status = "closing";
}

function opened(state: Now, { order }: On<"orderEnded">, ctx: Context): void {
  const { asked } = state;
  if (asked?.id !== order.id) return;
  rest(state, ctx);
  if (order.result !== "filled") {
    state.status = "watching";
    return;
  }
  const { id: _, ...bought } = asked;
  state.held = bought;
  state.status = "holding";
}

function closed(state: Now, { order }: On<"orderEnded">, ctx: Context): void {
  const { asked, held } = state;
  if (asked?.id !== order.id) return;
  rest(state, ctx);
  state.status = "holding";
  if (order.result !== "filled" || held === null) return;
  const cost = new Decimal(held.cost).mul(asked.size).div(held.size);
  state.banked = plain(new Decimal(state.banked).plus(asked.cost).minus(cost));
  const left = new Decimal(held.size).minus(asked.size);
  if (left.gt(0)) {
    state.held = { ...held, size: plain(left), cost: plain(new Decimal(held.cost).minus(cost)) };
    return;
  }
  state.held = null;
  state.status = "watching";
}

/** An order ended: nothing new is proposed for an hour. */
function rest(state: Now, ctx: Context): void {
  state.asked = null;
  state.quietUntil = ctx.now.getTime() + 3_600_000;
}

const over = (held: Held, ctx: Context): boolean =>
  expiryOf(held.instrument.split("-")[2]!) <= ctx.now.getTime();
function settle(state: Now): void {
  state.banked = plain(new Decimal(state.banked).plus(state.worth ?? 0).minus(state.held!.cost));
  state.held = null;
  state.status = "watching";
}

/** Without a price for what it holds, what it has is not known: the last figure stands. */
async function value(state: Now, ctx: Context): Promise<void> {
  const { held } = state;
  let price: Decimal | null = null;
  if (held && !over(held, ctx)) price = await quote(ctx, held.instrument, "bidPx");
  if (held && price === null) return;
  state.worth = held && price ? plain(price.mul(held.size).mul(held.unit)) : null;
  state.funds = new Decimal(state.capital)
    .plus(state.banked)
    .plus(state.worth ?? 0)
    .minus(held?.cost ?? 0)
    .toNumber();
}
