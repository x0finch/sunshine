// B10: a close can only reduce what its parent opened. The parent here sold 12 and filled all.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import type { Signer } from "../src/signer.ts";
import { freshStateDb } from "./helpers/state.ts";
import { order, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const LATER = "BTC-USD-261225-92000-P";

let w: World;
let s: Signer;
let parent: string;
beforeEach(async () => {
  w = await world();
  w.venue.marks.set(LATER, "0.016");
  s = w.signer();
  await s.start();
  parent = w.open();
  w.approve(parent);
  await s.tick();
  w.venue.fill(clientOrderId(parent), "12", true);
  await s.tick();
});

const close = (size: string, over: Partial<ReturnType<typeof order>> = {}) =>
  w.submit({ kind: "close", parent, order: order({ side: "buy", price: "0.017", size, ...over }) });

const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

describe("a close", () => {
  it("naming another instrument than its parent's is refused", async () => {
    const elsewhere = close("12", { instrument: LATER });
    await s.tick();
    expect(w.statuses(elsewhere)).toEqual(["rejected"]);
    expect(detail(elsewhere)).toMatch(/must name its parent's instrument/);
    expect(w.venue.placed()).toHaveLength(1);
  });

  it("naming another instrument is refused when the signer is tighten-only too", async () => {
    w.db = await freshStateDb();
    const again = w.signer();
    await again.start();
    expect(again.tightenOnly).toMatch(/lost/);
    const elsewhere = close("12", { instrument: LATER });
    w.approve(elsewhere);
    await again.tick();
    expect(w.statuses(elsewhere)).toEqual(["rejected"]);
    expect(w.venue.placed()).toHaveLength(1);
  });

  it("naming a close, or a reprice of one, is refused, also when tighten-only", async () => {
    const first = close("12");
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "2", false);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: first, price: "0.0175" });
    w.approve(reprice);
    await s.tick();
    w.venue.fill(clientOrderId(reprice), "10", true);
    await s.tick();
    const sell = { side: "sell", price: "0.0155" } as const;
    const ofClose = w.submit({
      kind: "close",
      parent: first,
      order: order({ ...sell, size: "2" }),
    });
    const ofReprice = w.submit({
      kind: "close",
      parent: reprice,
      order: order({ ...sell, size: "10" }),
    });
    await s.tick();
    expect(detail(ofClose)).toBe("a close must name an item that opens");
    expect(detail(ofReprice)).toBe("a close must name an item that opens");
    w.db = await freshStateDb();
    const again = w.signer();
    await again.start();
    expect(again.tightenOnly).toMatch(/lost/);
    const lost = w.submit({ kind: "close", parent: first, order: order({ ...sell, size: "2" }) });
    w.approve(lost);
    await again.tick();
    expect(w.statuses(lost)).toEqual(["rejected"]);
    expect(detail(lost)).toBe("a close must name an item that opens");
    expect(w.venue.placed()).toHaveLength(3);
  });

  it("naming a reprice of an open is accepted", async () => {
    const working = w.open({ price: "0.0156" });
    w.approve(working);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: working, price: "0.0157" });
    w.approve(reprice);
    await s.tick();
    w.venue.fill(clientOrderId(reprice), "12", true);
    await s.tick();
    const closing = w.submit({
      kind: "close",
      parent: reprice,
      order: order({ side: "buy", price: "0.017" }),
    });
    w.approve(closing);
    await s.tick();
    expect(w.statuses(closing)).toEqual(["accepted", "sent"]);
  });

  it("that together with another close would exceed the parent's fill is refused", async () => {
    const first = close("8");
    const second = close("8");
    await s.tick();
    expect(s.statusOf(first)).toBe("awaitingApproval");
    expect(w.statuses(second)).toEqual(["rejected"]);
    expect(detail(second)).toBe(
      "close size 8 exceeds what is left to close: 4 (filled 12, other closes 8)",
    );
    const rest = close("4");
    await s.tick();
    expect(s.statusOf(rest)).toBe("awaitingApproval");
  });

  it("counts what closes at the venue may still fill and what filled ones filled", async () => {
    const first = close("8");
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "3", false);
    await s.tick();
    const more = close("5");
    await s.tick();
    expect(w.statuses(more)).toEqual(["rejected"]);
    w.venue.fill(clientOrderId(first), "8", true);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent", "working", "filled"]);
    const rest = close("4");
    await s.tick();
    w.approve(rest);
    await s.tick();
    expect(w.statuses(rest)).toEqual(["accepted", "sent"]);
    const past = close("1");
    w.approve(past);
    await s.tick();
    expect(w.statuses(past)).toEqual(["rejected"]);
    expect(w.venue.placed()).toHaveLength(3);
  });

  it("repriced at the venue still counts what the new price may fill", async () => {
    const first = close("12");
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "2", false);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: first, price: "0.0175" });
    w.approve(reprice);
    await s.tick();
    expect(w.statuses(first).at(-1)).toBe("filled");
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    const more = close("1");
    await s.tick();
    expect(w.statuses(more)).toEqual(["rejected"]);
    expect(detail(more)).toMatch(/other closes 12\)/);
  });

  it("canceled unfilled gives its size back, and one canceled part-filled gives the rest", async () => {
    const first = close("12");
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "0", true);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent", "canceled"]);
    const again = close("12");
    w.approve(again);
    await s.tick();
    expect(w.statuses(again)).toEqual(["accepted", "sent"]);
    w.venue.fill(clientOrderId(again), "5", true);
    await s.tick();
    const over = close("8");
    const rest = close("7");
    await s.tick();
    expect(w.statuses(over)).toEqual(["rejected"]);
    expect(s.statusOf(rest)).toBe("awaitingApproval");
  });

  it("is counted the same after a restart", async () => {
    const first = close("8");
    await s.tick();
    const restarted = w.signer();
    await restarted.start();
    const second = close("8");
    await restarted.tick();
    expect(w.statuses(second)).toEqual(["rejected"]);
    const withdraw = w.submit({ kind: "cancel", parent: first });
    await restarted.tick();
    expect(w.statuses(first)).toEqual(["voided"]);
    expect(w.statuses(withdraw)).toEqual(["accepted", "canceled"]);
    const third = w.signer();
    await third.start();
    const full = close("12");
    await third.tick();
    expect(third.statusOf(full)).toBe("awaitingApproval");
  });
});
