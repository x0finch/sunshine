import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import { OkxVenue, VenueBook, decimal, signedSum } from "../src/okx.ts";

interface Call {
  url: string;
  init: RequestInit;
}

function venue(reply: (call: Call) => Response | Promise<Response>, demo = true) {
  const calls: Call[] = [];
  const v = new OkxVenue(
    { apiKey: "key", secret: "secret", passphrase: "pass" },
    {
      demo,
      now: () => new Date("2026-12-08T09:08:57.715Z"),
      fetch: (async (url: string, init: RequestInit) => {
        const call = { url, init };
        calls.push(call);
        return reply(call);
      }) as typeof fetch,
    },
  );
  return { v, calls };
}

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ref = { clOrdId: "abc", subaccount: "sma", instrument: "BTC-USD-261218-92000-P" };

describe("OKX client", () => {
  it("signs timestamp + method + path + body as the docs describe", async () => {
    const { v, calls } = venue(() =>
      json({ code: "0", msg: "", data: [{ ordId: "1", sCode: "0", sMsg: "" }] }),
    );
    await v.place({ ...ref, side: "sell", size: "12", price: "0.0155" });
    const call = calls[0]!;
    const headers = call.init.headers as Record<string, string>;
    const body = call.init.body as string;
    const want = createHmac("sha256", "secret")
      .update(`2026-12-08T09:08:57.715ZPOST/api/v5/trade/order${body}`)
      .digest("base64");
    expect(headers["OK-ACCESS-SIGN"]).toBe(want);
    expect(headers["x-simulated-trading"]).toBe("1");
    expect(JSON.parse(body)).toEqual({
      instId: ref.instrument,
      tdMode: "cross",
      clOrdId: "abc",
      side: "sell",
      ordType: "limit",
      px: "0.0155",
      sz: "12",
    });
  });

  it("signs the query string of a GET as part of the path", async () => {
    const { v, calls } = venue(() =>
      json({ code: "51603", msg: "Order does not exist", data: [] }),
    );
    expect(await v.query(ref)).toEqual({ kind: "absent" });
    const path = new URL(calls[0]!.url).pathname + new URL(calls[0]!.url).search;
    const headers = calls[0]!.init.headers as Record<string, string>;
    const want = createHmac("sha256", "secret")
      .update(`2026-12-08T09:08:57.715ZGET${path}`)
      .digest("base64");
    expect(headers["OK-ACCESS-SIGN"]).toBe(want);
  });

  it("never marks live orders as demo ones", async () => {
    const { v, calls } = venue(() => json({ code: "0", msg: "", data: [] }), false);
    await v.cancel(ref);
    expect(
      (calls[0]!.init.headers as Record<string, string>)["x-simulated-trading"],
    ).toBeUndefined();
  });

  it("tells a refusal from a lost answer", async () => {
    const refused = venue(() =>
      json({
        code: "1",
        msg: "",
        data: [{ ordId: "", sCode: "51008", sMsg: "Insufficient balance" }],
      }),
    );
    expect(await refused.v.place({ ...ref, side: "sell", size: "1", price: "1" })).toEqual({
      kind: "refused",
      reason: "51008 Insufficient balance",
    });
    const lost = venue(() => {
      throw new Error("socket hang up");
    });
    expect(await lost.v.place({ ...ref, side: "sell", size: "1", price: "1" })).toEqual({
      kind: "unknown",
    });
    const down = venue(() => json({}, 503));
    expect(await down.v.place({ ...ref, side: "sell", size: "1", price: "1" })).toEqual({
      kind: "unknown",
    });
  });

  it.each([
    ["null", "null"],
    ["a list", "[]"],
    ["code 0 without data", '{"code":"0","msg":""}'],
    ["data an object", '{"code":"0","data":{"ordId":"1"}}'],
    ["a row that is a string", '{"code":"0","data":["x"]}'],
    ["the service did not finish", '{"code":"50004","msg":"timeout"}'],
  ])("takes a send answered with %s as possibly placed, never as refused", async (_, raw) => {
    const { v } = venue(() => new Response(raw, { status: 400 }));
    expect(await v.place({ ...ref, side: "sell", size: "1", price: "1" })).toEqual({
      kind: "unknown",
    });
  });

  it("takes a send refused with a code and no data as refused", async () => {
    const { v } = venue(() => json({ code: "50113", msg: "Invalid Sign" }, 401));
    expect(await v.place({ ...ref, side: "sell", size: "1", price: "1" })).toEqual({
      kind: "refused",
      reason: "50113 Invalid Sign",
    });
  });

  it.each([
    ["null", "null"],
    ["code 0 without data", '{"code":"0","msg":""}'],
    ["data an object", '{"code":"0","data":{"ordId":"1"}}'],
    ["a row that is a list", '{"code":"0","data":[["live"]]}'],
    [
      "a fill that is not a decimal",
      '{"code":"0","data":[{"ordId":"1","state":"live","accFillSz":"x","avgPx":""}]}',
    ],
  ])("takes a query answered with %s as failed", async (_, raw) => {
    const { v } = venue(() => new Response(raw, { status: 400 }));
    expect(await v.query(ref)).toEqual({ kind: "failed" });
  });

  it("reads order states", async () => {
    const row = (state: string, accFillSz: string, avgPx: string) =>
      venue(() => json({ code: "0", msg: "", data: [{ ordId: "7", state, accFillSz, avgPx }] })).v;
    expect(await row("live", "0", "").query(ref)).toEqual({
      kind: "live",
      venueOrderId: "7",
      filled: "0",
      avgPrice: null,
    });
    expect(await row("partially_filled", "5", "0.0150").query(ref)).toEqual({
      kind: "live",
      venueOrderId: "7",
      filled: "5",
      avgPrice: "0.015",
    });
    expect(await row("filled", "12", "0.0155").query(ref)).toEqual({
      kind: "done",
      filled: "12",
      avgPrice: "0.0155",
    });
    expect(await row("canceled", "0", "").query(ref)).toEqual({
      kind: "done",
      filled: "0",
      avgPrice: null,
    });
    expect(await row("weird", "0", "").query(ref)).toEqual({ kind: "failed" });
  });

  it("normalises venue decimals to the contract form", () => {
    expect(decimal("12.0")).toBe("12");
    expect(decimal("0.01550")).toBe("0.0155");
    expect(decimal("007")).toBe("7");
    expect(decimal("")).toBeNull();
    expect(() => decimal("-1")).toThrow("not a decimal");
  });
});

