// What the engine makes of OKX's own answers and what it writes to OKX, so that a change to either is
// seen before it is released. In answers/: place, order, positions and config are the examples of
// OKX's API documentation, instruments, no-instrument and no-key what OKX itself answered on
// 2026-12-24. ccxt is taken from the fixed cases of CCXT. An answer that was ever read wrongly gets its file and its line here.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { summaryOf } from "@sunshine/venues/request";
import { priceOf, titleOf } from "@sunshine/venues/request";
import { TRADING } from "@sunshine/venues/trading";
import { Refused } from "../src/util.ts";
import { scene } from "./made.ts";

// No engine runs in here; said, or made.ts would take the run for one of a part of the tests.
scene()();

const { okx } = TRADING;
type Row = Record<string, any>;
const file = (name: string): Promise<any> =>
  Bun.file(join(import.meta.dirname, "answers", `${name}.json`)).json();
const answer = async (name: string, change: Row = {}): Promise<Row> => {
  const said = await file(name);
  return { ...said, data: said.data?.map((row: Row) => ({ ...row, ...change })) };
};
const failed = (code: string): Row => ({ code, msg: "said by OKX", data: [] });
const { byName } = (await file("instruments")) as { byName: Record<string, Row> };
const config = await answer("config", { perm: "read_only,trade" });

const dataFor = (instrument: string, account: Row): Row => ({
  instrument: { code: "0", data: [byName[instrument]] },
  account: { code: "0", data: [{ ...config.data[0], posMode: "net_mode", ...account }] },
});
type Kind = "open" | "close";
const write = (kind: Kind, order: Row, account: Row = {}) => {
  const data = dataFor(order.instrument, account);
  const request = okx.buildOrderRequest({ kind, order }, "sun1", data);
  return { request, estimate: okx.estimateOrder(request, data) };
};

const OPTION = "BTC-USD-270924-100000-C";
const order = { instrument: OPTION, side: "sell", size: "50", price: "0.05" };
const NOW = "立即成交，剩下的取消";
const CROSS = "全仓保证金";
const FEES = "，不含手续费";

