// The one floor the signer keeps on a close: it may not trade more than the position the venue
// actually holds. A close names no open of its own, so a strategy closes what it took over too.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import type { Signer } from "../src/signer.ts";
import { freshStateDb } from "./helpers/state.ts";
import { INSTRUMENT, order, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  s = w.signer();
  await s.start();
});

const close = (size: string, side: "buy" | "sell" = "buy") =>
  w.submit({ kind: "close", order: order({ side, price: "0.017", size }) });

const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

/** The strategy's own sell of 12, filled. */
async function sold(): Promise<string> {
  const open = w.open();
  w.approve(open);
  await s.tick();
  w.venue.fill(clientOrderId(open), "12", true);
  await s.tick();
  return open;
}

describe("a close", () => {
  it("of a position the strategy did not open here goes out once the human approves it", async () => {
    w.venue.positions.set(INSTRUMENT, "-3");
    const taken = close("3");
    await s.tick();
    expect(await w.waiting(taken)).toBe(true);
    w.approve(taken);
    await s.tick();
    expect(w.statuses(taken)).toEqual(["accepted", "sent"]);
  });

  it("larger than the position the venue holds is refused", async () => {
    w.venue.positions.set(INSTRUMENT, "-3");
    const over = close("4");
    await s.tick();
    expect(w.statuses(over)).toEqual(["rejected"]);
    expect(detail(over)).toBe(`closes of 4 would pass the 3 the venue holds in ${INSTRUMENT}`);
  });

  it("that would add to the position, or trade where there is none, is refused", async () => {
    w.venue.positions.set(INSTRUMENT, "-3");
    const adds = close("1", "sell");
    await s.tick();
    expect(detail(adds)).toBe(
      `a close must reduce a position: the venue holds -3 in ${INSTRUMENT}`,
    );
    w.venue.positions.set(INSTRUMENT, "0");
    const none = close("1");
    await s.tick();
    expect(detail(none)).toBe(`a close must reduce a position: the venue holds 0 in ${INSTRUMENT}`);
    expect(w.venue.placed()).toEqual([]);
  });

  it("is refused when the venue does not say its position", async () => {
    w.venue.positions.set(INSTRUMENT, null);
    const unknown = close("1");
    await s.tick();
    expect(detail(unknown)).toBe(`the venue did not say its position in ${INSTRUMENT}`);
  });

  it("counts what the strategy's approved closes may still fill", async () => {
    await sold();
    const first = close("8");
    w.approve(first);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);
    const second = close("8");
    await s.tick();
    expect(detail(second)).toBe(`closes of 16 would pass the 12 the venue holds in ${INSTRUMENT}`);
    const rest = close("4");
    await s.tick();
    expect(await w.waiting(rest)).toBe(true);
  });

  it("is checked against the venue again when it is about to be placed", async () => {
    await sold();
    const waiting = close("12");
    await s.tick();
    expect(await w.waiting(waiting)).toBe(true);
    // Part of the position was closed at the venue by hand meanwhile.
    w.venue.positions.set(INSTRUMENT, "-2");
    w.approve(waiting);
    await s.tick();
    expect(w.statuses(waiting)).toEqual(["rejected"]);
    expect(w.venue.placed()).toHaveLength(1);
  });

  it("repriced counts only what its parent left unfilled", async () => {
    await sold();
    const first = close("12");
    w.approve(first);
    await s.tick();
    w.venue.fill(clientOrderId(first), "2", false);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: first, price: "0.0175" });
    w.approve(reprice);
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    const more = close("1");
    await s.tick();
    expect(detail(more)).toBe(`closes of 11 would pass the 10 the venue holds in ${INSTRUMENT}`);
  });

  it("goes out while the signer is tighten-only, when an open does not", async () => {
    await sold();
    // Its own database lost: the human enables the strategy again.
    w.db = await freshStateDb();
    w.register("enable");
    const again = w.signer();
    await again.start();
    expect(again.tightenOnly).toMatch(/lost/);
    const reduce = close("12");
    const add = w.open();
    w.approve(reduce);
    w.approve(add);
    await again.tick();
    expect(w.statuses(reduce)).toEqual(["accepted", "sent"]);
    expect(w.statuses(add)).toEqual(["rejected"]);
  });

  it("is counted the same after a restart", async () => {
    await sold();
    const first = close("8");
    w.approve(first);
    await s.tick();
    const restarted = w.signer();
    await restarted.start();
    const second = close("8");
    await restarted.tick();
    expect(w.statuses(second)).toEqual(["rejected"]);
  });
});
