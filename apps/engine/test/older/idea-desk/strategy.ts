// An agent's desk: the agent decides, this code keeps it to what the owner set.
//
// It hears {do: "nothing" | "buy" | "sell", why: "...", instrument: "BTC-USD-...-C", size: "1"}. It
// buys only BTC options, within the budget and the day's count, and sells only what it holds. It
// counts in BTC, the coin these options are priced and settled in.
import Decimal from "decimal.js";
import type { Context, EndedOrder } from "sunshine";

const RIGHTS: Record<string, string> = { C: "看涨", P: "看跌" };
const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();
const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/** BTC-USD-270121-100000-C as a person says it. */
function named(instrument: string): string {
  const [coin, , day, strike, right] = instrument.split("-") as [
    string,
    string,
    string,
    string,
    string,
  ];
  return `${coin} ${Number(strike).toLocaleString("en-US")} ${RIGHTS[right]} ${Number(day.slice(2, 4))} 月 ${Number(day.slice(4))} 日`;
}

export class Strategy {
  hear(ctx: Context, sender: string, message: Record<string, any>): void {
    const why = String(message.why ?? "")
      .trim()
      .slice(0, 300);
    if (!why) return ctx.log(`${sender} 没有说理由，没有理会`);
    const result = this.answer(ctx, message, `${sender}：${why}`);
    ctx.memory.ideas = [[why, result], ...(ctx.memory.ideas ?? [])].slice(0, 20);
    ctx.log(`${sender}：${why}（${result}）`);
    this.tick(ctx);
  }

  answer(ctx: Context, message: Record<string, any>, why: string): string {
    const action = message.do;
    if (action === "nothing") return "不动";
    if (action !== "buy" && action !== "sell") return `看不懂：${action}`;
    try {
      return this.propose(ctx, action, message, why);
    } catch (e) {
      // The platform's own refusal is an error too; the agent reads why in the table.
      return `没有提单：${(e as Error).message}`;
    }
  }

  order(ctx: Context, order: EndedOrder): void {
    const { asked } = ctx.memory;
    delete ctx.memory.asked;
    if (order.state === "filled" && asked) {
      const held = (ctx.memory.held ??= {});
      const had = held[asked.instrument] ?? { size: "0", cost: "0" };
      const [before, cost] = [new Decimal(had.size), new Decimal(had.cost)];
      if (asked.do === "buy")
        held[asked.instrument] = {
          size: plain(before.plus(asked.size)),
          cost: plain(cost.plus(asked.cost)),
        };
      else {
        const sold = cost.mul(asked.size).div(before);
        const banked = new Decimal(ctx.memory.banked ?? 0).plus(asked.cost).minus(sold);
        ctx.memory.banked = plain(banked);
        if (before.lte(asked.size)) delete held[asked.instrument];
        else
          held[asked.instrument] = {
            size: plain(before.minus(asked.size)),
            cost: plain(cost.minus(sold)),
          };
      }
    }
    ctx.move("ended");
    this.tick(ctx);
  }

  tick(ctx: Context): void {
    let funds: Decimal | null = new Decimal(ctx.params.capital).plus(ctx.memory.banked ?? 0);
    const rows: string[][] = [];
    for (const [name, had] of Object.entries<any>(ctx.memory.held ?? {})) {
      const { price, unit } = this.price(ctx, name, "bidPx");
      const value = price && price.mul(unit).mul(had.size);
      const now = value === null ? "没有买价" : `${plain(value)} BTC`;
      rows.push([named(name), had.size, `${plain(had.cost)} BTC`, now]);
      funds = funds && value && funds.plus(value).minus(had.cost);
    }
    ctx.report({ today: this.today(ctx), ideas: ctx.memory.ideas ?? [], position: rows });
    // Without a price for what it holds, what it has is not known: the last figure stands.
    if (funds !== null) ctx.metric("funds", funds);
  }

  today(ctx: Context): number {
    const [day, count] = ctx.memory.count ?? ["", 0];
    return day === dayOf(ctx.now) ? count : 0;
  }

  /** The best price of one BTC in BTC, and how many BTC one contract is. */
  price(ctx: Context, instrument: string, side: "askPx" | "bidPx") {
    const quote = ctx.read("/api/v5/market/ticker", { instId: instrument }).data[0][side];
    const instFamily = instrument.split("-").slice(0, 2).join("-");
    const query = { instType: "OPTION", instFamily, instId: instrument };
    const row = ctx.read("/api/v5/public/instruments", query).data[0];
    const price = new Decimal(quote || 0);
    return { price: price.gt(0) ? price : null, unit: new Decimal(row.ctVal).mul(row.ctMult) };
  }

  propose(ctx: Context, action: "buy" | "sell", message: Record<string, any>, why: string): string {
    const [instrument, size] = [String(message.instrument), new Decimal(message.size)];
    if (!instrument.startsWith("BTC-USD-")) return "只做 BTC 的币本位期权";
    if (this.today(ctx) >= ctx.params.per_day) return "今天提的单够多了";
    const { price, unit } = this.price(ctx, instrument, action === "buy" ? "askPx" : "bidPx");
    if (price === null) return "这个合约现在没有报价";
    const cost = price.mul(unit).mul(size);
    if (action === "buy" && cost.gt(ctx.params.budget))
      return `要花 ${plain(cost)} BTC，超过你设的 ${ctx.params.budget} BTC`;
    const order = { instrument, side: action, size: plain(size), price: plain(price) };
    const id = ctx.propose(action === "buy" ? "open" : "close", order, why, 30);
    ctx.memory.asked = { do: action, instrument, size: plain(size), cost: plain(cost) };
    ctx.memory.count = [dayOf(ctx.now), this.today(ctx) + 1];
    ctx.move("proposed");
    return `提了 #${id}`;
  }
}
