// What another.test.ts runs, with the exchange of exchange.ts among the capabilities.
import { HOST } from "./exchange.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { ExchangeKey } from "@sunshine/capabilities/sign";
import { expect, test } from "bun:test";
import type { Stage } from "../stage.ts";

const { play } = await import("../stage.ts");
type Json = Record<string, any>;

const typed = (key: string): ExchangeKey => ({ key, secret: `${key}-secret` });
/** What each key may do there. */
const MAY: Record<string, string[]> = {
  "read-1": ["read"],
  "reads-and-trades": ["read", "trade"],
  "spot-1": ["read", "trade"],
  "swap-1": ["read", "trade"],
  "swap-withdraws": ["read", "trade", "withdraw"],
  "swap-reads": ["read"],
};
/** The exchange itself: whom it heard from, and with which key each order was signed. */
async function exchange(s: Stage): Promise<{ sent: [on: string, key: string][] }> {
  const sent: [string, string][] = [];
  const filled = new Set<string>();
  const server = createServer((q, r) => {
    void (async () => {
      const key = String(q.headers["x-key"]);
      const url = new URL(q.url!, "http://x");
      let answer: Json = { can: MAY[key], account: "77001234" };
      if (url.pathname === "/order") answer = { filled: filled.has(url.searchParams.get("id")!) };
      if (q.method === "POST") {
        const { on, id } = JSON.parse(await text(q)) as { on: string; id: string };
        sent.push([on, key]);
        filled.add(id);
        answer = {};
      }
      r.end(JSON.stringify(answer));
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  server.unref();
  s.standIns[HOST] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await s.up();
  return { sent };
}
const add = (s: Stage, secret: string, key: string): Promise<[id: string, answer: Json]> =>
  s.addKey(secret, typed(key), key, "another");

/** Buys at the press of a button, and follows it. */
const buyer = (...tools: string[]): Json => ({
  "manifest.json": JSON.stringify({
    ...{ id: "trader", name: "试单" },
    use: tools.map((tool) => ({ tool: `another.${tool}`, why: "试" })),
    state: { ended: { label: "结果" } },
    actions: { spot: { label: "现货" }, swap: { label: "合约" }, other: { label: "换一把" } },
  }),
  "strategy.ts": `// @ts-nocheck
export const initial = { ended: "" };
const does = {
  async spot(state, _, { another }) { await another.proposeSpot({ kind: "open", order: { size: "1" }, why: "试" }); },
  async swap(state, _, { another }) { await another.proposeSwap({ kind: "open", order: { size: "2" }, why: "试" }); },
  async other(state, _, { another }) { await another.proposeSpot({ kind: "open", order: { size: "1", secret: "swap" }, why: "试" }); },
  orderEnded(state, { order }) { state.ended += order.result + " "; },
};
export const reducer = async (state, action, ctx) => { await does[action.type]?.(state, action, ctx); };`,
  "page.html": "<p>试单</p>",
});

play("a key that signs by itself may only read, whatever exchange it is of", async (s) => {
  await exchange(s);
  const says = async (secret: string, key: string): Promise<string> =>
    (await add(s, secret, key))[1].text;
  expect(await says("read", "reads-and-trades")).toBe("这把密钥有别的权限，请换一把只有读取权限的");
  expect(await says("swap", "swap-withdraws")).toBe("这把密钥可以提币，请在 另一家 去掉提币权限");
  expect(await says("swap", "swap-reads")).toBe("这把密钥没有交易权限，请在 另一家 打开");
  expect((await add(s, "read", "read-1"))[1]).toMatchObject({ ok: true });
});

play("three keys under its own names: each order is signed with the one it names", async (s) => {
  const { sent } = await exchange(s);
  const version = await s.submit(buyer("proposeSpot", "proposeSwap") as Record<string, string>);
  for (const [secret, key, missing] of [
    ["spot", "spot-1", "要选一把现货交易密钥"],
    ["swap", "swap-1", "要选一把合约交易密钥"],
    ["read", "read-1", "要选一把只读密钥"],
  ] as const) {
    expect((await s.approve(version)).text).toBe(missing);
    const [id, answer] = await add(s, secret, key);
    expect(answer).toMatchObject({ ok: true });
    s.keys[secret] = id;
  }
  await s.done(s.approve(version));
  await s.until(() => s.trader?.state === "running");
  expect(s.front.record("key", s.keys.spot!)).toMatchObject({ secret: "spot", signing: "manual" });

  await s.press("spot");
  const spot = await s.order("waiting");
  expect(spot.shown.key).toBe(s.keys.spot);
  // Another of the strategy's own keys, and one that trades too, but not the one this order names.
  expect((await s.sign(spot, typed("swap-1"))).text).toContain("不是这张单要的密钥");
  expect(sent).toEqual([]);
  expect(await s.sign(spot, typed("spot-1"))).toMatchObject({ ok: true });
  await s.order("filled");

  await s.press("swap");
  const swap = await s.order("waiting");
  expect(swap.shown.key).toBe(s.keys.swap);
  expect(await s.sign(swap, typed("swap-1"))).toMatchObject({ ok: true });
  await s.until(() => s.trader.report.ended === "filled filled ");
  expect(sent).toEqual([
    ["spot", "spot-1"],
    ["swap", "swap-1"],
  ]);
});

play("it is asked for the keys of the tools it names, and gets no way to another", async (s) => {
  await exchange(s);
  const version = await s.submit(buyer("proposeSpot") as Record<string, string>);
  for (const [secret, key] of [
    ["spot", "spot-1"],
    ["swap", "swap-1"],
    ["read", "read-1"],
  ] as const)
    [s.keys[secret]] = await add(s, secret, key);
  const { hash } = s.front.packages.at(-1)!;
  expect((await s.ask("approve", version, { hash, keys: s.keys })).text).toBe(
    "这个策略不需要合约交易密钥",
  );
  await s.done(s.approve(version));
  await s.until(() => s.trader?.state === "running");
  await s.press("other");
  await s.logged("the owner signs no order with swap");
  expect(s.front.ids("order")).toEqual([]);
});

test("what an agent is told of it, and the types its code is written against, come from the capability", async () => {
  const { Manifest } = await import("@sunshine/strategy/package");
  const { typesOf } = await import("@sunshine/strategy/permissions");
  const { USE_GUIDE } = await import("@sunshine/strategy/use");
  expect(USE_GUIDE).toContain('"another.proposeSpot" an order');
  const manifest = Manifest.parse(JSON.parse(buyer("proposeSpot", "followSpot")["manifest.json"]));
  const types = typesOf(manifest).replace(/\s+/g, " ");
  expect(types).toContain('order: { size: string; secret?: "spot" | "swap"; };');
  expect(types).toContain("followSpot(input: { orderId: string | number }): Promise<void>;");
});