for (const [what, kind, wanted, account, body, words] of [
  [
    "an option settled in its coin, sold",
    "open",
    order,
    {},
    `{"instId":"BTC-USD-270924-100000-C","tdMode":"cross","clOrdId":"sun1","side":"sell","ordType":"ioc","px":"0.05","sz":"50"}`,
    [
      "卖出 BTC 看涨期权，行权价 100,000，2027 年 9 月 24 日到期，50 张",
      "每 BTC 不低于 0.05 BTC",
      [NOW, CROSS],
      [
        ["折合", "0.5 BTC"],
        ["合计", `不少于 0.025 BTC${FEES}`],
      ],
    ],
  ],
  [
    "an option settled in USD, bought",
    "open",
    { instrument: "BTC-USD_UM-270326-100000-P", side: "buy", size: "2", price: "1200" },
    {},
    `{"instId":"BTC-USD_UM-270326-100000-P","tdMode":"cross","clOrdId":"sun1","side":"buy","ordType":"ioc","px":"1200","sz":"2"}`,
    [
      "买入 BTC 看跌期权，USD 结算，行权价 100,000，2027 年 3 月 26 日到期，2 张",
      "每 BTC 不高于 1,200 USD",
      [NOW, CROSS],
      [
        ["折合", "0.02 BTC"],
        ["合计", `不超过 24 USD${FEES}`],
      ],
    ],
  ],
  [
    "an option bought in spot mode",
    "open",
    { ...order, side: "buy" },
    { acctLv: "1" },
    `{"instId":"BTC-USD-270924-100000-C","tdMode":"cash","clOrdId":"sun1","side":"buy","ordType":"ioc","px":"0.05","sz":"50"}`,
    [
      "买入 BTC 看涨期权，行权价 100,000，2027 年 9 月 24 日到期，50 张",
      "每 BTC 不高于 0.05 BTC",
      [NOW, "不用保证金"],
      [
        ["折合", "0.5 BTC"],
        ["合计", `不超过 0.025 BTC${FEES}`],
      ],
    ],
  ],
  [
    "a perpetual swap in USDT, closed",
    "close",
    { instrument: "BTC-USDT-SWAP", side: "sell", size: "10", price: "95000.5" },
    {},
    `{"instId":"BTC-USDT-SWAP","tdMode":"cross","clOrdId":"sun1","side":"sell","ordType":"ioc","px":"95000.5","sz":"10","reduceOnly":true}`,
    [
      "卖出 BTC/USDT 永续合约，10 张",
      "每 BTC 不低于 95,000.5 USDT",
      [NOW, CROSS, "只减仓，不会反向开仓"],
      [
        ["折合", "0.1 BTC"],
        ["合计", `不少于 9500.05 USDT${FEES}`],
      ],
    ],
  ],
  [
    "a perpetual swap settled in its coin, a contract being 100 dollars",
    "open",
    { instrument: "BTC-USD-SWAP", side: "buy", size: "10", price: "80000" },
    {},
    `{"instId":"BTC-USD-SWAP","tdMode":"cross","clOrdId":"sun1","side":"buy","ordType":"ioc","px":"80000","sz":"10"}`,
    [
      "买入 BTC/USD 永续合约，BTC 结算，10 张",
      "每 BTC 不高于 80,000 USD",
      [NOW, CROSS],
      [["折合", `1000 USD，按这个价格约 0.0125 BTC${FEES}`]],
    ],
  ],
  [
    "a future where long and short are held side by side",
    "close",
    { instrument: "BTC-USD-270326", side: "buy", size: "1.5", price: "80000" },
    { posMode: "long_short_mode" },
    `{"instId":"BTC-USD-270326","tdMode":"cross","clOrdId":"sun1","side":"buy","ordType":"ioc","px":"80000","sz":"1.5","posSide":"short"}`,
    [
      "买入 BTC/USD 交割合约，BTC 结算，2027 年 3 月 26 日到期，1.5 张",
      "每 BTC 不高于 80,000 USD",
      [NOW, CROSS, "平空"],
      [["折合", `150 USD，按这个价格约 0.001875 BTC${FEES}`]],
    ],
  ],
  [
    "a future settled in USD, closed where OKX takes no reduceOnly",
    "close",
    { instrument: "BTC-USD_UM-270326", side: "sell", size: "3", price: "80000" },
    { acctLv: "4" },
    `{"instId":"BTC-USD_UM-270326","tdMode":"cross","clOrdId":"sun1","side":"sell","ordType":"ioc","px":"80000","sz":"3"}`,
    [
      "卖出 BTC/USD 交割合约，2027 年 3 月 26 日到期，3 张",
      "每 BTC 不低于 80,000 USD",
      [NOW, CROSS],
      [
        ["折合", "0.03 BTC"],
        ["合计", `不少于 2400 USD${FEES}`],
      ],
    ],
  ],
  [
    "a perpetual swap with a margin of its own, whole or not at all",
    "open",
    { ...SWAP("2"), side: "sell", margin: "isolated", fill: "all" },
    {},
    `{"instId":"BTC-USDT-SWAP","tdMode":"isolated","clOrdId":"sun1","side":"sell","ordType":"fok","px":"80000","sz":"2"}`,
    [
      "卖出 BTC/USDT 永续合约，2 张",
      "每 BTC 不低于 80,000 USDT",
      ["立即全部成交，否则全部取消", "逐仓保证金"],
      [
        ["折合", "0.02 BTC"],
        ["合计", `不少于 1600 USDT${FEES}`],
      ],
    ],
  ],
  [
    "spot, bought",
    "open",
    { instrument: "BTC-USDT", side: "buy", size: "0.015", price: "80000" },
    {},
    `{"instId":"BTC-USDT","tdMode":"cash","clOrdId":"sun1","side":"buy","ordType":"ioc","px":"80000","sz":"0.015"}`,
    [
      "买入 BTC 现货，0.015 BTC",
      "每 BTC 不高于 80,000 USDT",
      [NOW, "不用保证金"],
      [["合计", `不超过 1200 USDT${FEES}`]],
    ],
  ],
  [
    "spot in multi-currency margin mode, sold",
    "close",
    { instrument: "BTC-USDT", side: "sell", size: "0.015", price: "80000" },
    { acctLv: "3" },
    `{"instId":"BTC-USDT","tdMode":"cross","clOrdId":"sun1","side":"sell","ordType":"ioc","px":"80000","sz":"0.015"}`,
    [
      "卖出 BTC 现货，0.015 BTC",
      "每 BTC 不低于 80,000 USDT",
      [NOW, CROSS],
      [["合计", `不少于 1200 USDT${FEES}`]],
    ],
  ],
] as [string, Kind, Row, Row, string, unknown[]][])
  test(`intent, request and summary: ${what}`, () => {
    const { request, estimate } = write(kind, wanted, account);
    const url = "https://www.okx.com/api/v5/trade/order";
    expect(request).toEqual({ method: "POST", url, body });
    const summary = summaryOf({ venue: "okx", request })!;
    expect([titleOf(summary), priceOf(summary), summary.terms, estimate]).toEqual(words as never);
  });

