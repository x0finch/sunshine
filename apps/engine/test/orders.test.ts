// An order from proposal to the exchange's last word. The first nine are the protections of the model
// checked in TLA+: take one away and money is lost.
import { expect, test } from "bun:test";
import { priceOf, SIGNERS, summaryOf, titleOf } from "@sunshine/capabilities/sign";
import type { ShownOrder } from "@sunshine/shared/records";
import { CAPABILITIES } from "@sunshine/capabilities/tools";
import { Door } from "../src/door.ts";
import { TRADE } from "./okx.ts";
import { INSTRUMENT, play, Stage, trader } from "./stage.ts";

type Json = Record<string, any>;
const bodyOf = (o: Json): Json => JSON.parse(o.shown.request.body) as Json;
/** What the phone reads out of the request, and what the engine adds to it. */
const read = (o: Json): string[] => {
  const s = summaryOf(o.shown as ShownOrder)!;
  return [titleOf(s), priceOf(s), ...o.shown.estimate.map((e: string[]) => e.join(" "))];
};

play("what the owner signed is sent once and fills", async (s) => {
  await s.trading();
  let o = await s.buy();
  expect(read(o).slice(1)).toEqual([
    "每 BTC 不高于 0.05 BTC",
    "折合 0.01 BTC",
    "合计 不超过 0.0005 BTC，不含手续费",
  ]);
  expect(s.front.of("notice").at(-1)).toMatchObject({
    asks: true,
    message: {
      tone: "sign",
      what: "开仓待签名",
      of: "试单",
      lines: [
        "买入 BTC 看涨期权，行权价 100,000",
        expect.stringMatching(/^\d{4} 年 \d+ 月 \d+ 日到期$/),
        "1 张，每 BTC 不高于 0.05 BTC",
        "折合 0.01 BTC",
        "合计 不超过 0.0005 BTC，不含手续费",
      ],
      quote: { from: "策略的说明，平台没有核对", text: "测试" },
      open: { label: "去签名", path: `/orders/${o.id}?sign=true` },
    },
  });
  expect(bodyOf(o).px).toBe("0.05");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  o = await s.order("filled");
  expect(s.okx.sent.map((x) => x.body)).toEqual([o.shown.request.body]);
  await s.until(() => s.trader.report.status === "holding");
  await s.told("已成交");
});

play("a signature is used once", async (s) => {
  await s.trading();
  const o = await s.buy();
  const [r, a, sealed] = await s.signature(o);
  expect(await s.send(r, a, sealed)).toMatchObject({ ok: true });
  await s.order("filled");
  // The same request again, and a second signature on the same order.
  for (const [rev, u] of s.front.uploads) if (u.kind === "answer") s.front.uploads.delete(rev);
  expect(await s.answer(r.id)).toMatchObject({ ok: true });
  expect(await s.sign(o)).toMatchObject({ ok: false });
  expect(s.okx.sent).toHaveLength(1);
});

for (const [mode, end] of [
  ["lostFilled", "filled"],
  ["lostAbsent", "resign"],
] as const)
  play(`no answer is looked up and never sent again: ${mode}`, async (s) => {
    await s.trading();
    const o = await s.buy();
    s.okx.mode = mode;
    expect(await s.sign(o)).toMatchObject({ ok: true });
    if (end === "resign") {
      await s.order("checking");
      await Bun.sleep(3000);
      // Not there, but the signed request could still arrive: no new signature yet.
      expect(s.front.record("order", o.id).state).toBe("checking");
      s.shift += 36;
    }
    await s.order(end);
    expect(s.okx.sent).toHaveLength(1);
    if (end === "resign") {
      s.okx.mode = "fill";
      expect(await s.sign(o)).toMatchObject({ ok: true });
      await s.order("filled");
      expect(s.okx.sent).toHaveLength(2);
    }
  });

for (const arrived of [true, false])
  play(`a crash after recording looks up and never sends again: ${arrived}`, async (s) => {
    const reached = Promise.withResolvers<void>();
    s.onOrder(async (go) => {
      if (arrived) await go();
      reached.resolve();
      return new Promise(() => {});
    });
    await s.trading();
    const o = await s.buy();
    const [request, assertion, sealed] = await s.signature(o);
    s.front.requests.push({ request, assertion, sealed });
    await reached.promise;
    await s.crash();
    await s.up();
    if (!arrived) {
      await s.order("checking");
      s.shift += 36;
    }
    await s.order(arrived ? "filled" : "resign");
    expect(s.okx.sent).toHaveLength(arrived ? 1 : 0);
  });

