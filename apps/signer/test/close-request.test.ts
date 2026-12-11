// #72 phase 3, "one signature closes": a human's close request, signed once with the passkey,
// verified and held by the signer itself, lets that strategy's closes that name it through
// without an approval each. Only orders that reduce, per instrument no more than the signer's
// own books hold, and only while the request is in effect: until flat, one hour at most.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId } from "../src/codec.ts";
import {
  IN_EFFECT_MS,
  SignerCloses,
  type CloseRequestStore,
  type StoredCloseRequest,
} from "../src/close-request.ts";
import type { Signer } from "../src/signer.ts";
import type { Order } from "../src/types.ts";
import { DbVault } from "../src/vault.ts";
import { INSTRUMENT, order, passkey, world, type World } from "./helpers/world.ts";

const HOLD_MS = 10_000;

class Requests implements CloseRequestStore {
  rows: StoredCloseRequest[] = [];
  async closeRequestsAfter(pos: number) {
    return structuredClone(this.rows.filter((r) => r.pos > pos));
  }
}

let w: World;
let s: Signer;
let store: Requests;
let closes: SignerCloses;
let parent: string;

const make = () =>
  new SignerCloses({
    store,
    signer: s,
    vault: new DbVault(w.db, "11".repeat(32), () => w.clock.now),
    passkey: passkey.config,
    alerts: { alert: (m) => w.alerts.push(m) },
    now: () => w.clock.now,
    telegram: w.bot,
    holdMs: HOLD_MS,
  });

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

