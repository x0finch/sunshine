// B3, B4, B5: a strategy's own limits from its registration, the orders-per-day cap, and the
// registration contract with limits. The deploy rules here: BTC-USD- only, size 20, band 0.2.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId, privateKeyFromSeedHex } from "../src/codec.ts";
import { registrationV2Problems } from "../src/contracts.ts";
import { INSTRUMENT, order, passkey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";
import type { Rules } from "../src/rules.ts";

const DEPLOY: Rules = { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 };
const LATER = "BTC-USD-261225-92000-P";

let w: World;
beforeEach(async () => {
  w = await world();
  w.venue.marks.set(LATER, "0.016");
  w.venue.marks.set("ETH-USD-261218-3000-P", "0.016");
});

async function enabled(limits?: Record<string, unknown>, rules: Rules = DEPLOY) {
  const s = w.signer({ rules });
  await s.start();
  w.register("enable", limits === undefined ? {} : { limits });
  await s.tick();
  return s;
}

const detail = (w: World, id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

describe("a strategy's own limits", () => {
  it("cannot be exceeded: instruments, size and price band", async () => {
    const s = await enabled({
      instruments: ["BTC-USD-261218-"],
      max_size: "5",
      price_band: "0.05",
    });
    const big = w.open({ size: "6" });
    const elsewhere = w.open({ size: "5", instrument: LATER });
    const cheap = w.open({ size: "5", price: "0.015" });
    const ok = w.open({ size: "5" });
    await s.tick();
    expect(detail(w, big)).toBe("size 6 exceeds 5");
    expect(detail(w, elsewhere)).toMatch(/not in the strategy's limits/);
    expect(detail(w, cheap)).toMatch(/too far below the mark/);
    expect(await w.waiting(ok)).toBe(true);
    w.approve(ok);
    await s.tick();
    expect(w.statuses(ok)).toEqual(["accepted", "sent"]);
  });

  it("are the only limits when the signer's config gives no rules", async () => {
    const s = await enabled(
      { instruments: ["BTC-USD-261218-"], max_size: "5", price_band: "0.05" },
      {},
    );
    const big = w.open({ size: "6" });
    const elsewhere = w.open({ size: "5", instrument: LATER });
    const cheap = w.open({ size: "5", price: "0.015" });
    const ok = w.open({ size: "5" });
    await s.tick();
    expect(detail(w, big)).toBe("size 6 exceeds 5");
    expect(detail(w, elsewhere)).toMatch(/not in the strategy's limits/);
    expect(detail(w, cheap)).toMatch(/too far below the mark/);
    expect(await w.waiting(ok)).toBe(true);
  });

  it("never loosen the deploy rules, however loose they are", async () => {
    const s = await enabled({ instruments: ["ETH-", "BTC-"], max_size: "50", price_band: "0.5" });
    const big = w.open({ size: "21" });
    const cheap = w.open({ price: "0.012" });
    const eth = w.open({ instrument: "ETH-USD-261218-3000-P" });
    await s.tick();
    expect(detail(w, big)).toBe("size 21 exceeds 20");
    expect(detail(w, cheap)).toMatch(/too far below the mark/);
    expect(detail(w, eth)).toMatch(/is not allowed/);
  });

  it("are checked again after approval, against the mark then", async () => {
    const s = await enabled({ price_band: "0.05" });
    const id = w.open();
    await s.tick();
    expect(await w.waiting(id)).toBe(true);
    // 0.0155 is within the deploy band of 0.0165 but not within the strategy's.
    w.venue.marks.set(INSTRUMENT, "0.0165");
    w.approve(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["rejected"]);
    expect(w.venue.placed()).toEqual([]);
  });

  it("are replaced by a new enable; an enable without limits leaves the deploy rules", async () => {
    const s = await enabled({ max_size: "5" });
    const eight = w.open({ size: "8" });
    await s.tick();
    expect(w.statuses(eight)).toEqual(["rejected"]);
    w.register("enable", { limits: { max_size: "10" } });
    await s.tick();
    const again = w.open({ size: "8" });
    await s.tick();
    expect(await w.waiting(again)).toBe(true);
    w.register("enable");
    await s.tick();
    const fifteen = w.open({ size: "15" });
    await s.tick();
    expect(await w.waiting(fifteen)).toBe(true);
  });

  it("are dropped by a disable", async () => {
    const s = await enabled({ max_size: "5" });
    w.register("disable");
    await s.tick();
    const off = w.open({ size: "1" });
    await s.tick();
    expect(detail(w, off)).toMatch(/not registered/);
    w.register("enable");
    await s.tick();
    // The refusal of an unregistered strategy did not spend its nonce.
    const eight = w.submit({ kind: "open", order: order({ size: "8" }) }, { nonce: 0 });
    await s.tick();
    expect(await w.waiting(eight)).toBe(true);
  });

  it("survive a restart", async () => {
    await enabled({ max_size: "5" });
    const again = w.signer({ rules: DEPLOY });
    await again.start();
    const six = w.open({ size: "6" });
    const five = w.open({ size: "5" });
    await again.tick();
    expect(detail(w, six)).toBe("size 6 exceeds 5");
    expect(await w.waiting(five)).toBe(true);
  });
});

describe("orders per day", () => {
  it("refuses beyond the cap, before and after approval, and does not count cancels", async () => {
    const s = await enabled({ max_orders_per_day: 2 });
    const a = w.open();
    w.approve(a);
    await s.tick();
    const b = w.open({ price: "0.0156" });
    const c = w.open({ price: "0.0157" });
    await s.tick();
    const cancel = w.submit({ kind: "cancel", parent: a });
    await s.tick();
    expect(w.statuses(cancel)).toEqual(["accepted", "canceled"]);
    w.approve(b);
    await s.tick();
    expect(w.statuses(b)).toEqual(["accepted", "sent"]);
    w.approve(c);
    await s.tick();
    expect(w.statuses(c)).toEqual(["rejected"]);
    expect(detail(w, c)).toBe("SmaStrike-001 has reached 2 orders today (UTC)");
    const d = w.open({ price: "0.0158" });
    await s.tick();
    expect(w.statuses(d)).toEqual(["rejected"]);
  });

  it("never refuses a close: with the cap reached a close is placed while an open is refused", async () => {
    const s = await enabled({ max_orders_per_day: 1 });
    const a = w.open();
    w.approve(a);
    await s.tick();
    w.venue.fill(clientOrderId(a), "12", true);
    await s.tick();
    const close = w.submit({
      kind: "close",
      parent: a,
      order: order({ side: "buy", price: "0.017" }),
    });
    const more = w.open({ price: "0.0156" });
    w.approve(close);
    await s.tick();
    expect(w.statuses(close)).toEqual(["accepted", "sent"]);
    expect(detail(w, more)).toBe("SmaStrike-001 has reached 1 orders today (UTC)");
  });

  it("does not let closes use up the cap for opens, after a restart too", async () => {
    const rules = { ...DEPLOY, maxOrdersPerDay: 2 };
    const s = await enabled(undefined, rules);
    const a = w.open();
    w.approve(a);
    await s.tick();
    w.venue.fill(clientOrderId(a), "12", true);
    await s.tick();
    for (const size of ["4", "4"]) {
      const close = w.submit({
        kind: "close",
        parent: a,
        order: order({ side: "buy", price: "0.017", size }),
      });
      w.approve(close);
      await s.tick();
      expect(w.statuses(close)).toEqual(["accepted", "sent"]);
    }
    const again = w.signer({ rules });
    await again.start();
    const b = w.open({ price: "0.0156" });
    w.approve(b);
    await again.tick();
    expect(w.statuses(b)).toEqual(["accepted", "sent"]);
    const c = w.open({ price: "0.0157" });
    await again.tick();
    expect(detail(w, c)).toBe("SmaStrike-001 has reached 2 orders today (UTC)");
  });

  it("takes the deploy rules' cap as the ceiling", async () => {
    const s = await enabled({ max_orders_per_day: 5 }, { ...DEPLOY, maxOrdersPerDay: 1 });
    const a = w.open();
    w.approve(a);
    await s.tick();
    const b = w.open({ price: "0.0156" });
    await s.tick();
    expect(w.statuses(a)).toEqual(["accepted", "sent"]);
    expect(detail(w, b)).toBe("SmaStrike-001 has reached 1 orders today (UTC)");
  });

  it("holds across a restart", async () => {
    const rules = { ...DEPLOY, maxOrdersPerDay: 1 };
    const s = w.signer({ rules });
    await s.start();
    const a = w.open();
    w.approve(a);
    await s.tick();
    const again = w.signer({ rules });
    await again.start();
    const b = w.open({ price: "0.0156" });
    await again.tick();
    expect(w.statuses(b)).toEqual(["rejected"]);
  });

  it("resets at 00:00 UTC", async () => {
    w.clock.now = new Date("2026-12-07T23:50:00Z");
    const rules = { ...DEPLOY, maxOrdersPerDay: 1 };
    const s = w.signer({ rules });
    await s.start();
    const until = { expires_at: "2026-12-08T00:30:00Z" };
    const a = w.submit({ kind: "open", order: order() }, until);
    w.approve(a);
    await s.tick();
    const b = w.submit({ kind: "open", order: order({ price: "0.0156" }) }, until);
    await s.tick();
    expect(w.statuses(b)).toEqual(["rejected"]);
    w.clock.now = new Date("2026-12-08T00:00:00Z");
    const c = w.submit({ kind: "open", order: order({ price: "0.0157" }) }, until);
    await s.tick();
    w.approve(c);
    await s.tick();
    expect(w.statuses(c)).toEqual(["accepted", "sent"]);
  });
});

describe("the registration contract with limits", () => {
  const vectors = JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/vectors.json", import.meta.url), "utf8"),
  ) as { test_private_key_seed: string };
  const v = JSON.parse(
    readFileSync(
      new URL("../../../contracts/vectors/registration.v2.json", import.meta.url),
      "utf8",
    ),
  ) as { valid: { name: string; registration: { id: string; body: Record<string, unknown> } }[] };

  it("registers the shared vector's strategy and enforces its manifest's limits", async () => {
    const enable = v.valid.find((c) => c.name === "enable")!.registration;
    expect(registrationV2Problems(enable)).toEqual([]);
    // The vector's registration expires at 09:10 on the 9th.
    w.clock.now = new Date("2026-12-09T09:00:00Z");
    const s = w.signer();
    await s.start();
    w.store.addRegistration(enable.id, enable.body, passkey.approve(enable.id));
    await s.tick();
    const key = privateKeyFromSeedHex(vectors.test_private_key_seed);
    const as = (nonce: number) => ({
      strategy: "SmaStrike-002",
      subaccount: "sub-btc-01",
      nonce,
      expires_at: "2026-12-09T09:30:00Z",
    });
    const six = w.submit({ kind: "open", order: order({ size: "6" }) }, as(0), key);
    const five = w.submit({ kind: "open", order: order({ size: "5" }) }, as(1), key);
    await s.tick();
    expect(detail(w, six)).toBe("size 6 exceeds 5");
    expect(await w.waiting(five)).toBe(true);
  });
});
