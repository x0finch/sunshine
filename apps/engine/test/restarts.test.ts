// An order over a restart of the engine: it stays in the state it was in, the strategy follows it again
// by what it kept itself, and it goes on from there.
import { expect } from "bun:test";
import { play, trader, type Stage } from "./stage.ts";

type Json = Record<string, any>;
const DONE = { ok: true };
const LATE = "试单 开仓单一直没有结果";
const stateOf = (s: Stage, o: Json): string => s.front.record("order", o.id).state as string;
const late = (s: Stage): string[] => s.front.said.filter((t) => t.startsWith(LATE));
/** The trader as one that forgets to follow its order when it starts. */
const FORGETS = trader({ code: "\ndelete does.start;\n" });

for (const state of ["waiting", "resign"])
  play(`an order that waits for a signature is signed after a restart: ${state}`, async (s) => {
    await s.trading();
    let o = await s.buy();
    if (state === "resign") {
      s.okx.mode = "lostAbsent";
      await s.sign(o);
      await s.order("checking");
      s.shift += 36;
      o = await s.order("resign");
      s.okx.mode = "fill";
    }
    const sent = s.okx.sent.length;
    await s.restart();
    s.shift += 60;
    const after = await s.order(state);
    expect(after.hash).toBe(o.hash);
    expect(after.shown.expiresAt).toBe(o.shown.expiresAt);
    expect(s.okx.sent).toHaveLength(sent);
    expect(await s.sign(after)).toMatchObject(DONE);
    await s.order("filled");
    expect(s.okx.sent).toHaveLength(sent + 1);
    await s.until(() => s.trader.report.status === "holding");
    expect(s.trader.report.ended).toEqual([[o.id, "filled"]]);
  });

for (const arrived of [true, false])
  play(`a restart while it is being sent sends nothing again: arrived ${arrived}`, async (s) => {
    const reached = Promise.withResolvers<void>();
    let sends = 0;
    s.onOrder(async (go) => {
      sends++;
      if (arrived) await go();
      reached.resolve();
      return new Promise(() => {});
    });
    await s.trading();
    const o = await s.buy();
    const [request, assertion, sealed] = await s.signature(o);
    s.front.requests.push({ request, assertion, sealed });
    await reached.promise;
    await s.restart();
    if (!arrived) {
      await s.order("checking");
      s.shift += 36;
    }
    await s.order(arrived ? "filled" : "resign");
    expect(sends).toBe(1);
    if (!arrived) return;
    await s.until(() => s.trader.report.ended.length);
    expect(s.trader.report).toMatchObject({ status: "holding", ended: [[o.id, "filled"]] });
  });

play(
  "a restart while its end is waited for finds it, and the strategy hears of it once",
  async (s) => {
    await s.trading();
    s.okx.lookupsFail = true;
    const o = await s.buy();
    await s.sign(o);
    await s.order("sent");
    await s.restart();
    s.okx.lookupsFail = false;
    await s.order("filled");
    await s.until(() => s.trader.report.ended.length);
    await s.restart();
    expect(s.trader.report).toMatchObject({ asked: null, ended: [[o.id, "filled"]] });
    expect(s.okx.sent).toHaveLength(1);
  },
);

play(
  "a restart while it is looked up for want of an answer finds it and sends nothing again",
  async (s) => {
    await s.trading();
    Object.assign(s.okx, { mode: "lostFilled", lookupsFail: true });
    const o = await s.buy();
    await s.sign(o);
    await s.order("checking");
    await s.restart();
    s.okx.lookupsFail = false;
    await s.order("filled");
    await s.until(() => s.trader.report.ended.length);
    expect(s.trader.report.ended).toEqual([[o.id, "filled"]]);
    expect(s.okx.sent).toHaveLength(1);
  },
);

play("an order is signed while the engine only just starts again", async (s) => {
  await s.trading();
  const o = await s.buy();
  await s.crash();
  await s.up();
  expect(await s.sign(o)).toMatchObject(DONE);
  await s.order("filled");
  expect(s.okx.sent).toHaveLength(1);
});

