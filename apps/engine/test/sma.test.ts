// The strategy the owner runs: one option sold at the 30-day average, in the whole engine, with the
// owner at the phone and a stand-in for OKX.
import { expect } from "bun:test";
import { inDays } from "./okx.ts";
import { folder, play, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const ID = "sma-strike";
const HELD = `BTC-USD-${inDays(6)}-98000-P`;
const own = (s: Stage): Json => s.front.record("strategy", ID);
const now = (s: Stage): Json => own(s).report ?? {};
const decision = (s: Stage): string => now(s).decision ?? "";
const orders = (s: Stage): number => s.front.ids("order").length;
const body = (o: Json): Json => JSON.parse(o.shown.request.body);
const command = (s: Stage, name: string) => s.done(s.ask("command", ID, { name, value: {} }));

/** Approves it a moment before this hour (UTC), with as many contracts sold as said. */
async function begin(s: Stage, hour: number, sold: number): Promise<void> {
  if (sold) s.okx.positions.set(HELD, -sold);
  s.okx.equity = { BTC: ["0.5", "50000"] };
  const at = new Date();
  const before = new Date(at);
  before.setUTCHours(hour, -1, 0, 0);
  s.shift = (before.getTime() - at.getTime()) / 1000;
  await s.open();
  await s.done(s.approve(await s.submit(folder(ID))));
  await s.ticking(() => now(s).average);
}
/** The newest order once it is in this state, the clock put forward a minute at a time meanwhile:
 * the strategy does its work at its ticks, which come every minute. */
const order = (s: Stage, state: string): Promise<Json> =>
  s.ticking(() => {
    const newest = s.front.ids("order").sort((a, b) => Number(b) - Number(a))[0];
    const o = newest && s.front.record("order", newest);
    return o && o.state === state ? o : null;
  });
const told = (s: Stage, words: string): Promise<true> =>
  s.ticking(() => s.front.said.some((t) => t.includes(words)) || null) as Promise<true>;
/** The clock strikes the hour. */
const strike = (s: Stage) => (s.shift += 90);

play("a position sold elsewhere is taken over and held while its strike holds", async (s) => {
  s.okx.spot = 101_000;
  s.okx.gained = "0.0046579";
  await begin(s, 9, 50);
  await s.ticking(() => now(s).status === "holding");
  await told(s, "均线卖期权 接管了现有仓位\n卖出 BTC 98,000 看跌");
  strike(s);
  await s.ticking(() => decision(s).includes("继续持有"));
  expect(decision(s)).toMatch(/^\d+ 月 \d+ 日继续持有：101,000 没有碰到行权价 98,000$/);
  expect(orders(s)).toBe(0);
  // What the page draws from: half a coin, sold at 0.03.
  expect(now(s).held).toEqual([
    {
      ...{ instrument: HELD, isolated: false, size: "-50", price: "0.03", gain: "0.0046579" },
      ...{ mark: "0.0491234567890123", unit: "0.01" },
    },
  ]);
  expect(own(s).overview).toEqual([
    { label: "权益", value: 0.5, unit: "BTC" },
    { label: "现状", value: "持仓中", unit: "" },
  ]);
});

play("a strike that is crossed is bought back, then the other side is sold", async (s) => {
  s.okx.spot = 97_000;
  await begin(s, 9, 50);
  await s.ticking(() => now(s).status === "holding");
  expect(orders(s)).toBe(0);
  strike(s);
  const close = await order(s, "waiting");
  expect(close).toMatchObject({ kind: "close", why: expect.stringContaining("碰到了行权价") });
  expect(body(close)).toMatchObject({ instId: HELD, side: "buy", sz: "50" });
  await s.done(s.sign(close));
  await order(s, "filled");
  s.shift += 30;
  const open = await order(s, "waiting");
  // The half coin it has, in contracts of 0.01, at the average and nearest to two weeks out.
  expect(open).toMatchObject({ kind: "open", why: expect.stringContaining("到期价高于") });
  expect(body(open)).toMatchObject({
    instId: `BTC-USD-${inDays(13)}-100000-C`,
    side: "sell",
    sz: "50",
  });
  await s.done(s.sign(open));
  await s.ticking(() => s.okx.sent.length === 2);
  await s.ticking(() => decision(s).includes("已卖出"));
  s.shift += 30;
  await s.ticking(() => now(s).status === "holding");
  await s.reads(2);
  expect([s.okx.sent.length, orders(s)]).toEqual([2, 2]);
  expect(s.front.said.filter((t) => t.includes("接管"))).toHaveLength(1);
  expect(s.front.of("log").filter((l: Json) => l.level === "error")).toEqual([]);
});

play("an order that was not filled is asked again, one rejected not on that day", async (s) => {
  s.okx.spot = 103_000;
  s.okx.depth = 20;
  s.okx.mode = "noFill";
  await begin(s, 9, 0);
  strike(s);
  const first = await order(s, "waiting");
  // The best price takes 20 of the 50, so it goes to the one after it.
  expect(body(first)).toMatchObject({
    instId: `BTC-USD-${inDays(13)}-100000-P`,
    px: (0.05 + 3000 / 103_000 - 0.003).toFixed(4),
    sz: "50",
  });
  await s.done(s.sign(first));
  await order(s, "unfilled");
  const again = await order(s, "waiting");
  expect(again.id).not.toBe(first.id);
  await s.done(s.ask("rejectOrder", again.id));
  await s.ticking(() => decision(s).includes("你拒绝了开仓"));
  s.shift += 300;
  await Bun.sleep(2500);
  expect(orders(s)).toBe(2);
  expect(now(s).status).toBe("watching");
});

play("a loss past the limit asks to close at once and opens nothing until let go on", async (s) => {
  s.okx.spot = 99_000;
  s.okx.gained = "-0.1";
  await begin(s, 5, 50);
  const urgent = await order(s, "waiting");
  expect(urgent).toMatchObject({ kind: "close", why: expect.stringContaining("浮亏") });
  await told(s, "均线卖期权 停止开仓\n仓位浮亏到了权益的");
  await s.done(s.ask("rejectOrder", urgent.id));
  await s.ticking(() => now(s).status === "kept");
  // A no stands until the day's check, and does not stand in its way.
  s.shift += 300;
  await Bun.sleep(2500);
  expect(orders(s)).toBe(1);
  s.okx.nine = 97_000;
  s.okx.gained = "0";
  s.shift += 4 * 3600;
  const due = await order(s, "waiting");
  expect(due.why).toContain("碰到了行权价");
  await s.done(s.sign(due));
  await order(s, "filled");
  s.shift += 120;
  await s.ticking(() => decision(s).includes("已停止开仓"));
  expect(now(s).halted).toContain("浮亏");
  await command(s, "openAgain");
  await s.ticking(() => now(s).halted === "");
});

play("closing by hand survives a restart, is sent once and not opened again", async (s) => {
  s.okx.spot = 101_000;
  await begin(s, 5, 50);
  await s.ticking(() => now(s).status === "holding");
  await command(s, "closeNow");
  const o = await order(s, "waiting");
  await s.ticking(() => now(s).status === "closePending");
  expect(now(s).reason).toBe("你点了“立即平仓”");
  await command(s, "closeNow");
  await told(s, "均线卖期权 没有平仓\n上一张单还没有结束");
  await s.crash();
  await s.up();
  await s.done(s.sign(o));
  await order(s, "filled");
  s.shift += 120;
  await s.ticking(() => now(s).status === "watching");
  expect(now(s).reason).toBe("");
  s.shift += 4 * 3600;
  await s.ticking(() => decision(s).includes("已停止开仓"));
  expect(now(s).halted).toBe("你点了“立即平仓”");
  expect([s.okx.sent.length, orders(s)]).toEqual([1, 1]);
});

play("nothing to close is said", async (s) => {
  await begin(s, 5, 0);
  await command(s, "closeNow");
  await told(s, "均线卖期权 没有平仓\n现在没有可以平的卖出仓位");
  expect(now(s).halted).toBe("");
});

play("an order left unsigned is asked again; that is not the owner saying no", async (s) => {
  s.okx.spot = 103_000;
  await begin(s, 9, 0);
  strike(s);
  const first = await order(s, "waiting");
  // An hour is what it gave it.
  s.shift += 61 * 60;
  await s.ticking(() => s.front.record("order", first.id).state === "void");
  const again = await order(s, "waiting");
  expect(again.id).not.toBe(first.id);
  expect(now(s).status).toBe("openPending");
});

play("bought back in part, the rest is asked for", async (s) => {
  s.okx.spot = 101_000;
  await begin(s, 5, 50);
  await s.ticking(() => now(s).status === "holding");
  await command(s, "closeNow");
  await s.done(s.sign(await order(s, "waiting")));
  await order(s, "filled");
  s.okx.positions.set(HELD, -20);
  s.shift += 30;
  const rest = await order(s, "waiting");
  expect(body(rest)).toMatchObject({ side: "buy", sz: "20" });
});

play("past the hours to sell in, the day goes by", async (s) => {
  s.okx.spot = 103_000;
  await begin(s, 9, 0);
  s.shift += 7 * 3600;
  await s.ticking(() => decision(s).includes("过了今天的决策时间"));
  expect([orders(s), now(s).status]).toEqual([0, "watching"]);
});

play("an account that cannot be read is not an empty one, and an odd one is left", async (s) => {
  s.okx.spot = 101_000;
  await begin(s, 5, 50);
  await s.ticking(() => now(s).status === "holding");
  s.okx.accountCode = "50013";
  s.okx.nine = 90_000;
  s.shift += 4 * 3600 + 300;
  await s.logged("50013");
  expect([now(s).status, orders(s)]).toEqual(["holding", 0]);
  s.okx.positions.set(`BTC-USD-${inDays(6)}-90000-P`, -1);
  s.okx.accountCode = "0";
  await told(s, "均线卖期权 先不动，等你看一下账户");
  // It reads the account again at its refresh, which comes every five minutes.
  await s.reads(2, 5);
  expect([now(s).status, orders(s)]).toEqual(["unclear", 0]);
});
