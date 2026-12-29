// An agent's desk: the agent decides, this code keeps it to what the owner set.
//
// It hears the action `idea` with {do: "nothing" | "buy" | "sell", why: "...",
// instrument: "BTC-USD-...-C", size: "1"}. It buys only BTC options, within the budget and the day's
// count, and sells only what it holds. It counts in BTC, the coin these options are priced and
// settled in. It needs no states: an order that is out is `asked`, and there is one at a time.
import Decimal from "decimal.js";
import type { Context, EndedOrder, Owned, Reducer } from "sunshine";

type Order = Parameters<Context["okx"]["proposeOrder"]>[0]["order"];

interface Held {
  size: string;
  cost: string;
  worth: string | null;
}
interface State {
  asked: { id: string; do: "buy" | "sell"; instrument: string; size: string; cost: string } | null;
  held: Record<string, Held>;
  banked: string;
  ideas: { why: string; result: string }[];
  count: { day: string; orders: number };
  funds: number;
  summary: string;
}
type Now = State & Readonly<Owned>;
export const initial: State = {
  ...{ asked: null, held: {}, banked: "0", ideas: [], count: { day: "", orders: 0 } },
  ...{ funds: 0, summary: "等 Agent" },
};

const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();

export const reducer: Reducer<State> = async (state, action, ctx) => {
  if (action.type === "start") {
    if (state.asked) await ctx.okx.followOrder({ orderId: state.asked.id });
    return;
  }
  const day = ctx.now.toISOString().slice(0, 10);
  if (state.count.day !== day) state.count = { day, orders: 0 };
  if (action.type === "idea") await hear(state, action.from, action.message, ctx);
  if (action.type === "order_ended") ended(state, action.order);
  await value(state, ctx);
  state.summary = state.asked ? "等你签名" : "等 Agent";
};

type Said = Record<string, unknown>;
async function hear(state: Now, from: string, message: Said, ctx: Context): Promise<void> {
  const why = (typeof message.why === "string" ? message.why : "").trim().slice(0, 300);
  if (!why) return ctx.log(`${from} 没有说理由，没有理会`);
  let result: string;
  try {
    result = await answer(state, message, `${from}：${why}`, ctx);
  } catch (e) {
    // The platform's own refusal is an error too; the agent reads why in the list.
    result = `没有提单：${(e as Error).message}`;
  }
  state.ideas = [{ why, result }, ...state.ideas].slice(0, 20);
  ctx.log(`${from}：${why}（${result}）`);
}

async function answer(state: Now, message: Said, why: string, ctx: Context): Promise<string> {
  const { do: what, instrument, size } = message;
  if (what === "nothing") return "不动";
  if (what !== "buy" && what !== "sell") return `看不懂：${JSON.stringify(what)}`;
  if (typeof instrument !== "string" || !instrument.startsWith("BTC-USD-"))
    return "只做 BTC 的币本位期权";
  if (state.asked) return "上一张单还没有结束";
  if (state.count.orders >= state.per_day) return "今天提的单够多了";
  const { price, unit } = await quote(ctx, instrument, what === "buy" ? "askPx" : "bidPx");
  if (price === null) return "这个合约现在没有报价";
  const many = plain(String(size));
  const cost = price.mul(unit).mul(many);
  if (what === "buy" && cost.gt(state.budget))
    return `要花 ${plain(cost)} BTC，超过你设的 ${state.budget} BTC`;
  const order: Order = { instrument, side: what, size: many, price: plain(price) };
  const kind = what === "buy" ? "open" : "close";
  const { orderId: id } = await ctx.okx.proposeOrder({ kind, order, why, minutes: 30 });
  state.asked = { id, do: what, instrument, size: many, cost: plain(cost) };
  state.count.orders += 1;
  return `提了 #${id}`;
}

function ended(state: Now, order: EndedOrder): void {
  const { asked, held } = state;
  if (asked?.id !== order.id) return;
  state.asked = null;
  if (order.result !== "filled") return;
  const had = held[asked.instrument] ?? { size: "0", cost: "0", worth: null };
  const [size, cost] = [new Decimal(had.size), new Decimal(had.cost)];
  if (asked.do === "buy") {
    const more = { size: plain(size.plus(asked.size)), cost: plain(cost.plus(asked.cost)) };
    held[asked.instrument] = { ...more, worth: null };
    return;
  }
  const sold = cost.mul(asked.size).div(size);
  state.banked = plain(new Decimal(state.banked).plus(asked.cost).minus(sold));
  if (size.lte(asked.size)) delete held[asked.instrument];
  else {
    const left = { size: plain(size.minus(asked.size)), cost: plain(cost.minus(sold)) };
    held[asked.instrument] = { ...left, worth: null };
  }
}

/** The best price of one BTC in BTC, and how many BTC one contract is. */
async function quote(ctx: Context, instrument: string, side: "askPx" | "bidPx") {
  const ticker = await ctx.okx.readMarket({
    path: "/api/v5/market/ticker",
    query: { instId: instrument },
  });
  const [row] = ticker as { askPx: string; bidPx: string }[];
  const instFamily = instrument.split("-").slice(0, 2).join("-");
  const query = { instType: "OPTION", instFamily, instId: instrument };
  const instruments = await ctx.okx.readMarket({ path: "/api/v5/public/instruments", query });
  const [made] = instruments as { ctVal: string; ctMult: string }[];
  const price = new Decimal(row?.[side] || 0);
  return {
    price: price.gt(0) ? price : null,
    unit: new Decimal(made!.ctVal).mul(made!.ctMult),
  };
}

async function value(state: Now, ctx: Context): Promise<void> {
  let funds: Decimal | null = new Decimal(state.capital).plus(state.banked);
  for (const [instrument, had] of Object.entries(state.held)) {
    const { price, unit } = await quote(ctx, instrument, "bidPx");
    had.worth = price && plain(price.mul(unit).mul(had.size));
    funds = funds && had.worth ? funds.plus(had.worth).minus(had.cost) : null;
  }
  // Without a price for what it holds, what it has is not known: the last figure stands.
  if (funds !== null) state.funds = funds.toNumber();
}