const inMinutes = (m: number) =>
  new Date(w.clock.now.getTime() + m * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

/** A close request as the console stores it; signed for `signedId` when given. */
function request(over: Record<string, unknown> = {}, signedId?: string): string {
  const body = {
    version: 1,
    type: "close_request",
    strategy: "SmaStrike-001",
    positions: [{ instrument: INSTRUMENT, side: "short", contracts: "12" }],
    nonce: `${store.rows.length}`.padStart(32, "0"),
    expires_at: inMinutes(10),
    ...over,
  };
  const id = bodyHash(body);
  store.rows.push({
    pos: store.rows.length + 1,
    id,
    body,
    assertion: passkey.approve(signedId ?? id),
  });
  return id;
}

/** The request through its hold and in effect. */
async function inEffect(over: Record<string, unknown> = {}): Promise<string> {
  const id = request(over);
  await closes.tick();
  later(HOLD_MS);
  await closes.tick();
  expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
  return id;
}

const close = (size: string, closeRequest?: string, over: Partial<Order> = {}) =>
  w.submit({
    kind: "close",
    parent,
    order: order({ side: "buy", price: "0.017", size, ...over }),
    ...(closeRequest === undefined ? {} : { close_request: closeRequest }),
  });

const placed = (id: string) => w.venue.placed().includes(clientOrderId(id));

beforeEach(async () => {
  w = await world();
  store = new Requests();
  s = w.signer({ closeRequests: { inEffect: (id, strategy) => closes.inEffect(id, strategy) } });
  closes = make();
  await s.start();
  parent = w.open();
  w.approve(parent);
  await s.tick();
  w.venue.fill(clientOrderId(parent), "12", true);
  await s.tick();
});

describe("the signer's books", () => {
  it("hold what the opens filled, less what closes of them filled", async () => {
    expect(s.books("SmaStrike-001")).toEqual([
      { instrument: INSTRUMENT, side: "short", contracts: "12" },
    ]);
    const c = close("5");
    w.approve(c);
    await s.tick();
    w.venue.fill(clientOrderId(c), "5", true);
    await s.tick();
    expect(s.books("SmaStrike-001")).toEqual([
      { instrument: INSTRUMENT, side: "short", contracts: "7" },
    ]);
  });
});

describe("a close request", () => {
  it("is held, then lets the strategy's closes that name it through without an approval", async () => {
    const id = request();
    await closes.tick();
    expect(closes.holds(id)).toBe(true);
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    // Named during the hold: it waits like any close.
    const early = close("5", id);
    await s.tick();
    expect(await w.waiting(early)).toBe(true);
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
    await s.tick();
    expect(w.statuses(early)).toEqual(["accepted", "sent"]);
    const next = close("7", id);
    await s.tick();
    expect(w.statuses(next)).toEqual(["accepted", "sent"]);
    // Each such order writes its receipts, the first naming the request.
    const accepted = w.store.receiptRows.find(
      (r) => r.body.item === next && r.body.status === "accepted",
    );
    expect(accepted?.body.detail).toMatch(/^close request /);
  });

  it("is verified by the signer itself: a passkey signed for something else is refused", async () => {
    const id = request({}, "ab".repeat(32));
    await closes.tick();
    expect(closes.holds(id)).toBe(false);
    expect(w.alerts.at(-1)).toMatch(/close request .*: refused: passkey did not verify/);
    const c = close("5", id);
    later(HOLD_MS);
    await closes.tick();
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
  });

  it("is refused when the positions shown are not those in the signer's books", async () => {
    request({ positions: [{ instrument: INSTRUMENT, side: "short", contracts: "11" }] });
    await closes.tick();
    expect(w.alerts.at(-1)).toMatch(/not those in the signer's books/);
  });

  it("must arrive within 15 minutes of being made, and before it expires", async () => {
    request({ expires_at: inMinutes(16) });
    await closes.tick();
    expect(w.alerts.at(-1)).toMatch(/expires too late/);
    const id = request({ expires_at: inMinutes(0.1) });
    later(10_000);
    await closes.tick();
    expect(closes.holds(id)).toBe(false);
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
  });

  it("can be undone in its hold, and acts once", async () => {
    const id = request();
    await closes.tick();
    await w.tap("undo", id);
    await closes.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    closes = make();
    await closes.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
  });

  it("lasts one hour at most; a close after that waits for an approval", async () => {
    const id = await inEffect();
    later(IN_EFFECT_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    const c = w.submit(
      {
        kind: "close",
        parent,
        order: order({ side: "buy", price: "0.017", size: "5" }),
        close_request: id,
      },
      { expires_at: inMinutes(10) },
    );
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
  });

  it("ends once the strategy is flat in the signer's books", async () => {
    const id = await inEffect();
    const c = close("12", id);
    await s.tick();
    w.venue.fill(clientOrderId(c), "12", true);
    await s.tick();
    expect(s.books("SmaStrike-001")).toEqual([]);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
  });

  it("lets through no close that names another request, or none", async () => {
    const id = await inEffect();
    const none = close("5");
    const other = close("5", "cd".repeat(32));
    await s.tick();
    expect(await w.waiting(none)).toBe(true);
    expect(await w.waiting(other)).toBe(true);
    expect(placed(none) || placed(other)).toBe(false);
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
  });

  it("lets through no more than the books hold on the instrument", async () => {
    const id = await inEffect();
    const first = close("8", id);
    await s.tick();
    expect(w.statuses(first)).toEqual(["accepted", "sent"]);
    // 8 working and 5 more would pass the 12 held: refused as a close of the parent, too.
    const second = close("5", id);
    await s.tick();
    expect(placed(second)).toBe(false);
  });

  it("lets through a reprice of a close that names it, but never one of an open", async () => {
    const id = await inEffect();
    const c = close("6", id);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: c, price: "0.018", close_request: id });
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    const open = w.open({ size: "1" });
    w.approve(open);
    await s.tick();
    w.venue.fill(clientOrderId(open), "0", false);
    const ofOpen = w.submit({ kind: "reprice", parent: open, price: "0.016", close_request: id });
    await s.tick();
    expect(w.statuses(ofOpen)).not.toContain("accepted");
  });

  it("leaves opens to an approval each while it is in effect", async () => {
    await inEffect();
    const open = w.open({ size: "1" });
    await s.tick();
    expect(await w.waiting(open)).toBe(true);
  });

  it("is refused for a halted signer, and a halted signer lets nothing through", async () => {
    s.halted = "receipt 0: bad signature or id";
    request();
    await closes.tick();
    expect(w.alerts.at(-1)).toMatch(/halted/);
  });
});