for (const [what, why, kind, change, account] of [
  ["an account in spot mode trading a swap", "现货模式", "open", SWAP(), { acctLv: "1" }],
  ["an account that may not trade options", "开通期权", "open", {}, { opAuth: "0" }],
  ["spot sold to open", "现货只能买入开仓", "open", { instrument: "BTC-USDT" }, {}],
  ["spot with a margin", "现货不能选", "open", SPOT("cross"), {}],
  ["an option bought isolated", "不能买入期权", "open", { side: "buy", margin: "isolated" }, {}],
  ["a margin in spot mode", "现货模式", "open", { margin: "isolated" }, { acctLv: "1" }],
  ["a margin that is none", "margin 只能是", "open", { margin: "cash" }, {}],
  ["a fill that is none", "fill 只能是", "open", { fill: "fok" }, {}],
  ["a hundredth of what a swap can be split into", "0.01 的倍数", "open", SWAP("0.001"), {}],
] as [string, string, Kind, Row, Row][])
  test(`not written: ${what}`, () => {
    expect(() => write(kind, { ...order, ...change }, account)).toThrow(why);
  });
function SWAP(size = "1"): Row {
  return { instrument: "BTC-USDT-SWAP", price: "80000", size };
}

function SPOT(margin: string): Row {
  return { instrument: "BTC-USDT", side: "buy", price: "80000", margin };
}

test("an instrument OKX does not have, or says is something else, is no order", async () => {
  const data = dataFor(OPTION, {});
  const intent = { kind: "open", order } as const;
  for (const instrument of [
    await answer("no-instrument"),
    { code: "0", data: [{ ...byName[OPTION], instType: "FUTURES" }] },
    { code: "0", data: [{ ...byName[OPTION], settleCcy: "USDC" }] },
    { code: "0", data: [{ ...byName[OPTION], state: "suspend" }] },
  ])
    expect(() => okx.buildOrderRequest(intent, "sun1", { ...data, instrument })).toThrow(Refused);
});

for (const [what, change, said] of [
  ["taken", {}, "accepted"],
  ["refused", { sCode: "51008", sMsg: "Insufficient" }, "refused"],
  ["a code never seen", { sCode: "59999", sMsg: "New" }, "refused"],
  ["too late", { sCode: "50102" }, "expired"],
  ["not finished", { sCode: "50026" }, "unknown"],
] as const)
  test(`the answer to an order: ${what}`, async () => {
    const at = said === "accepted" ? {} : { code: "1" };
    expect(okx.parseSubmitResult({ ...(await answer("place", change)), ...at }).kind).toBe(said);
  });
test("an answer to an order that says nothing is never taken for a no", () => {
  for (const nothing of [{}, null, { code: "0", data: [] }, failed("50001"), failed("50004")])
    expect(okx.parseSubmitResult(nothing).kind).toBe("unknown");
});

for (const [what, change, said] of [
  ["filled", {}, { kind: "filled", price: "0.012", size: "3" }],
  [
    "filled in part, then ended",
    { state: "canceled", accFillSz: "2" },
    { kind: "filled", price: "0.012", size: "2" },
  ],
  ["ended without a fill", { state: "canceled", accFillSz: "0" }, { kind: "canceled" }],
  ["still there", { state: "live", accFillSz: "0" }, { kind: "live" }],
  ["filling", { state: "partially_filled", accFillSz: "1" }, { kind: "live" }],
] as const)
  test(`an order that is looked up: ${what}`, async () => {
    const option = { instId: OPTION, avgPx: "0.012", accFillSz: "3" };
    expect(okx.parseOrderStatus(await answer("order", { ...option, ...change }))).toEqual(said);
  });
test("an order counts as not there only when OKX says just that", () => {
  expect(okx.parseOrderStatus(failed("51603")).kind).toBe("notFound");
  for (const other of [{}, null, { code: "0", data: [] }, failed("50001"), failed("50011")])
    expect(okx.parseOrderStatus(other).kind).toBe("unknown");
});
test("an order is looked up by the name it was given in the request", () => {
  const { request } = write("open", order);
  const query = { instId: OPTION, clOrdId: "sun1" };
  expect(okx.buildOrderStatusQuery(request)).toEqual({ path: "/api/v5/trade/order", query });
});

for (const [what, change, held] of [
  ["sold", { pos: "-50" }, "-50"],
  ["bought", { pos: "50" }, "50"],
  ["another, with a margin of its own", { pos: "50", mgnMode: "isolated" }, "0"],
  ["nothing of this one", { instId: "BTC-USDT" }, "0"],
] as const)
  test(`what is held: ${what}`, async () => {
    const said = await answer("positions", { instId: OPTION, mgnMode: "cross", ...change });
    expect(okx.parsePosition(write("close", order).request, said)?.toFixed()).toBe(held);
  });