describe("contract terms", () => {
  it("are coin per contract and the expiry from the instrument definition, read once", async () => {
    const { v, calls } = venue(() =>
      json({
        code: "0",
        msg: "",
        data: [{ ctVal: "1", ctMult: "0.01", ctValCcy: "BTC", expTime: "1797580800000" }],
      }),
    );
    const terms = { size: "0.01", expiresAt: new Date("2026-12-18T08:00:00Z") };
    expect(await v.contractTerms(ref.instrument)).toEqual(terms);
    expect(await v.contractTerms(ref.instrument)).toEqual(terms);
    expect(calls.map((c) => new URL(c.url).search)).toEqual([
      "?instType=OPTION&instId=BTC-USD-261218-92000-P",
    ]);
  });

  it("are unknown when the venue does not give them", async () => {
    const { v } = venue(() =>
      json({ code: "51001", msg: "Instrument ID does not exist", data: [] }),
    );
    expect(await v.contractTerms("BTC-USD-SWAP")).toBeNull();
  });

  it("have no expiry for an instrument that does not expire", async () => {
    const { v } = venue(() =>
      json({ code: "0", msg: "", data: [{ ctVal: "100", ctMult: "1", expTime: "" }] }),
    );
    expect(await v.contractTerms("BTC-USD-SWAP")).toEqual({ size: "100", expiresAt: null });
  });
});

