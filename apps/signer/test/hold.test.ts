// B7: every approved item is held before it reaches the venue, and two buttons in the signer's
// own Telegram chat act on it: undo the approval, or place now. A fake clock and a fake Bot API.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { clientOrderId } from "../src/codec.ts";
import type { Signer } from "../src/signer.ts";
import { freshStateDb } from "./helpers/state.ts";
import { HUMAN, INSTRUMENT, order, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;

let w: World;
let s: Signer;
beforeEach(async () => {
  w = await world();
  s = w.signer({ holdMs: HOLD });
  await s.start();
});

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

/** An item approved by the passkey and now in its hold. */
async function held(make = () => w.open()): Promise<string> {
  const id = make();
  w.approve(id);
  await s.tick();
  expect(await w.held(id)).toBe(true);
  return id;
}

/** A close of a short of 12 the venue holds, approved and in its hold. */
const heldClose = () => {
  w.venue.positions.set(INSTRUMENT, "-12");
  return held(() => w.submit({ kind: "close", order: order({ side: "buy", price: "0.017" }) }));
};

describe("the hold", () => {
  it("sends nothing to the venue before it ends: open, reprice and close alike", async () => {
    const open = await held();
    expect(w.statuses(open)).toEqual(["accepted"]);
    later(HOLD - 1000);
    await s.tick();
    expect(w.venue.calls).toEqual([]);
    later(1000);
    await s.tick();
    expect(w.statuses(open)).toEqual(["accepted", "sent"]);

    const reprice = await held(() => w.submit({ kind: "reprice", parent: open, price: "0.0156" }));
    later(HOLD - 1000);
    await s.tick();
    // The parent is not canceled during the hold either.
    expect(w.venue.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
    later(1000);
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    expect(w.statuses(open).at(-1)).toBe("canceled");

    w.venue.fill(clientOrderId(reprice), "12", true);
    await s.tick();
    const close = await held(() =>
      w.submit({ kind: "close", order: order({ side: "buy", price: "0.017" }) }),
    );
    const placed = w.venue.placed().length;
    later(HOLD - 1000);
    await s.tick();
    expect(w.venue.placed()).toHaveLength(placed);
    later(1000);
    await s.tick();
    expect(w.statuses(close)).toEqual(["accepted", "sent"]);
  });

  it("undo inside it voids the item, nothing reaches the venue, and a later approval does nothing", async () => {
    const id = await held();
    await w.tap("undo", id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    w.approve(id);
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    expect(w.venue.calls).toEqual([]);
    await w.bot.idle();
    expect(w.telegram.answers()).toEqual(["已撤销批准"]);
    expect(w.telegram.edits().at(-1)?.text).toMatch(/已撤销批准，未下单$/);
  });

  it("an undo from the console inside it voids the item like the button, and nothing reaches the venue", async () => {
    const id = await held();
    w.store.addUndo(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    expect(w.venue.calls).toEqual([]);
    await w.bot.idle();
    expect(w.telegram.edits().at(-1)?.text).toMatch(/已撤销批准，未下单$/);
  });

  it("an undo from the console after the hold ended changes nothing", async () => {
    const id = await held();
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    w.store.addUndo(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("an undo from the console of an item still waiting leaves it waiting, and voids it once approved", async () => {
    // The console offers undo only in the hold; a row recorded earlier is still the human's word.
    const id = w.open();
    await s.tick();
    w.store.addUndo(id);
    await s.tick();
    expect(w.statuses(id)).toEqual([]);
    w.approve(id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    expect(w.venue.calls).toEqual([]);
  });

  it("ignores a tap from another chat or user, a text message and a tap for an unknown item", async () => {
    const id = await held();
    await w.tap("undo", id, { chat: HUMAN.chat, user: 999 });
    await w.tap("undo", id, { chat: -1, user: HUMAN.user });
    await w.tap("now", id, { chat: HUMAN.chat, user: 999 });
    w.telegram.type("/undo", HUMAN);
    await w.bot.poll();
    await w.tap("undo", "ab".repeat(32));
    await s.tick();
    expect(await w.held(id)).toBe(true);
    expect(w.venue.calls).toEqual([]);
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("place now inside it places at once, after the rules are checked again", async () => {
    const id = await held();
    await w.tap("now", id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    await w.bot.idle();
    expect(w.telegram.answers()).toEqual(["正在下单"]);
  });

  it("place now gives rejected and calls no venue when the venue's position no longer covers it", async () => {
    const id = await heldClose();
    w.venue.positions.set(INSTRUMENT, "0");
    await w.tap("now", id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "rejected"]);
    expect(w.venue.placed()).toEqual([]);
  });

  it("place now does nothing to an item still waiting for approval", async () => {
    const id = w.open();
    await s.tick();
    await w.tap("now", id);
    await s.tick();
    expect(await w.waiting(id)).toBe(true);
    expect(w.statuses(id)).toEqual([]);
    expect(w.venue.calls).toEqual([]);
    await w.bot.idle();
    expect(w.telegram.answers()).toEqual(["无效：该单不在等待期内"]);
  });

  it("undo after place now, and place now after undo, change nothing", async () => {
    const placed = await held();
    await w.tap("now", placed);
    await w.tap("undo", placed);
    await s.tick();
    expect(w.statuses(placed)).toEqual(["accepted", "sent"]);
    const undone = await held();
    await w.tap("undo", undone);
    await w.tap("now", undone);
    await s.tick();
    expect(w.statuses(undone)).toEqual(["accepted", "voided"]);
    expect(w.venue.placed()).toHaveLength(1);
  });

  it("a tap after it ended does nothing and never cancels the resting order", async () => {
    const id = await held();
    later(HOLD);
    await s.tick();
    await w.tap("undo", id);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
    expect(w.venue.calls.filter((c) => c.startsWith("cancel"))).toEqual([]);
  });

  it("a close the venue's position no longer covers when it ends gives rejected", async () => {
    const id = await heldClose();
    w.venue.positions.set(INSTRUMENT, "0");
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "rejected"]);
    expect(w.venue.placed()).toEqual([]);
  });

  it("starts again in full after a restart inside it", async () => {
    const id = await held();
    later(HOLD - 1000);
    const again = w.signer({ holdMs: HOLD });
    await again.start();
    later(1000);
    await again.tick();
    expect(w.statuses(id)).toEqual(["accepted"]);
    // One second short of a full hold since the restart.
    later(HOLD - 2000);
    await again.tick();
    expect(w.venue.calls).toEqual([]);
    later(1000);
    await again.tick();
    expect(w.statuses(id)).toEqual(["accepted", "sent"]);
  });

  it("an item that expires inside it is not placed", async () => {
    const id = await held(() =>
      w.submit({ kind: "open", order: order() }, { expires_at: "2026-12-08T09:00:05Z" }),
    );
    later(HOLD);
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "expired"]);
    expect(w.venue.calls).toEqual([]);
  });

  it("a strategy's cancel of an item inside it voids the item like one still waiting", async () => {
    const id = await held();
    const cancel = w.submit({ kind: "cancel", parent: id });
    await s.tick();
    expect(w.statuses(id)).toEqual(["accepted", "voided"]);
    expect(w.statuses(cancel)).toEqual(["accepted", "canceled"]);
    later(HOLD);
    await s.tick();
    expect(w.venue.calls).toEqual([]);
  });

  it("a signer that halts during it places nothing, says so, and answers taps", async () => {
    const id = await held();
    const last = w.store.receiptRows.at(-1);
    if (last === undefined) throw new Error("no receipt");
    (last.body as { detail?: string }).detail = "changed";
    const again = w.signer({ holdMs: HOLD });
    await again.start();
    expect(again.halted).not.toBeNull();
    await w.tap("undo", id);
    later(HOLD);
    await again.tick();
    expect(w.venue.calls).toEqual([]);
    expect(w.statuses(id)).toEqual(["accepted"]);
    await w.bot.idle();
    expect(w.telegram.sent().at(-1)).toMatch(/未下单：signer halted$/);
    // The tap is answered, so the button does not spin, and changes nothing.
    expect(w.telegram.answers()).toEqual(["签名机已停止（收据链不符），不做任何改动"]);
  });

  it("an open approved before the signer turned tighten-only is not placed when it ends", async () => {
    const id = await held();
    w.db = await freshStateDb();
    const again = w.signer({ holdMs: HOLD });
    await again.start();
    expect(again.tightenOnly).toMatch(/lost/);
    later(HOLD);
    await again.tick();
    expect(w.venue.placed()).toEqual([]);
    expect(w.statuses(id).at(-1)).not.toBe("sent");
  });
});
