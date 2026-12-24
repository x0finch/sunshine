// What the engine makes of OKX's own answers, so that a change to how it reads them is seen before
// it is released. In answers/: place, order, positions and config are the examples of OKX's API
// documentation, instrument, no-instrument and no-key what OKX itself answered on 2026-12-24.
// An answer that was ever read wrongly gets its file and its line here.
import { expect, test } from "bun:test";
import { join } from "node:path";
import * as okx from "../src/okx.ts";
import { Refused } from "../src/util.ts";
import { scene } from "./made.ts";

// No engine runs in here; said, or made.ts would take the run for one of a part of the tests.
scene()();

type Row = Record<string, unknown>;
const answer = async (name: string, change: Row = {}): Promise<okx.Answer> => {
  const said = await Bun.file(join(import.meta.dirname, "answers", `${name}.json`)).json();
  return { ...said, data: said.data?.map((row: Row) => ({ ...row, ...change })) };
};
const failed = (code: string): okx.Answer => ({ code, msg: "said by OKX", data: [] });
const instrument = await answer("instrument");
const NAME = String(instrument.data![0]!.instId);
const order = { instrument: NAME, side: "sell", size: "3", price: "0.0125" };
const config = await answer("config");

test("an order is written byte for byte as OKX is to get it", () => {
  const { method, path, body } = okx.request(order, "sun1", { instrument, account: config });
  expect(`${method} ${path}`).toBe("POST /api/v5/trade/order");
  expect(body).toBe(
    `{"instId":"${NAME}","tdMode":"cross","clOrdId":"sun1","side":"sell","ordType":"ioc","px":"0.0125","sz":"3"}`,
  );
});

test("what it comes to is worked out from OKX's own instrument", () => {
  const { price } = okx.describe(order, { instrument, account: config });
  // Three contracts of a hundredth of a coin.
  expect(price).toBe("每 BTC 不低于 0.0125 BTC，合计不少于 0.000375 BTC，不含手续费");
});

test("an instrument OKX does not have is no order", async () => {
  const facts = { instrument: await answer("no-instrument"), account: config };
  expect(() => okx.describe(order, facts)).toThrow(Refused);
});

for (const [what, change, said] of [
  ["taken", {}, "taken"],
  ["refused", { sCode: "51008", sMsg: "Insufficient" }, "refused"],
  ["a code never seen", { sCode: "59999", sMsg: "New" }, "refused"],
  ["too late", { sCode: "50102" }, "expired"],
  ["not finished", { sCode: "50026" }, "unknown"],
] as const)
  test(`the answer to an order: ${what}`, async () => {
    const at = said === "taken" ? {} : { code: "1" };
    expect(okx.readSend({ ...(await answer("place", change)), ...at }).result).toBe(said);
  });
test("an answer to an order that says nothing is never taken for a no", () => {
  for (const nothing of [{}, { code: "0", data: [] }, failed("50001"), failed("50004")])
    expect(okx.readSend(nothing).result).toBe("unknown");
});

for (const [what, change, said] of [
  ["filled", {}, { result: "filled", fill: "均价 0.012 BTC" }],
  [
    "filled in part, then ended",
    { state: "canceled", accFillSz: "2" },
    { result: "filled", fill: "均价 0.012 BTC（只成交了 2 张）" },
  ],
  ["ended without a fill", { state: "canceled", accFillSz: "0" }, { result: "canceled" }],
  ["still there", { state: "live", accFillSz: "0" }, { result: "live" }],
  ["filling", { state: "partially_filled", accFillSz: "1" }, { result: "live" }],
] as const)
  test(`an order that is looked up: ${what}`, async () => {
    const option = { instId: NAME, avgPx: "0.012", accFillSz: "3" };
    expect(okx.readLookup(await answer("order", { ...option, ...change }))).toMatchObject(said);
  });
test("an order counts as not there only when OKX says just that", () => {
  expect(okx.readLookup(failed("51603")).result).toBe("absent");
  for (const other of [{}, { code: "0", data: [] }, failed("50001"), failed("50011")])
    expect(okx.readLookup(other).result).toBe("unknown");
});

for (const [what, change, held] of [
  ["sold", { pos: "-50" }, "-50"],
  ["bought", { pos: "50" }, "50"],
  ["sold, in an account that keeps both sides", { pos: "50", posSide: "short" }, "-50"],
  ["nothing of this one", { instId: "BTC-USDT" }, "0"],
] as const)
  test(`what is held: ${what}`, async () => {
    const said = await answer("positions", { instId: NAME, ...change });
    expect(okx.held(order, said)?.toFixed()).toBe(held);
  });
test("a position that could not be read is not taken for none", () => {
  for (const other of [{}, failed("50011")]) expect(okx.held(order, other)).toBeNull();
});

test("whose key it is and what it may do", async () => {
  expect(okx.readIdentity(config)).toEqual({
    account: "44705892343619584",
    main: true,
    can: ["read", "trade", "withdraw"],
    bound: false,
    label: "v5 test",
  });
  expect(okx.readIdentity(await answer("no-key"))).toEqual({ unknown: "50103" });
  expect(okx.readIdentity(failed("50111"))).toHaveProperty("refused");
});