play("a signature on something else is not sent", async (s) => {
  await s.trading();
  const o = await s.buy();
  const tamper = (shown: Json): void => {
    shown.request.body = shown.request.body.replace('"sz":"1"', '"sz":"9"');
    expect(shown.request.body).toContain('"sz":"9"');
  };
  expect((await s.send(...(await s.signature(o, { tamper })))).text).toContain("不一样");
  // The envelope says the right order but the seal belongs to another content.
  const [r, a] = await s.signature(o);
  const [, , other] = await s.signature(o, { tamper });
  expect((await s.send(r, a, other)).text).toContain("打不开");
  expect(s.okx.sent).toEqual([]);
  expect(await s.order("waiting")).toMatchObject({ state: "waiting" });
});

play("only the owner's passkey on his console counts", async (s) => {
  await s.trading();
  const o = await s.buy();
  const stranger = new Stage();
  for (const forge of [
    () => null,
    (r: Json) => s.passkey(r, "https://sign.sunshine.test"),
    (r: Json) => stranger.passkey(r),
    // His own credential named, but another key behind it.
    async (r: Json) => ({
      ...(await stranger.passkey(r)),
      credentialId: (await s.passkey(r)).credentialId,
    }),
    (r: Json) => s.passkey({ ...r, target: "9" }),
  ]) {
    const [r, , sealed] = await s.signature(o);
    expect((await s.send(r, await forge(r), sealed)).text).toContain("通行密钥");
  }
  expect(s.okx.sent).toEqual([]);
});

play("an old signature, an expiring order and a stopped engine send nothing", async (s) => {
  await s.trading();
  const o = await s.buy();
  const signed = await s.signature(o);
  s.shift += 27;
  expect((await s.send(...signed)).text).toContain("太旧");
  expect(await s.ask("stop", "engine")).toMatchObject({ ok: true });
  expect((await s.sign(o)).text).toContain("紧急停止");
  expect(await s.ask("lift", "engine")).toMatchObject({ ok: true });
  s.shift += 9 * 60 + 10;
  expect((await s.sign(o)).text).toContain("剩余时间不够");
  s.shift += 30;
  await s.order("void");
  expect(s.okx.sent).toEqual([]);
});

play("a close never exceeds the position at the exchange", async (s) => {
  await s.trading();
  await s.press("sell", { size: 1 });
  await s.logged("超过了现在的持仓");
  s.okx.positions.set(INSTRUMENT, 2);
  await s.press("sell", { size: 2 });
  const o = await s.order("waiting");
  expect(o.shown).toMatchObject({ position: "2 → 0" });
  // Part of it was closed elsewhere between the proposal and the signature.
  s.okx.positions.set(INSTRUMENT, 1);
  expect((await s.sign(o)).text).toContain("对不上");
  s.okx.positions.set(INSTRUMENT, 2);
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.positions.get(INSTRUMENT)).toBe(0);
});

for (const [mode, end, note, heard] of [
  ["refuse", "unfilled", "余额不足", "rejected"],
  ["noFill", "unfilled", "没有人成交", "unfilled"],
  ["expired", "resign", "50102", null],
] as const)
  play(`the exchange says no: ${mode}`, async (s) => {
    await s.trading();
    s.okx.mode = mode;
    const o = await s.buy();
    expect(await s.sign(o)).toMatchObject({ ok: true });
    expect((await s.order(end)).note).toContain(note);
    expect(s.okx.sent).toHaveLength(1);
    // Its strategy hears which of the two it was; one to sign again has not ended.
    if (heard !== null) await s.until(() => s.trader.report.ended.length);
    expect(s.trader.report.ended).toEqual(heard === null ? [] : [[o.id, heard]]);
  });

play("a strategy hears how its order ended, in figures and not in words", async (s) => {
  const code = `
does.orderEnded = (state, { order }) => void state.ended.push(order);
`;
  await s.trading(trader({ code }));
  const filled = await s.buy();
  expect(await s.sign(filled)).toMatchObject({ ok: true });
  await s.until(() => s.trader.report.ended.length === 1);
  s.okx.mode = "refuse";
  const refused = await s.buy();
  expect(await s.sign(refused)).toMatchObject({ ok: true });
  await s.until(() => s.trader.report.ended.length === 2);
  const never = await s.buy();
  expect(await s.ask("rejectOrder", never.id)).toMatchObject({ ok: true });
  await s.until(() => s.trader.report.ended.length === 3);
  expect(s.trader.report.ended).toEqual([
    { id: filled.id, kind: "open", result: "filled", size: "1", price: "0.05" },
    {
      id: refused.id,
      kind: "open",
      result: "rejected",
      reason: expect.stringContaining("余额不足"),
    },
    { id: never.id, kind: "open", result: "void", why: "rejected" },
  ]);
});

