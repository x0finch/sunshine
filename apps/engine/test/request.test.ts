// What the phone does with a request: it reads out what it signs, and signs only what it understood.
import { expect, test as it } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { titleOfOrder, SIGNERS, type OrderRequest } from "@sunshine/capabilities/sign";
import { scene } from "./made.ts";

scene()();

const { okx } = SIGNERS;
const BODY = {
  ...{ instId: "BTC-USD-270924-100000-C", tdMode: "cross", clOrdId: "sun1" },
  ...{ side: "sell", ordType: "ioc", px: "0.05", sz: "50" },
};
const url = "https://www.okx.com/api/v5/trade/order";
const request = (change: object = {}, more: Partial<OrderRequest> = {}): OrderRequest => ({
  method: "POST",
  url,
  body: JSON.stringify({ ...BODY, ...change }),
  ...more,
});

it("reads an order out of the request that is signed", () => {
  expect(titleOfOrder({ capability: "okx", request: request() })).toBe(
    "卖出 BTC 看涨期权，行权价 100,000，2027 年 9 月 24 日到期，50 张",
  );
  const five = titleOfOrder({ capability: "okx", request: request({ sz: "5" }) });
  expect(five).toContain("，5 张");
});

for (const [what, changed] of [
  ["a field it does not know", request({ tag: "x" })],
  ["another kind of order", request({ ordType: "limit" })],
  ["a margin mode it does not know", request({ tdMode: "spot_isolated" })],
  ["a side that is none", request({ side: "constructor" })],
  ["a position that is none", request({ posSide: "net" })],
  ["reduceOnly that does not reduce", request({ reduceOnly: false })],
  ["a size that is a number", request({ sz: 50 })],
  ["a size of nothing", request({ sz: "0.0" })],
  ["a size with an exponent", request({ sz: "5e3" })],
  ["no price", request({ px: undefined })],
  ["an instrument of no known form", request({ instId: "BTC-USD-270924-100000-X" })],
  ["the size said twice", request({}, { body: `{"sz":"5",${JSON.stringify(BODY).slice(1)}` })],
  ["what is no JSON", request({}, { body: "sz=50" })],
  ["null", request({}, { body: "null" })],
  ["another place", request({}, { url: "https://www.okx.com/api/v5/asset/withdrawal" })],
  ["another host", request({}, { url: "https://okx.example/api/v5/trade/order" })],
] as [string, OrderRequest][])
  it(`does not understand, so does not sign: ${what}`, () => {
    expect(okx.summarizeOrder(changed)).toBeNull();
    expect(titleOfOrder({ capability: "okx", request: changed })).toBe("看不懂的订单");
  });

it("an exchange it does not know is not understood either", () => {
  expect(titleOfOrder({ capability: "constructor", request: request() })).toBe("看不懂的订单");
});

const key = { key: "k", secret: "s", passphrase: "p" };
const at = "2026-12-24T00:00:00.000Z";
it("the signer of exactly this request at this moment is known, and of nothing else", async () => {
  const signed = await okx.signOrder(request(), key, at);
  expect(signed).toMatchObject({ method: "POST", url, body: request().body });
  expect(signed.headers.expTime).toBe(String(Date.parse(at) + 30_000));
  expect(okx.readSigner(request(), signed, at)).toBe("k");
  const { headers } = signed;
  for (const [what, given, when] of [
    [request({ sz: "5" }), signed, at],
    [request(), { ...signed, url: `${url}?a=1` }, at],
    [request(), { ...signed, more: 1 }, at],
    [request(), { ...signed, headers: { ...headers, extra: "1" } }, at],
    [request(), { ...signed, headers: { ...headers, expTime: "99999999999999" } }, at],
    [request(), signed, "2026-12-24T00:00:01.000Z"],
    [request(), null, at],
    [request(), headers, at],
  ] as [OrderRequest, unknown, string][])
    expect(okx.readSigner(what, given, when)).toBeNull();
});

it("a signed question is that question only", async () => {
  const query = okx.buildKeyInfoQuery();
  const signed = await okx.signQuery(query, key, at);
  expect(signed.url).toBe("https://www.okx.com/api/v5/account/config");
  expect(okx.readSigner(query, signed, at)).toBe("k");
  expect(okx.readSigner({ path: "/api/v5/account/balance", query: {} }, signed, at)).toBeNull();
});

// The page that loads this opens the trade key.
it("what the phone loads leads to nothing of the engine's and to no library", async () => {
  const load = new Bun.Transpiler({ loader: "ts" });
  const start = Bun.resolveSync("@sunshine/capabilities/sign", import.meta.dir);
  const seen = new Set([start]);
  for (const file of seen)
    for (const { path } of load.scanImports(await Bun.file(file).text())) {
      expect(path).toStartWith(".");
      seen.add(Bun.resolveSync(path, dirname(file)));
    }
  const names = [...seen].map((f) => relative(dirname(start), f));
  expect(names.sort()).toEqual(["common/summary.ts", "common/urls.ts", "okx/sign.ts", "sign.ts"]);
});

// Everything that opens or locks a trade key is in this one package.
it("what opens a trade key takes nothing but the signers, what all share, and the passkey", async () => {
  const load = new Bun.Transpiler({ loader: "ts" });
  const folder = join(import.meta.dir, "../../../packages/signing/src");
  const taken = new Set<string>();
  for (const name of readdirSync(folder)) {
    const text = await Bun.file(join(folder, name)).text();
    for (const { path } of load.scanImports(text)) if (!path.startsWith(".")) taken.add(path);
  }
  expect([...taken].sort()).toEqual([
    "@simplewebauthn/browser",
    "@sunshine/capabilities/sign",
    "@sunshine/shared/bytes",
    "@sunshine/shared/requests",
    "@sunshine/shared/seal",
  ]);
});

// Each folder of the engine is a subject; were two to need each other, they would be one.
it("no folder of the engine needs one that needs it", async () => {
  const load = new Bun.Transpiler({ loader: "ts" });
  const src = join(import.meta.dir, "../src");
  const needs = new Map<string, Set<string>>();
  for (const file of new Bun.Glob("*/*.ts").scanSync(src)) {
    const from = dirname(file);
    const text = await Bun.file(join(src, file)).text();
    for (const { path } of load.scanImports(text)) {
      if (!path.startsWith(".")) continue;
      const to = dirname(relative(src, join(src, from, path)));
      if (to !== "." && to !== from) needs.set(from, (needs.get(from) ?? new Set()).add(to));
    }
  }
  const both = [...needs].flatMap(([a, to]) => [...to].filter((b) => needs.get(b)?.has(a)));
  expect(both).toEqual([]);
});