play(
  "how an order ended is told although nobody follows it, and once more to who asks",
  async (s) => {
    await s.trading(FORGETS);
    const o = await s.buy();
    await s.restart();
    // Nobody can say how it is checked and sent, so it is not; waiting for that holds up no stop.
    const signing = s.sign(o);
    expect(await s.ask("stop", "engine")).toMatchObject(DONE);
    expect(s.front.of("answer").filter((a) => !a.ok)).toEqual([]);
    const { ok, text } = await signing;
    expect([ok, text]).toEqual([false, "策略还没有接上这张单，没有发送，请过一会儿再签"]);
    expect(await s.ask("rejectOrder", o.id)).toMatchObject(DONE);
    await s.order("rejected");
    const once = [[o.id, "void"]];
    await s.until(() => s.trader.report.ended.length);
    expect(s.trader.report).toMatchObject({ asked: null, ended: once });
    await s.put(trader());
    expect(s.trader.report.ended).toEqual(once);
    await s.run(`await ctx.okx.followOrder({ orderId: "${o.id}" })`);
    await s.until(() => s.trader.report.ended.length > 1);
    expect(s.trader.report.ended).toEqual([...once, ...once]);
    expect(s.okx.sent).toEqual([]);
  },
);

play("an order without an end is told to the owner once, and goes on when followed", async (s) => {
  await s.trading(FORGETS);
  s.okx.lookupsFail = true;
  const o = await s.buy();
  await s.sign(o);
  await s.order("sent");
  await s.restart();
  s.okx.lookupsFail = false;
  await Bun.sleep(2000);
  expect(stateOf(s, o)).toBe("sent");
  expect(late(s)).toEqual([]);
  s.shift += 125;
  await s.told(LATE);
  expect(late(s)[0]).toContain("请去交易所看一下。引擎不会重发");
  await s.restart();
  await Bun.sleep(2000);
  expect(late(s)).toHaveLength(1);
  await s.put(trader());
  await s.order("filled");
  await s.until(() => s.trader.report.status === "holding");
  expect(s.okx.sent).toHaveLength(1);
});

play("one that nobody could look up since it was being sent is told too", async (s) => {
  const reached = Promise.withResolvers<void>();
  s.onOrder(() => {
    reached.resolve();
    return new Promise(() => {});
  });
  await s.trading(FORGETS);
  const o = await s.buy();
  const [request, assertion, sealed] = await s.signature(o);
  s.front.requests.push({ request, assertion, sealed });
  await reached.promise;
  await s.restart();
  s.shift += 125;
  await s.told(LATE);
  expect(stateOf(s, o)).toBe("recorded");
});

play("one that OKX keeps giving no answer on is told while it is looked up", async (s) => {
  await s.trading();
  Object.assign(s.okx, { mode: "lostFilled", lookupsFail: true });
  await s.sign(await s.buy());
  await s.order("checking");
  s.shift += 125;
  await s.told(LATE);
  s.okx.lookupsFail = false;
  await s.order("filled");
  expect(late(s)).toHaveLength(1);
});

play(
  "one taken off comes back after a restart to hear of its order, and is off then",
  async (s) => {
    await s.trading();
    s.okx.lookupsFail = true;
    const o = await s.buy();
    await s.sign(o);
    await s.order("sent");
    expect(await s.command("takeOff")).toMatchObject(DONE);
    await s.until(() => s.trader.state === "finishing");
    await s.crash();
    await s.up();
    await s.until(() => s.front.find("strategy", "trader")?.state === "finishing");
    s.okx.lookupsFail = false;
    await s.order("filled");
    await s.until(() => s.trader.state === "off");
    expect(s.trader.report.ended).toEqual([[o.id, "filled"]]);
  },
);

play("a strategy follows its own orders and no other", async (s) => {
  await s.trading();
  await s.run(`await ctx.okx.followOrder({ orderId: "1" })`);
  await s.logged("这个策略没有订单 1");
});