play(
  "one that never got to the exchange says why: rejected, left unsigned, or taken back",
  async (s) => {
    const code = `
does.orderEnded = (state, { order }) => void state.ended.push([order.result, order.why]);
`;
    await s.trading(trader({ code }));
    const rejected = await s.buy();
    expect(await s.ask("rejectOrder", rejected.id)).toMatchObject({ ok: true });
    await s.until(() => s.trader.report.ended.length === 1);
    await s.buy();
    s.shift += 600;
    await s.order("void");
    await s.until(() => s.trader.report.ended.length === 2);
    await s.buy();
    expect(await s.command("pauseOpen")).toMatchObject({ ok: true });
    await s.until(() => s.trader.report.ended.length === 3);
    expect(s.trader.report.ended).toEqual([
      ["void", "rejected"],
      ["void", "expired"],
      ["void", "withdrawn"],
    ]);
  },
);

play("a proposal goes when its ground does", async (s) => {
  await s.trading();
  const o = await s.buy();
  expect(await s.ask("setParams", "trader", { params: { size: 2 } })).toMatchObject({ ok: true });
  expect((await s.order("void")).note).toBe("你改了参数“大小”");
  expect(await s.sign(o)).toMatchObject({ ok: false });
  await s.buy();
  expect(await s.command("pauseOpen")).toMatchObject({ ok: true });
  expect((await s.order("void")).note).toBe("你暂停了开仓");
  await s.press("buy", { size: 1 });
  await s.logged("已暂停开仓");
  expect(s.okx.sent).toEqual([]);
});

play(
  "with trading off nothing is sent",
  async (s) => {
    await s.trading();
    expect((await s.sign(await s.buy())).text).toContain("TRADING_ENABLED");
    expect(s.okx.sent).toEqual([]);
  },
  { trading: false },
);

play("an order is written for the account's mode", async (s) => {
  s.okx.account.acctLv = "1";
  await s.trading();
  const o = await s.buy();
  expect(bodyOf(o).tdMode).toBe("cash");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
});

play("an account that may not trade options proposes nothing", async (s) => {
  s.okx.account.opAuth = "0";
  await s.trading();
  await s.press("buy", { size: 1 });
  await s.logged("还没有开通期权");
  expect(s.front.ids("order")).toEqual([]);
});

test("an order goes to the exchange itself as it was signed, and nowhere else", async () => {
  const seen: [url: string, init: BunFetchRequestInit][] = [];
  const http = async (url: string, init: BunFetchRequestInit = {}): Promise<Response> => {
    seen.push([url, init]);
    return Response.json({ code: "0", data: [] });
  };
  const at = new Date();
  const stop = new AbortController().signal;
  const door = new Door(
    http,
    () => at,
    stop,
    () => Promise.resolve([]),
  );
  const way = door.for("okx", CAPABILITIES.okx.origins);
  const url = "https://www.okx.com/api/v5/trade/order";
  const order = { method: "POST", url, body: "{}" } as const;
  const signed = await SIGNERS.okx.signOrder(order, TRADE, at.toISOString());
  await way.fetch(signed.url, signed);
  const elsewhere = { ...signed, url: url.replace("okx", "0kx") };
  await expect(way.fetch(elsewhere.url, elsewhere)).rejects.toThrow("is not okx");
  expect(seen).toHaveLength(1);
  const headers = seen[0]![1].headers as Record<string, string>;
  expect(seen[0]![0]).toBe("https://www.okx.com/api/v5/trade/order");
  expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("x-simulated-trading");
  const [, until] = Object.entries(headers).find(([h]) => h.toLowerCase() === "exptime")!;
  expect(Number(until)).toBe(at.getTime() + 30_000);
});

const option = (right: string): string => INSTRUMENT.slice(0, -1) + right;
const opening = (order: Json): string =>
  wanted("open", { instrument: INSTRUMENT, side: "buy", size: "1", price: "0.05", ...order });