test("long and short held side by side are each closed on their own", async () => {
  const instId = "BTC-USDT-SWAP";
  const [row] = (await answer("positions", { instId, mgnMode: "cross" })).data;
  const both = {
    code: "0",
    data: [
      { ...row, pos: "5", posSide: "long" },
      { ...row, pos: "2", posSide: "short" },
    ],
  };
  const held = (side: string): string => {
    const wanted = { instrument: instId, side, size: "1", price: "80000" };
    const { request } = write("close", wanted, { posMode: "long_short_mode" });
    return okx.parsePosition(request, both)!.toFixed();
  };
  expect([held("sell"), held("buy")]).toEqual(["5", "-2"]);
});
test("what can be sold of a coin is its available balance", () => {
  const { request } = write("close", { ...order, instrument: "BTC-USDT", price: "80000" });
  expect(okx.buildPositionQuery(request)).toEqual({
    path: "/api/v5/account/balance",
    query: { ccy: "BTC" },
  });
  const details = [{ ccy: "BTC", cashBal: "3", availBal: "2" }];
  expect(okx.parsePosition(request, { code: "0", data: [{ details }] })?.toFixed()).toBe("2");
  expect(okx.parsePosition(request, { code: "0", data: [{ details: [] }] })?.toFixed()).toBe("0");
  expect(okx.parsePosition(request, { code: "0", data: [{}] })).toBeNull();
});
test("a position that could not be read is not taken for none", () => {
  const { request } = write("close", order);
  for (const other of [{}, null, failed("50011")])
    expect(okx.parsePosition(request, other)).toBeNull();
});

test("whose key it is and what it may do", async () => {
  expect(okx.parseKeyInfo(await answer("config"))).toEqual({
    kind: "known",
    account: "44705892343619584",
    main: true,
    can: ["read", "trade", "withdraw"],
    bound: false,
    label: "v5 test",
  });
  expect(okx.parseKeyInfo(await answer("no-key"))).toEqual({ kind: "unknown", reason: "50103" });
  expect(okx.parseKeyInfo(failed("50111")).kind).toBe("refused");
});

// What another program that trades on OKX was seen to send and to get back. It writes "limit" and
// "market" where this one fills at once, names itself in "tag", and says of a spot size that it is
// in the coin, which OKX takes a limit order's to be.
const ccxt = await file("ccxt");
const ITS_OWN = ["ordType", "px", "clOrdId", "tag", "tgtCcy", "ccy", "attachAlgoOrds"];
const shared = (body: Row): Row =>
  Object.fromEntries(Object.entries(body).filter(([key]) => !ITS_OWN.includes(key)));

for (const { description, kind, request: theirs } of ccxt.orders)
  test(`the same order as CCXT writes: ${description}`, () => {
    const { instId: instrument, side, sz: size, tdMode, posSide } = theirs;
    const account = {
      acctLv: tdMode === "cash" ? "1" : "3",
      posMode: posSide ? "long_short_mode" : "net_mode",
    };
    const data = {
      instrument: { code: "0", data: [ccxt.instruments[instrument]] },
      account: { code: "0", data: [{ ...config.data[0], ...account }] },
    };
    const intent = { kind, order: { instrument, side, size, price: theirs.px ?? "100" } };
    const request = okx.buildOrderRequest(intent, "sun1", data);
    expect(shared(JSON.parse(request.body))).toEqual(shared(theirs));
    expect(summaryOf({ venue: "okx", request })).not.toBeNull();
    // Theirs says more than the summary can show, so it is not to be signed.
    const more = { ...request, body: JSON.stringify(theirs) };
    expect(summaryOf({ venue: "okx", request: more })).toBeNull();
  });

for (const { description, answer: said } of ccxt.positions)
  test(`a position CCXT was told of: ${description}`, () => {
    const { instId, mgnMode, posSide, pos } = said.data[0];
    const held = (tdMode: string): string => {
      const body = { instId, tdMode, ...(posSide !== "net" && { posSide }) };
      const request = { method: "POST" as const, url: "", body: JSON.stringify(body) };
      return okx.parsePosition(request, said)!.toFixed();
    };
    expect(held(mgnMode)).toBe(posSide === "short" ? `-${pos}` : pos);
    expect(held(mgnMode === "cross" ? "isolated" : "cross")).toBe("0");
  });

test("orders CCXT looked up: one filled, one canceled for the maker's protection", () => {
  expect(ccxt.lookups.map((c: Row) => okx.parseOrderStatus(c.answer))).toEqual([
    { kind: "filled", price: "101.58", size: "0.1" },
    { kind: "canceled" },
  ]);
});

// The codes NautilusTrader holds to say nothing of the order, or to be worth another try.
test.each(["50001", "50004", "50005", "50013", "50026"])(
  "OKX %s does not say that there is no order",
  (code) => {
    expect(okx.parseSubmitResult(failed(code)).kind).toBe("unknown");
  },
);
