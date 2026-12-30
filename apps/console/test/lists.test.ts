// What the lists count and sort: what waits for the owner, which orders are over, the coins
// strategies count in, and the keys a version still needs.
import { MACHINES } from "@sunshine/shared/machine";
import { Manifest } from "@sunshine/strategy/package";
import { describe, expect, it } from "vite-plus/test";
import { coinsOf } from "@/parts/areas";
import { SIGNABLE, toDo } from "@/parts/frame";
import { accountOf, needed } from "@/parts/keys";
import { OVER } from "@/parts/rows";
import { board, key, order, strategy, version } from "./made";

describe("what waits for the owner", () => {
  it("is every order to sign and every version to review", () => {
    const waiting = board({
      orders: [order("a", "waiting"), order("b", "resign")],
      versions: [version()],
    });
    expect(toDo(waiting)).toBe(3);
  });
  it("is not an order that is on its way or over", () => {
    const states = ["recorded", "sent", "checking", "filled", "unfilled", "rejected", "void"];
    expect(toDo(board({ orders: states.map((s) => order(s, s)) }))).toBe(0);
  });
  it("is not an order already signed and handed over, though the engine has not answered", () => {
    const signed = board({ orders: [order("a", "waiting"), order("b", "waiting")], signed: ["a"] });
    expect(toDo(signed)).toBe(1);
  });
  it("is nothing before the board is read", () => {
    expect(toDo()).toBe(0);
  });
  it("an order can be signed in exactly the states its machine takes a signature in", () => {
    const takes = MACHINES.order.transitions
      .filter((t) => t.on === "SIGNED")
      .flatMap((t) => t.from);
    expect([...SIGNABLE].sort()).toEqual([...new Set(takes)].sort());
  });
});

describe("an order that is over", () => {
  it("is one in a state its machine never leaves", () => {
    const final = Object.entries(MACHINES.order.states).flatMap(([s, of]) => (of.final ? [s] : []));
    expect([...OVER].sort()).toEqual(final.sort());
  });
  it("is never one that can still be signed", () => {
    expect(SIGNABLE.filter((s) => OVER.includes(s))).toEqual([]);
  });
});

describe("the coins strategies count in", () => {
  const counting = (id: string, coin: string, state = "on") =>
    strategy({ id, state, funds: { metric: "funds", coin, now: 1 } });
  const coins = (...of: ReturnType<typeof strategy>[]) => coinsOf(of).map(([coin]) => coin);
  it("come with that of most strategies first", () => {
    expect(coins(counting("a", "ETH"), counting("b", "BTC"), counting("c", "BTC"))).toEqual([
      "BTC",
      "ETH",
    ]);
  });
  it("come by the alphabet where as many count in each", () => {
    expect(coins(counting("a", "USDT"), counting("b", "BTC"))).toEqual(["BTC", "USDT"]);
  });
  it("leave out a strategy that is off and one that says no funds", () => {
    const off = [counting("a", "ETH", "off"), counting("b", "ETH", "off")];
    expect(coins(...off, counting("c", "BTC"), strategy({ id: "d" }))).toEqual(["BTC"]);
  });
  it("have a colour each", () => {
    const three = coinsOf([counting("a", "BTC"), counting("b", "ETH"), counting("c", "USDT")]);
    expect(new Set(three.map(([, hue]) => hue.join())).size).toBe(3);
  });
  it("are none where no strategy counts anything", () => {
    expect(coinsOf([strategy()])).toEqual([]);
  });
});

describe("the account a key is of", () => {
  it("is called what the owner calls it", () => {
    expect(accountOf(key({ accountName: "主账户" }))).toBe("主账户");
  });
  it("without a name is told by the last four digits of its number at the exchange", () => {
    expect(accountOf(key({ account: "5550001234", accountName: "" }))).toBe("账户@1234");
  });
});

describe("the keys a version needs", () => {
  const manifest = (...tools: string[]) =>
    Manifest.parse({
      ...{ id: "trader", name: "试单" },
      use: tools.map((tool) => ({ tool: `okx.${tool}`, why: "试一试" })),
      actions: { tick: { every: "30s" } },
    });
  const trader = manifest("readMarket", "proposeOrder", "followOrder");

  it("are all there: nothing is missing", () => {
    const chosen = { trade: "key-1", read: "key-2" };
    expect(needed(trader, chosen)).toEqual({ keys: chosen, missing: "" });
  });
  it("lack the trade key first, the one the owner signs with", () => {
    expect(needed(trader, {}).missing).toBe("还缺交易密钥");
    expect(needed(trader, { read: "key-2" }).missing).toBe("还缺交易密钥");
  });
  it("lack the read-only key once the trade key is chosen", () => {
    expect(needed(trader, { trade: "key-1" }).missing).toBe("还缺只读密钥");
  });
  it("are not a key that an earlier version needed and this one does not", () => {
    const reader = manifest("readAccount");
    const chosen = { trade: "key-1", read: "key-2" };
    expect(needed(reader, chosen)).toEqual({ keys: { read: "key-2" }, missing: "" });
  });
  it("are none for a strategy that only reads the market", () => {
    const watcher = manifest("readMarket");
    expect(needed(watcher, { trade: "key-1" })).toEqual({ keys: {}, missing: "" });
  });
});