for (const [what, why, order, change] of [
  ["a price off the tick", "0.0001 的倍数", { price: "0.05005" }],
  [
    "another coin than its name says",
    "和名字对不上",
    {},
    (s: Stage) => void (s.okx.settles = "USDC"),
  ],
  ["a contract OKX does not have", "OKX 没有", {}, (s: Stage) => void (s.okx.unknown = INSTRUMENT)],
  ["half a contract", "数量要是 1 的倍数", { size: "1.5" }],
  ["no size", "size 要大于 0", { size: "0" }],
  ["a size that is no number", "size 不是数字", { size: "一张" }],
  ["something that is no product", "看不懂这个产品", { instrument: "BTC-USD-SPREAD" }],
  ["a side that is none", "side 只能是", { side: "constructor" }],
  ["a field too many", "另外只能写", { tdMode: "isolated" }],
  ["no price", "订单要有", { price: undefined }],
  ["more than one leg", "一次只能提一条", { legs: [] }],
] as [string, string, Json, ((s: Stage) => void)?][])
  play(`what OKX would not take as written is not proposed: ${what}`, async (s) => {
    change?.(s);
    await s.trading();
    await s.run(opening(order));
    await s.logged(why);
    expect(s.front.ids("order")).toEqual([]);
  });

for (const right of ["C", "P"])
  play(
    `an option is sold to open, with the strategy's own words of the risk: ${right}`,
    async (s) => {
      await s.trading();
      await s.run(opening({ side: "sell", instrument: option(right) }));
      const o = await s.order("waiting");
      expect(o.why).toBe("测试");
      expect(read(o)[0]).toContain(right === "C" ? "卖出 BTC 看涨期权" : "卖出 BTC 看跌期权");
      expect(await s.sign(o)).toMatchObject({ ok: true });
      await s.order("filled");
      expect(s.okx.positions.get(option(right))).toBe(-1);
    },
  );

play("an answer of OKX that cannot be read proposes nothing and hurts no strategy", async (s) => {
  await s.trading();
  s.okx.settles = "BTC";
  s.okx.broken = true;
  await s.run(opening({}));
  await s.logged("看不懂");
  s.okx.broken = false;
  expect((await s.buy()).state).toBe("waiting");
  expect(s.trader.report.starts).toBe(1);
});

const wanted = (kind: string, order: Json): string =>
  `await ctx.okx.proposeOrder(${JSON.stringify({ kind, order, why: "测试", minutes: 10 })})`;
const SWAP = { instrument: "BTC-USDT-SWAP", size: "2", price: "100000" };

play("a swap is opened and closed, and closing only reduces", async (s) => {
  await s.trading();
  await s.run(wanted("open", { ...SWAP, side: "sell" }));
  let o = await s.order("waiting");
  expect(read(o)[0]).toBe("卖出 BTC/USDT 永续合约，2 张");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.positions.get(SWAP.instrument)).toBe(-2);
  await s.run(wanted("close", { ...SWAP, side: "buy", size: "3" }));
  await s.logged("超过了现在的持仓（-2）");
  await s.run(wanted("close", { ...SWAP, side: "buy" }));
  o = await s.order("waiting");
  expect(bodyOf(o).reduceOnly).toBe(true);
  expect(o.shown.position).toBe("-2 → 0");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  expect((await s.order("filled")).fill).toBe("均价 100000 USDT");
  expect(s.okx.positions.get(SWAP.instrument)).toBe(0);
});

play("where long and short are held side by side, an order says which it is", async (s) => {
  s.okx.account.posMode = "long_short_mode";
  await s.trading();
  await s.run(wanted("open", { ...SWAP, side: "sell" }));
  const o = await s.order("waiting");
  expect(bodyOf(o)).toMatchObject({ side: "sell", posSide: "short" });
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
});

play("of a coin no more is sold than there is", async (s) => {
  await s.trading();
  const spot = { instrument: "BTC-USDT", side: "sell", price: "100000" };
  await s.run(wanted("close", { ...spot, size: "0.03" }));
  await s.logged("超过了现在的持仓（0.02）");
  await s.run(wanted("close", { ...spot, size: "0.01" }));
  const o = await s.order("waiting");
  expect(o.shown.position).toBe("0.02 → 0.01");
  expect(bodyOf(o).tdMode).toBe("cash");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.equity.BTC![0]).toBe("0.01");
});

play("a position with a margin of its own is closed as what it is", async (s) => {
  await s.trading();
  await s.run(wanted("open", { ...SWAP, side: "sell", margin: "isolated" }));
  expect(await s.sign(await s.order("waiting"))).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.isolated.get(SWAP.instrument)).toBe(-2);
  await s.run(wanted("close", { ...SWAP, side: "buy" }));
  await s.logged("超过了现在的持仓（0）");
  await s.run(wanted("close", { ...SWAP, side: "buy", margin: "isolated" }));
  expect(await s.sign(await s.order("waiting"))).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.isolated.get(SWAP.instrument)).toBe(0);
});
