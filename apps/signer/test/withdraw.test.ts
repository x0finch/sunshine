// B2: a cancel withdraws an item that still waits for approval, without anyone's approval.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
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

describe("an order whose send outcome is unknown (#48 B6)", () => {
  it("is asked about, never sent blind a third time, and followed once the venue has it", async () => {
    const s = w.signer();
    await s.start();
    const id = w.open();
    w.approve(id);
    // Each send times out before the venue created anything, and the venue says so.
    const realPlace = w.venue.place.bind(w.venue);
    let lost = true;
    w.venue.place = async (o) => {
      if (!lost) return realPlace(o);
      w.venue.calls.push(`place ${o.clOrdId} ${o.side} ${o.size}@${o.price}`);
      return { kind: "unknown" };
    };
    await s.tick();
    const ref = clientOrderId(id);
    expect(w.venue.placed()).toHaveLength(2);
    expect(w.venue.calls.filter((c) => c === `query ${ref}`)).toHaveLength(2);
    expect(w.statuses(id)).toEqual(["accepted"]);
    expect(w.alerts.at(-1)).toMatch(/order not placed after retries/);

    // Stuck: asked about on every tick, never placed again.
    lost = false;
    await s.tick();
    await s.tick();
    expect(w.venue.placed()).toHaveLength(2);
    expect(w.statuses(id)).toEqual(["accepted"]);

    // The venue turns out to have it (a create that landed late): it is followed as placed.
    w.venue.orders.set(ref, {
      clOrdId: ref,
      instrument: "BTC-USD-261225-90000-P",
      side: "sell",
      size: "1",
      price: "0.0155",
      venueOrderId: "late-1",
      live: true,
      filled: "0",
    } as never);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    w.venue.fill(ref, "1", true);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent", "filled"]);
    expect(w.venue.placed()).toHaveLength(2);
  });
});
