// Buys one BTC call about a month out when volatility is low, and sells it at a profit.
//
// An example of a strategy that trades: every order waits for the owner's signature. It counts in
// BTC, the coin these options are priced and settled in.
import Decimal from "decimal.js";
import type { Context, EndedOrder } from "sunshine";

interface Market {
  spot: Decimal;
  instrument: string | null;
  iv: number | null;
}
const DAY = 86_400_000;
const RIGHTS: Record<string, string> = { C: "看涨", P: "看跌" };
const plain = (value: Decimal.Value): string => new Decimal(value).toFixed();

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
/** Options end at 08:00 UTC of the day in their name. */
const expiryOf = (day: string): number =>
  Date.UTC(2000 + Number(day.slice(0, 2)), Number(day.slice(2, 4)) - 1, Number(day.slice(4)), 8);

export class Strategy {
  tick(ctx: Context): void {
    const market = this.market(ctx);
    if (ctx.state === "watching") this.maybeBuy(ctx, market);
    else if (ctx.state === "holding") this.maybeSell(ctx);
    this.show(ctx, market);
  }

  command(ctx: Context, name: string): void {
    if (name === "close_now" && ctx.state === "holding") this.sell(ctx, "你点了“立即平仓”。");
  }

  order(ctx: Context, order: EndedOrder): void {
    const { memory } = ctx;
    const filled = order.state === "filled";
    if (ctx.state === "opening") {
      if (filled) {
        memory.held = memory.asked;
        memory.cost = memory.asked.cost;
      }
      ctx.move(filled ? "bought" : "gave_up");
    } else if (ctx.state === "closing") {
      if (filled) {
        memory.banked = plain(new Decimal(memory.banked ?? 0).plus(memory.gain));
        delete memory.held;
      }
      ctx.move(filled ? "sold" : "kept");
    } else return;
    memory.quiet_until = ctx.now.getTime() + 3_600_000;
  }

  market(ctx: Context): Market {
    const spot = new Decimal(
      ctx.read("/api/v5/market/index-tickers", { instId: "BTC-USD" }).data[0].idxPx,
    );
    const calls = ctx
      .read("/api/v5/public/opt-summary", { instFamily: "BTC-USD" })
      .data.map((row: any) => {
        const [, , day, strike, right] = row.instId.split("-");
        const left = (expiryOf(day) - ctx.now.getTime()) / DAY;
        const iv = Math.round(Number(row.markVol) * 1000) / 10;
        return {
          instrument: row.instId,
          right,
          left,
          iv,
          off: spot.minus(strike).abs().toNumber(),
        };
      })
      .filter((c: any) => c.right === "C" && c.left > 7 && c.iv > 0)
      .sort((a: any, b: any) => Math.abs(a.left - 30) - Math.abs(b.left - 30) || a.off - b.off);
    return { spot, instrument: calls[0]?.instrument ?? null, iv: calls[0]?.iv ?? null };
  }

  /** The best price for one BTC, in BTC; null without a quote. */
  price(ctx: Context, instrument: string, side: "askPx" | "bidPx"): Decimal | null {
    const row = ctx.read("/api/v5/market/ticker", { instId: instrument }).data[0];
    const quote = new Decimal(row[side] || 0);
    return quote.gt(0) ? quote : null;
  }

  sizeOfOne(ctx: Context, instrument: string): { unit: Decimal; lot: Decimal } {
    const instFamily = instrument.split("-").slice(0, 2).join("-");
    const query = { instType: "OPTION", instFamily, instId: instrument };
    const row = ctx.read("/api/v5/public/instruments", query).data[0];
    return { unit: new Decimal(row.ctVal).mul(row.ctMult), lot: new Decimal(row.lotSz) };
  }

  busy(ctx: Context): boolean {
    const quiet = ctx.now.getTime() < (ctx.memory.quiet_until ?? 0);
    return quiet || Object.keys(ctx.orders).length > 0;
  }

  maybeBuy(ctx: Context, { instrument, iv }: Market): void {
    if (this.busy(ctx) || !ctx.opens || instrument === null || iv === null) return;
    if (iv >= ctx.params.buy_below) return;
    const price = this.price(ctx, instrument, "askPx");
    if (price === null) return;
    const { unit, lot } = this.sizeOfOne(ctx, instrument);
    const lots = new Decimal(ctx.params.budget).div(price.mul(unit).mul(lot)).floor();
    if (lots.lt(1)) return;
    const size = lots.mul(lot);
    ctx.propose(
      "open",
      { instrument, side: "buy", size: plain(size), price: plain(price) },
      `平值波动率 ${iv}%，低于你设的 ${ctx.params.buy_below}%。最多亏掉付的权利金。`,
      30,
    );
    ctx.memory.asked = {
      instrument,
      size: plain(size),
      unit: plain(unit),
      cost: plain(price.mul(size).mul(unit)),
    };
    ctx.move("proposed");
  }

  /** The price it could be sold at and what that brings; null without a quote. */
  value(ctx: Context): { price: Decimal; value: Decimal } | null {
    const { instrument, size, unit } = ctx.memory.held;
    const price = this.price(ctx, instrument, "bidPx");
    return price && { price, value: price.mul(size).mul(unit) };
  }

  maybeSell(ctx: Context): void {
    if (this.busy(ctx)) return;
    const now = this.value(ctx);
    if (now === null) return;
    const gain = now.value.div(ctx.memory.cost).mul(100).minus(100);
    const wanted = ctx.params.take_profit;
    if (gain.gte(wanted))
      this.sell(ctx, `已经赚了 ${gain.toFixed(0)}%，达到你设的止盈 ${wanted}%。`);
  }

  sell(ctx: Context, why: string): void {
    const now = this.value(ctx);
    if (now === null || Object.keys(ctx.orders).length)
      return ctx.notify("平仓单提不出来", "现在没有买价");
    const { instrument, size } = ctx.memory.held;
    ctx.propose("close", { instrument, side: "sell", size, price: plain(now.price) }, why, 15);
    ctx.memory.gain = plain(now.value.minus(ctx.memory.cost));
    ctx.move("proposed_close");
  }

  show(ctx: Context, market: Market): void {
    const { held, cost, banked } = ctx.memory;
    let funds: Decimal | null = new Decimal(ctx.params.capital).plus(banked ?? 0);
    const rows: string[][] = [];
    if (held) {
      const now = this.value(ctx);
      const worth = now === null ? "没有买价" : `${plain(now.value)} BTC`;
      rows.push([named(held.instrument), held.size, `${plain(cost)} BTC`, worth]);
      funds = now && funds.plus(now.value).minus(cost);
    }
    const price = `$${Math.round(market.spot.toNumber()).toLocaleString("en-US")}`;
    ctx.report({ price, position: rows });
    // Without a price for what it holds, what it has is not known: the last figure stands.
    if (funds !== null) ctx.metric("funds", funds);
    if (market.iv !== null) ctx.metric("iv", market.iv);
  }
}