describe("a position (#72)", () => {
  const inst = "BTC-USD-261218-92000-P";

  it("sums the instrument's rows, short as negative, from the account's positions", async () => {
    const { v, calls } = venue(() =>
      json({
        code: "0",
        msg: "",
        data: [
          { instId: inst, pos: "-12", posSide: "net" },
          { instId: inst, pos: "2.5", posSide: "net" },
          { instId: "BTC-USD-261218-90000-P", pos: "-40", posSide: "net" },
        ],
      }),
    );
    expect(await v.position({ subaccount: "sma", instrument: inst })).toBe("-9.5");
    expect(calls[0]!.url).toContain(`/api/v5/account/positions?instId=${inst}`);
  });

  it("reads a long/short-mode row by its side, and none as zero", async () => {
    const short = venue(() =>
      json({ code: "0", msg: "", data: [{ instId: inst, pos: "3", posSide: "short" }] }),
    );
    expect(await short.v.position({ subaccount: "sma", instrument: inst })).toBe("-3");
    const none = venue(() => json({ code: "0", msg: "", data: [] }));
    expect(await none.v.position({ subaccount: "sma", instrument: inst })).toBe("0");
  });

  it("is unknown when the venue fails, refuses or answers something unreadable", async () => {
    for (const reply of [
      () => json({}, 503),
      () => json({ code: "50113", msg: "Invalid sign", data: [] }),
      () => json({ code: "0", msg: "", data: [{ instId: inst, pos: "a lot" }] }),
      () => {
        throw new Error("timeout");
      },
    ]) {
      const { v } = venue(reply);
      expect(await v.position({ subaccount: "sma", instrument: inst })).toBeNull();
    }
  });
});

describe("signed sums", () => {
  it("adds signed decimals exactly", () => {
    expect(signedSum([])).toBe("0");
    expect(signedSum(["-12", "12"])).toBe("0");
    expect(signedSum(["0.1", "-0.35", "1"])).toBe("0.75");
    expect(signedSum(["-0.5"])).toBe("-0.5");
  });
});

describe("one book for demo and live strategies", () => {
  /** OKX as it treats each key: a demo key answers only with the demo header, a live one only without. */
  function venue() {
    const sent: { key: string; demo: boolean; path: string }[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const key = headers["OK-ACCESS-KEY"] ?? "";
      const demo = headers["x-simulated-trading"] === "1";
      const path = new URL(url).pathname;
      if (key.startsWith("demo-") !== demo) {
        return new Response(JSON.stringify({ code: "50101", msg: "", data: [] }));
      }
      sent.push({ key, demo, path });
      const data = path.endsWith("/account/config")
        ? [{ perm: "read_only,trade", ip: "203.0.113.7", uid: "1", mainUid: "2" }]
        : [{ ordId: "9", sCode: "0", sMsg: "" }];
      return new Response(JSON.stringify({ code: "0", msg: "", data }));
    }) as typeof fetch;
    return { book: new VenueBook({ fetch: fake }), sent };
  }
  const creds = (apiKey: string) => ({ apiKey, secret: "s", passphrase: "p" });
  const order = (subaccount: string, env: "demo" | "live") => ({
    clOrdId: `c${subaccount}`,
    subaccount,
    slot: "main-trade",
    env,
    instrument: "BTC-USD-261218-100000-P",
    side: "sell" as const,
    size: "1",
    price: "0.01",
  });

  it("finds each key's environment, live first, and sends each order to it", async () => {
    const { book, sent } = venue();
    const demo = await book.detect(creds("demo-a"));
    const live = await book.detect(creds("live-b"));
    expect([demo.venue.env, live.venue.env]).toEqual(["demo", "live"]);
    expect(demo.answer.kind === "config" && demo.answer.config.env).toBe("demo");
    book.set("a/main-trade", demo.venue);
    book.set("b/main-trade", live.venue);
    sent.length = 0;
    expect((await book.place(order("a", "demo"))).kind).toBe("sent");
    expect((await book.place(order("b", "live"))).kind).toBe("sent");
    expect(sent.map((x) => [x.key, x.demo])).toEqual([
      ["demo-a", true],
      ["live-b", false],
    ]);
  });

  it("refuses an order for the other environment than its key's, sending nothing", async () => {
    const { book, sent } = venue();
    book.set("a/main-trade", (await book.detect(creds("demo-a"))).venue);
    sent.length = 0;
    const r = await book.place(order("a", "live"));
    expect(r).toEqual({
      kind: "refused",
      reason: "the trade key for a/main-trade is a demo key, the order is for live",
    });
    expect(sent).toEqual([]);
  });
});
