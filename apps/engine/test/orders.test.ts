// An order from proposal to the venue's last word. The first nine are the protections of the model
// checked in TLA+: take one away and money is lost.
import { expect, test } from "bun:test";
import type { VenueRequest } from "@sunshine/shared/records";
import { Config } from "../src/config.ts";
import { Venue } from "../src/venue.ts";
import { folder, INSTRUMENT, play, Stage, temporary } from "./stage.ts";

type Json = Record<string, any>;
const bodyOf = (o: Json): Json => JSON.parse(o.shown.request.body) as Json;

play("what the owner signed is sent once and fills", async (s) => {
  await s.trading();
  let o = await s.buy();
  expect(o.shown.loss).toBe("0.0005 BTC");
  expect(o.shown.price).toStartWith("每 BTC 不高于 0.05 BTC，合计不超过 0.0005 BTC");
  expect(bodyOf(o).px).toBe("0.05");
  expect(await s.sign(o)).toMatchObject({ ok: true });
  o = await s.order("filled");
  expect(s.okx.sent.map((x) => x.body)).toEqual([o.shown.request.body]);
  await s.until(() => s.trader.own === "holding");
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
  ["lost_filled", "filled"],
  ["lost_absent", "resign"],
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
    await s.trading();
    const o = await s.buy();
    const reached = Promise.withResolvers<void>();
    const venue = await s.engine.venue("okx");
    const real = venue.send.bind(venue);
    venue.send = async (...args) => {
      if (arrived) await real(...args);
      reached.resolve();
      return new Promise(() => {});
    };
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

play("a close never exceeds the position at the venue", async (s) => {
  await s.trading();
  await s.command("sell", "1");
  await s.logged("超过了现在的持仓");
  s.okx.positions.set(INSTRUMENT, 2);
  await s.command("sell", "2");
  const o = await s.order("waiting");
  expect(o.shown).toMatchObject({ position: "2 → 0", loss: "" });
  // Part of it was closed elsewhere between the proposal and the signature.
  s.okx.positions.set(INSTRUMENT, 1);
  expect((await s.sign(o)).text).toContain("对不上");
  s.okx.positions.set(INSTRUMENT, 2);
  expect(await s.sign(o)).toMatchObject({ ok: true });
  await s.order("filled");
  expect(s.okx.positions.get(INSTRUMENT)).toBe(0);
});

for (const [mode, end, note] of [
  ["refuse", "unfilled", "余额不足"],
  ["no_fill", "unfilled", "没有人成交"],
  ["expired", "resign", "50102"],
] as const)
  play(`the venue says no: ${mode}`, async (s) => {
    await s.trading();
    s.okx.mode = mode;
    expect(await s.sign(await s.buy())).toMatchObject({ ok: true });
    expect((await s.order(end)).note).toContain(note);
    expect(s.okx.sent).toHaveLength(1);
  });

play("a proposal goes when its ground does", async (s) => {
  await s.trading();
  const o = await s.buy();
  expect(await s.ask("set_params", "trader", { params: { size: 2 } })).toMatchObject({ ok: true });
  expect((await s.order("void")).note).toBe("你改了参数“大小”");
  expect(await s.sign(o)).toMatchObject({ ok: false });
  await s.buy();
  expect(await s.command("pause_open")).toMatchObject({ ok: true });
  expect((await s.order("void")).note).toBe("你暂停了开仓");
  await s.command("buy");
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
  await s.command("buy");
  await s.logged("还没有开通期权");
  expect(s.front.ids("order")).toEqual([]);
});

test("live an order goes to the real exchange and not to demo trading", async () => {
  const seen: [url: string, init: BunFetchRequestInit][] = [];
  const http = async (url: string, init: BunFetchRequestInit = {}): Promise<Response> => {
    seen.push([url, init]);
    return Response.json({ code: "0", data: [] });
  };
  const given = { data: temporary(), url: "", token: "", owner: [], rpId: "", origin: "" };
  const config = new Config({ ...given, demo: false });
  const at = new Date();
  const box = {} as Venue["box"];
  const manifest = JSON.parse(folder("okx")["manifest.json"]!);
  const stop = new AbortController().signal;
  const venue = new Venue(config, http, "okx@1", manifest, box, () => at, stop);
  const request: VenueRequest = { method: "POST", path: "/api/v5/trade/order", body: "{}" };
  await venue.send(request, {}, at.toISOString());
  const headers = seen[0]![1].headers as Record<string, string>;
  expect(seen[0]![0]).toBe("https://www.okx.com/api/v5/trade/order");
  expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("x-simulated-trading");
  const [, until] = Object.entries(headers).find(([h]) => h.toLowerCase() === "exptime")!;
  expect(Number(until)).toBe(at.getTime() + 30_000);
});

const option = (right: string): string => INSTRUMENT.slice(0, -1) + right;
const opening = (order: Json): string =>
  `ctx.propose("open", ${JSON.stringify({ instrument: INSTRUMENT, side: "buy", size: "1", price: "0.05", ...order })}, "测试", 10)`;

for (const [what, why, order, change] of [
  ["a price off the tick", "0.0001 的倍数", { price: "0.05005" }],
  ["another coin", "只支持币本位期权", {}, (s: Stage) => void (s.okx.settles = "USDC")],
  [
    "a sale in spot mode",
    "不能卖出期权",
    { side: "sell" },
    (s: Stage) => void (s.okx.account.acctLv = "1"),
  ],
  [
    "a sold put without that coin",
    "账户里没有 BTC",
    { side: "sell", instrument: option("P") },
    (s: Stage) => void (s.okx.equity = {}),
  ],
  [
    "a sold put that other coins stand in for",
    "别的币",
    { side: "sell", instrument: option("P") },
    (s: Stage) => {
      s.okx.account.acctLv = "3";
      s.okx.equity.ETH = ["1", "3000"];
    },
  ],
] as [string, string, Json, ((s: Stage) => void)?][])
  play(`what cannot be priced or bounded is not proposed: ${what}`, async (s) => {
    change?.(s);
    await s.trading();
    await s.command("try", opening(order));
    await s.logged(why);
    expect(s.front.ids("order")).toEqual([]);
  });

for (const [name, answer] of [
  ["none", "null"],
  ["zero", '{ amount: "0", coin: "BTC" }'],
  ["no number", '{ amount: "很多", coin: "BTC" }'],
  ["no coin", '{ amount: "1" }'],
])
  play(`without a figure for what it can lose there is no order: ${name}`, async (s) => {
    await s.trading();
    const files = folder("okx");
    files["venue.ts"] = files["venue.ts"]!.replace(
      /export function maxLoss[^]*?\n}\n/,
      `export const maxLoss = (): unknown => (${answer});\n`,
    );
    expect(files["venue.ts"]).toContain(answer!);
    await s.done(s.approve(await s.submit(files)));
    await s.command("try", opening({}));
    await s.logged("算不出这张单最多亏多少");
    expect(s.front.ids("order")).toEqual([]);
  });

for (const [right, loss] of [
  ["C", "0.01 BTC"],
  ["P", "0.02 BTC"],
])
  play(`what a sold option can lose is said: ${right}`, async (s) => {
    await s.trading();
    await s.command("try", opening({ side: "sell", instrument: option(right!) }));
    const o = await s.order("waiting");
    // A call can take no more than the coin it is written on, a put all there is.
    expect(o.shown.loss).toBe(loss);
    expect(await s.sign(o)).toMatchObject({ ok: true });
    await s.order("filled");
    expect(s.okx.positions.get(option(right!))).toBe(-1);
  });
