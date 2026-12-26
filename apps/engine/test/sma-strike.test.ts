// The option-selling strategy in the whole engine, with the owner at the phone. The figures it
// decides on are compared with those of the program it comes from in the pull request.
import { expect } from "bun:test";
import { inDays } from "./okx.ts";
import { folder, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const ID = "sma-strike";
const HELD = `BTC-USD-${inDays(6)}-98000-P`;
const own = (s: Stage): Json => s.front.record("strategy", ID);
const decision = (s: Stage): string => own(s).report?.decision ?? "";
const orders = (s: Stage): number => s.front.ids("order").length;
const body = (o: Json): Json => JSON.parse(o.shown.request.body);

/** Approves it at this time of the day (UTC), with as many contracts sold as said. */
async function begin(s: Stage, clock: string, sold: number): Promise<void> {
  if (sold) s.okx.positions.set(HELD, -sold);
  s.okx.equity = { BTC: ["0.5", "50000"] };
  const now = new Date();
  s.shift = (Date.parse(`${now.toISOString().slice(0, 10)}T${clock}Z`) - now.getTime()) / 1000;
  await s.open();
  const files = folder(ID);
  files["manifest.json"] = files["manifest.json"]!.replace('"every": 60', '"every": 1');
  await s.done(s.approve(await s.submit(files)));
}

play("a position sold elsewhere is taken over and held while its strike holds", async (s) => {
  s.okx.spot = 101_000;
  s.okx.gained = "0.0046579";
  await begin(s, "09:01", 50);
  await s.until(() => own(s).own === "holding" && decision(s).includes("继续持有"));
  await s.told("均线卖期权 接管了现有仓位\n卖出 BTC 98,000 看跌");
  expect(orders(s)).toBe(0);
  // The page's row ends in what the position made, and no figure runs to OKX's sixteen digits.
  const [row] = own(s).report.position;
  expect(row[0]).toMatch(/^卖出 BTC 98,000 看跌 \d+ 月 \d+ 日$/);
  expect(row.slice(1, 4)).toEqual(["50", "0.03", "0.04912"]);
  expect(row[4]).toMatch(/^\d\.\d 天$/);
  expect(row[5]).toBe("+0.00466 BTC");
  expect(decision(s)).toMatch(/^\d+ 月 \d+ 日继续持有：101,000 没有碰到行权价 98,000$/);
});

/** How the drawn line reads at a price: [gain, what is said there]. */
const drawnAt = (p: Json, price: number): [number, string] => {
  const near = (a: Json, b: Json) =>
    Math.abs(a.value[1] - price) <= Math.abs(b.value[1] - price) ? a : b;
  const { value, name } = [...p.gain, ...p.loss].reduce(near);
  return [value[0], name];
};

play("the page draws where a sold put wins and from where on it loses", async (s) => {
  s.okx.spot = 101_000;
  s.okx.gained = "0.0046579";
  await begin(s, "09:01", 50);
  await s.until(() => own(s).report?.payoff);
  const { payoff: p, sold, won, most } = own(s).report;
  expect(sold).toBe("yes");
  expect([won, most]).toEqual(["+0.00466 BTC", "0.015 BTC"]);
  // Half a coin sold at 0.03 brings 0.015 at most, and 98,000 / 1.03 is where that is used up.
  expect(p.marks.map((m: Json) => m.name)).toEqual([
    "95,146 开始亏",
    "98,000 止损价",
    "101,000 现在",
  ]);
  expect(p.ticks).toEqual([0, 0.015]);
  expect(p.now).toEqual([[0.004658, 101_000]]);
  expect(drawnAt(p, p.high)[0]).toBe(0.015);
  expect(drawnAt(p, 98_000)).toEqual([0.015, "到期价 98,000\n赚 0.0150 BTC"]);
  expect(drawnAt(p, 95_146)[1]).toBe("到期价 95,146\n不赚不亏");
  const [worst, said] = drawnAt(p, p.low);
  expect(worst).toBeCloseTo((0.03 - (98_000 - p.low) / p.low) * 0.5, 4);
  expect(said).toContain("亏 ");
});

play("a sold call loses above, and what was bought is drawn by nothing", async (s) => {
  const call = `BTC-USD-${inDays(6)}-104000-C`;
  s.okx.spot = 101_000;
  s.okx.positions.set(call, -50);
  await begin(s, "05:01", 0);
  await s.until(() => own(s).report?.payoff);
  const { payoff: p } = own(s).report;
  expect(p.marks[0].name).toBe("107,216 开始亏");
  expect(drawnAt(p, p.low)[0]).toBe(0.015);
  expect(drawnAt(p, p.high)[0]).toBeLessThan(0);
  s.okx.positions.set(call, 50);
  await s.until(() => own(s).report.sold === "no");
  expect(own(s).report.won).toBeNull();
  expect(own(s).report.payoff).toBeNull();
  expect(own(s).report.position[0][0]).toStartWith("买入 BTC 104,000 看涨");
});

play("a strike that is crossed is bought back, then the other side is sold", async (s) => {
  s.okx.spot = 97_000;
  await begin(s, "09:01", 50);
  const close = await s.order("waiting");
  expect(close).toMatchObject({ kind: "close", why: expect.stringContaining("碰到了行权价") });
  expect(body(close)).toMatchObject({ instId: HELD, side: "buy", sz: "50" });
  await s.done(s.sign(close));
  await s.order("filled");
  s.shift += 30;
  const open = await s.order("waiting");
  // The half coin it has, in contracts of 0.01, at the average and nearest to two weeks out.
  expect(open).toMatchObject({ kind: "open", why: expect.stringContaining("到期价高于") });
  expect(body(open)).toMatchObject({
    instId: `BTC-USD-${inDays(13)}-100000-C`,
    side: "sell",
    sz: "50",
  });
  await s.done(s.sign(open));
  await s.until(() => s.okx.sent.length === 2);
  await s.until(() => decision(s).includes("已卖出"));
  s.shift += 30;
  await s.until(() => own(s).own === "holding");
  await Bun.sleep(2000);
  expect([s.okx.sent.length, orders(s)]).toEqual([2, 2]);
  expect(s.front.said.filter((t) => t.includes("接管"))).toHaveLength(1);
  expect(s.front.of("log").filter((l) => l.level === "error")).toEqual([]);
});

play("an order that was not filled is asked again, one rejected not on that day", async (s) => {
  s.okx.spot = 103_000;
  s.okx.depth = 20;
  s.okx.mode = "no_fill";
  await begin(s, "09:01", 0);
  const first = await s.order("waiting");
  // The best price takes 20 of the 50, so it goes to the one after it.
  expect(body(first)).toMatchObject({
    instId: `BTC-USD-${inDays(13)}-100000-P`,
    px: (0.05 + 3000 / 103_000 - 0.003).toFixed(4),
    sz: "50",
  });
  await s.done(s.sign(first));
  await s.order("unfilled");
  s.shift += 30;
  const again = await s.order("waiting");
  expect(again.id).not.toBe(first.id);
  await s.done(s.ask("reject_order", again.id));
  await s.until(() => decision(s).includes("你拒绝了开仓"));
  s.shift += 300;
  await Bun.sleep(2500);
  expect(orders(s)).toBe(2);
  expect(own(s).own).toBe("watching");
});

play("a loss past the limit asks to close at once and opens nothing until cleared", async (s) => {
  s.okx.spot = 99_000;
  s.okx.gained = "-0.1";
  await begin(s, "05:01", 50);
  const urgent = await s.order("waiting");
  expect(urgent).toMatchObject({ kind: "close", why: expect.stringContaining("浮亏") });
  expect(own(s).report.halted).toBe("yes");
  await s.done(s.ask("reject_order", urgent.id));
  await s.until(() => own(s).own === "holding");
  // A no stands until the day's check, and does not stand in its way.
  s.shift += 300;
  await Bun.sleep(2500);
  expect(orders(s)).toBe(1);
  s.okx.nine = 97_000;
  s.shift += 4 * 3600;
  const due = await s.order("waiting");
  expect(due.why).toContain("碰到了行权价");
  await s.done(s.sign(due));
  await s.order("filled");
  s.shift += 120;
  await s.until(() => decision(s).includes("已停手"));
  s.okx.gained = "0";
  await s.done(s.ask("command", ID, { name: "clear_halt", value: null }));
  await s.until(() => own(s).report.halted === "no");
});

play("closing by hand survives a restart and is sent once", async (s) => {
  s.okx.spot = 101_000;
  await begin(s, "05:01", 50);
  await s.until(() => own(s).own === "holding");
  expect(own(s).report.planned).toBe("no");
  await s.done(s.ask("command", ID, { name: "close_now", value: null }));
  const o = await s.order("waiting");
  await s.until(() => own(s).report.planned === "yes");
  expect(own(s).report.closing).toBe("你点了“立即平仓”");
  await s.crash();
  await s.up();
  await s.done(s.sign(o));
  await s.order("filled");
  s.shift += 120;
  await s.until(() => own(s).own === "watching");
  await s.until(() => own(s).report.planned === "no");
  expect(s.okx.sent).toHaveLength(1);
});

play("an account that cannot be read is not an empty one, and an odd one is left", async (s) => {
  s.okx.spot = 101_000;
  await begin(s, "05:01", 50);
  await s.until(() => own(s).own === "holding");
  s.okx.account_code = "50013";
  s.okx.nine = 90_000;
  s.shift += 4 * 3600 + 300;
  await s.logged("OKX 50013");
  expect([own(s).own, orders(s)]).toEqual(["holding", 0]);
  s.okx.positions.set(`BTC-USD-${inDays(6)}-90000-P`, -1);
  s.okx.account_code = "0";
  await s.told("均线卖期权 先不动，等你看一下账户");
  await Bun.sleep(2000);
  expect(orders(s)).toBe(0);
});
