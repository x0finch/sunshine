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
  quiet_until: number;
  funds: number;
  summary: string;
  iv: number | null;
  spot: number;
}
type Now = State & Readonly<Owned>;
type On<K extends Action["type"]> = Action & { type: K };
type Moves = { [K in Action["type"]]?: (state: Now, action: On<K>, ctx: Context) => void };

export const initial: State = {
  ...{ status: "watching", asked: null, held: null, worth: null, banked: "0", quiet_until: 0 },
  ...{ funds: 0, summary: "等机会", iv: null, spot: 0 },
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
  opening: { start: followAgain, look: readMarket, close: nothingToClose, order_ended: opened },
  holding: { look: lookToSell, close: closeNow },
  closing: { start: followAgain, look: readMarket, close: nothingToClose, order_ended: closed },
};

export const reducer: Reducer<State> = (state, action, ctx) => {
  const go = <K extends Action["type"]>(type: K, it: On<K>) =>
    machine[state.status][type]?.(state, it, ctx);
  go(action.type, action);
  if (action.type === "start") return;
  value(state, ctx);
  state.summary = SUMMARY[state.status];
};

/** Started anew while it waits for an order: only it knows which, and nobody follows it instead. */
function followAgain(state: Now, _: Action, ctx: Context): void {
  if (state.asked) ctx.okx.followOrder({ orderId: state.asked.id });
}

function lookToBuy(state: Now, action: Action, ctx: Context): void {
  maybeBuy(state, ctx, readMarket(state, action, ctx));
}

function lookToSell(state: Now, action: Action, ctx: Context): void {
  const instrument = readMarket(state, action, ctx);
  if (!over(state.held!, ctx)) return maybeSell(state, ctx);
  // It ended while it was held; what it was worth last is what it made.
  settle(state);
  maybeBuy(state, ctx, instrument);
}

function closeNow(state: Now, { share }: On<"close">, ctx: Context): void {
  sell(state, ctx, "你点了“平仓”。", share);
}

function nothingToClose(_: Now, __: Action, ctx: Context): void {
  ctx.notify("没有平仓", "现在没有可以平的仓位");
}

/** Reads the market into the state, and gives the call it would buy. */
function readMarket(state: Now, _: Action, ctx: Context): string | null {
  const [index] = ctx.okx.readMarket({
    path: "/api/v5/market/index-tickers",
    query: { instId: "BTC-USD" },
  }) as {
    idxPx: string;
  }[];
  state.spot = Number(index!.idxPx);
  const options = ctx.okx.readMarket({
    path: "/api/v5/public/opt-summary",
    query: { instFamily: "BTC-USD" },
  }) as {
    instId: string;
    markVol: string;
  }[];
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
function quote(ctx: Context, instrument: string, side: "askPx" | "bidPx"): Decimal | null {
  const [row] = ctx.okx.readMarket({
    path: "/api/v5/market/ticker",
    query: { instId: instrument },
  }) as {
    askPx: string;
    bidPx: string;
  }[];
  const price = new Decimal(row?.[side] || 0);
  return price.gt(0) ? price : null;
}

function maybeBuy(state: Now, ctx: Context, instrument: string | null): void {
  if (ctx.now.getTime() < state.quiet_until || !ctx.okx.opens) return;
  if (instrument === null || state.iv === null || state.iv >= state.buy_below) return;
  const price = quote(ctx, instrument, "askPx");
  if (price === null) return;
  const instFamily = instrument.split("-").slice(0, 2).join("-");
  const query = { instType: "OPTION", instFamily, instId: instrument };
  const [made] = ctx.okx.readMarket({ path: "/api/v5/public/instruments", query }) as {
    ctVal: string;
    ctMult: string;
    lotSz: string;
  }[];
  const unit = new Decimal(made!.ctVal).mul(made!.ctMult);
  const lots = new Decimal(state.budget).div(price.mul(unit).mul(made!.lotSz)).floor();
  if (lots.lt(1)) return;
  const size = lots.mul(made!.lotSz);
  const order = { instrument, side: "buy" as const, size: plain(size), price: plain(price) };
  const why = `平值波动率 ${state.iv}%，低于你设的 ${state.buy_below}%。最多亏掉付的权利金。`;
  const { orderId } = ctx.okx.proposeOrder({ kind: "open", order, why, minutes: 30 });
  const cost = plain(price.mul(size).mul(unit));
  state.asked = { id: orderId, instrument, size: plain(size), unit: plain(unit), cost };
  state.status = "opening";
}

function maybeSell(state: Now, ctx: Context): void {
  if (ctx.now.getTime() < state.quiet_until) return;
  value(state, ctx);
  if (state.worth === null) return;
  const gain = new Decimal(state.worth).div(state.held!.cost).mul(100).minus(100);
  if (gain.gte(state.take_profit))
    sell(state, ctx, `已经赚了 ${gain.toFixed(0)}%，达到你设的止盈 ${state.take_profit}%。`, 100);
}

function sell(state: Now, ctx: Context, why: string, share: number): void {
  const { instrument, size, unit } = state.held!;
  const price = quote(ctx, instrument, "bidPx");
  if (price === null) return ctx.notify("平仓单提不出来", "现在没有买价");
  // A part of it is whole contracts, and one at least.
  const part = Decimal.max(1, new Decimal(size).mul(share).div(100).floor());
  const sold = plain(Decimal.min(part, size));
  const order = { instrument, side: "sell" as const, size: sold, price: plain(price) };
  const { orderId } = ctx.okx.proposeOrder({ kind: "close", order, why, minutes: 15 });
  const cost = plain(price.mul(sold).mul(unit));
  state.asked = { id: orderId, instrument, size: sold, unit, cost };
  state.status = "closing";
}

function opened(state: Now, { order }: On<"order_ended">, ctx: Context): void {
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

function closed(state: Now, { order }: On<"order_ended">, ctx: Context): void {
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
  state.quiet_until = ctx.now.getTime() + 3_600_000;
}

const over = (held: Held, ctx: Context): boolean =>
  expiryOf(held.instrument.split("-")[2]!) <= ctx.now.getTime();
function settle(state: Now): void {
  state.banked = plain(new Decimal(state.banked).plus(state.worth ?? 0).minus(state.held!.cost));
  state.held = null;
  state.status = "watching";
}

/** Without a price for what it holds, what it has is not known: the last figure stands. */
function value(state: Now, ctx: Context): void {
  const { held } = state;
  const price = held && !over(held, ctx) ? quote(ctx, held.instrument, "bidPx") : null;
  if (held && price === null) return;
  state.worth = held && price ? plain(price.mul(held.size).mul(held.unit)) : null;
  state.funds = new Decimal(state.capital)
    .plus(state.banked)
    .plus(state.worth ?? 0)
    .minus(held?.cost ?? 0)
    .toNumber();
}
