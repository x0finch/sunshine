// B2: a cancel withdraws an item that still waits for approval, without anyone's approval.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

let w: World;
beforeEach(async () => {
  w = await world();
});

describe("a cancel of an item waiting for approval", () => {
  it("voids the waiting item and ends canceled itself, without approval or a venue call", async () => {
    const s = w.signer();
    await s.start();
    const waiting = w.open();
    await s.tick();
    const cancel = w.submit({ kind: "cancel", parent: waiting });
    await s.tick();
    expect(w.statuses(waiting)).toEqual(["voided"]);
    expect(w.store.receiptRows.find((r) => r.body.item === waiting)?.body.detail).toMatch(
      /withdrawn by cancel/,
    );
    expect(w.statuses(cancel)).toEqual(["accepted", "canceled"]);
    expect(w.venue.calls).toEqual([]);
  });

  it("places nothing when the voided item is approved later, after a restart too", async () => {
    const s = w.signer();
    await s.start();
    const waiting = w.open();
    await s.tick();
    w.submit({ kind: "cancel", parent: waiting });
    await s.tick();
    w.approve(waiting);
    await s.tick();
    const again = w.signer();
    await again.start();
    await again.tick();
    expect(w.statuses(waiting)).toEqual(["voided"]);
    expect(w.venue.calls).toEqual([]);
  });

  it("refuses a cancel of an approved item not yet working, and the next item still goes through", async () => {
    const s = w.signer();
    await s.start();
    const parent = w.open();
    w.approve(parent);
    // The venue cannot say whether the order exists: approved, but not working.
    w.venue.nextPlace = "lost-before-create";
    w.venue.query = async () => ({ kind: "failed" });
    await s.tick();
    expect(w.statuses(parent)).toEqual(["accepted"]);
    expect(w.alerts.at(-1)).toMatch(/cannot tell whether the order exists/);
    const cancel = w.submit({ kind: "cancel", parent });
    const next = w.open({ price: "0.0156" });
    await s.tick();
    expect(w.statuses(cancel)).toEqual(["rejected"]);
    expect(w.store.receiptRows.find((r) => r.body.item === cancel)?.body.detail).toMatch(
      /no live order/,
    );
    expect(w.venue.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
    expect(await w.waiting(next)).toBe(true);
  });
});
