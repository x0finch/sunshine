// #72 phase 3, "one signature closes": a human's close request, signed once with the passkey,
// verified and held by the signer itself, lets that strategy's closes that name it through
// without an approval each. Only orders that reduce, per instrument no more than the signer's
// own books hold, and only while the request is in effect: until flat, one hour at most.
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId } from "../src/codec.ts";
import {
  IN_EFFECT_MS,
  SignerCloses,
  type CloseRequestStore,
  type RequestOutcome,
  type StoredCloseRequest,
} from "../src/close-request.ts";
import type { Signer } from "../src/signer.ts";
import type { Order } from "../src/types.ts";
import { DbVault } from "../src/vault.ts";
import { shortCode } from "../src/shortcode.ts";
import { freshStateDb } from "./helpers/state.ts";
import { INSTRUMENT, order, passkey, strategyKey, world, type World } from "./helpers/world.ts";

const HOLD_MS = 10_000;

class Requests implements CloseRequestStore {
  rows: StoredCloseRequest[] = [];
  undos = new Map<string, string>();
  async closeRequestsAfter(pos: number) {
    return structuredClone(this.rows.filter((r) => r.pos > pos));
  }
  async undone(ids: string[]) {
    return new Set(ids.filter((id) => this.undos.has(id)));
  }
  async recordUndo(id: string, by: string) {
    if (!this.undos.has(id)) this.undos.set(id, by);
  }
  outcomes: RequestOutcome[] = [];
  async recordOutcome(o: RequestOutcome) {
    if (!this.outcomes.some((k) => k.request === o.request)) this.outcomes.push(o);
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

/** Whether the venue was asked to place this item's order. */
const placed = (id: string) =>
  w.venue.placed().some((c) => c.startsWith(`place ${clientOrderId(id)} `));

const deps = () => ({
  closeRequests: {
    inEffect: (id: string, strategy: string) => closes.inEffect(id, strategy),
    closing: (strategy: string) => closes.closing(strategy),
  },
});

beforeEach(async () => {
  w = await world();
  store = new Requests();
  s = w.signer(deps());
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
    expect(await s.books("SmaStrike-001")).toEqual([
      { instrument: INSTRUMENT, side: "short", contracts: "12" },
    ]);
    const c = close("5");
    w.approve(c);
    await s.tick();
    w.venue.fill(clientOrderId(c), "5", true);
    await s.tick();
    expect(await s.books("SmaStrike-001")).toEqual([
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
    // Recorded, so that the supervisor's hold of the same request ends too.
    expect(store.undos.get(id)).toBe("telegram");
    // The signer undoes only its own letting through; the human is told the engine's side may
    // have started already on its own clock.
    expect(w.telegram.edits().at(-1)?.text).toMatch(/已撤销（Telegram）：签名机不再放行平仓单。/);
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    closes = make();
    await closes.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
  });

  it("is undone in Telegram even when the undo cannot be recorded", async () => {
    const id = request();
    await closes.tick();
    store.recordUndo = () => Promise.reject(new Error("item store down"));
    await w.tap("undo", id);
    await closes.tick();
    expect(closes.holds(id)).toBe(false);
    expect(w.alerts.some((a) => /undo not recorded: item store down/.test(a))).toBe(true);
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
  });

  it("can be undone from the console in its hold, also after a restart", async () => {
    const id = request();
    await closes.tick();
    store.undos.set(id, "console:alice");
    await closes.tick();
    expect(closes.holds(id)).toBe(false);
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);

    const again = request();
    store.undos.set(again, "console:alice");
    closes = make();
    await closes.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(again, "SmaStrike-001")).toBe(false);
  });

  it("records what became of each request for the console: applied, refused, undone, expired", async () => {
    const applied = await inEffect();
    const refused = request({
      positions: [{ instrument: INSTRUMENT, side: "short", contracts: "11" }],
    });
    await closes.tick();
    closes = make();
    const undone = request();
    await closes.tick();
    store.undos.set(undone, "console:alice");
    await closes.tick();
    const expired = request({ expires_at: inMinutes(0.1) });
    await closes.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(store.outcomes).toEqual([
      { request: applied, strategy: "SmaStrike-001", outcome: "applied", reason: null },
      {
        request: refused,
        strategy: "SmaStrike-001",
        outcome: "refused",
        reason: "a close request is already in effect for SmaStrike-001",
      },
      { request: undone, strategy: "SmaStrike-001", outcome: "undone", reason: null },
      { request: expired, strategy: "SmaStrike-001", outcome: "expired", reason: null },
    ]);
  });

  it("acts the same when its outcome cannot be recorded, and says so", async () => {
    store.recordOutcome = () => Promise.reject(new Error("item store down"));
    const id = await inEffect();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
    expect(w.alerts.some((a) => /outcome not recorded: item store down/.test(a))).toBe(true);
  });

  it("an undo recorded after the hold ended changes nothing", async () => {
    const id = await inEffect();
    store.undos.set(id, "console:alice");
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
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
    expect(await s.books("SmaStrike-001")).toEqual([]);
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

  it("lets through a reprice of a close that names it, but refuses one of an open", async () => {
    // An open working at the venue from before the request.
    const open = w.open({ size: "1" });
    w.approve(open);
    await s.tick();
    expect(placed(open)).toBe(true);
    const id = await inEffect();
    const c = close("6", id);
    await s.tick();
    const reprice = w.submit({ kind: "reprice", parent: c, price: "0.018", close_request: id });
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    const ofOpen = w.submit({ kind: "reprice", parent: open, price: "0.016", close_request: id });
    await s.tick();
    expect(w.statuses(ofOpen)).toEqual(["rejected"]);
    expect(placed(ofOpen)).toBe(false);
  });

  it("lets through a reprice naming it of a close placed before it, within the books", async () => {
    const before = close("6");
    w.approve(before);
    await s.tick();
    expect(placed(before)).toBe(true);
    const id = await inEffect();
    const reprice = w.submit({
      kind: "reprice",
      parent: before,
      price: "0.018",
      close_request: id,
    });
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    // Without the request's name it still waits for an approval.
    const unnamed = w.submit({ kind: "reprice", parent: reprice, price: "0.0185" });
    await s.tick();
    expect(await w.waiting(unnamed)).toBe(true);
  });

  it("refuses a reprice of a working open while it is in effect, with or without its name", async () => {
    const open = w.open({ size: "1" });
    w.approve(open);
    await s.tick();
    expect(placed(open)).toBe(true);
    await inEffect();
    const reprice = w.submit({ kind: "reprice", parent: open, price: "0.016" });
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["rejected"]);
    const rejected = w.store.receiptRows.find((r) => r.body.item === reprice);
    expect(rejected?.body.detail).toMatch(/a close request is in effect/);
    expect(placed(reprice)).toBe(false);
  });

  it("refuses the strategy's opens while it is in effect", async () => {
    await inEffect();
    const open = w.open({ size: "1" });
    await s.tick();
    expect(w.statuses(open)).toEqual(["rejected"]);
    expect(placed(open)).toBe(false);
  });

  it("is refused for a halted signer, and a halted signer lets nothing through", async () => {
    s.halted = "receipt 0: bad signature or id";
    request();
    await closes.tick();
    expect(w.alerts.at(-1)).toMatch(/halted/);
  });
});

describe("a close under a close request", () => {
  it("is bounded by the books when an opposite open nets the position", async () => {
    const bought = w.open({ side: "buy", size: "5", price: "0.016" });
    w.approve(bought);
    await s.tick();
    w.venue.fill(clientOrderId(bought), "5", true);
    await s.tick();
    expect(await s.books("SmaStrike-001")).toEqual([
      { instrument: INSTRUMENT, side: "short", contracts: "7" },
    ]);
    // The venue says more: only the signer's books stop a close of 12.
    w.venue.positions.set(INSTRUMENT, "-12");
    const id = await inEffect({
      positions: [{ instrument: INSTRUMENT, side: "short", contracts: "7" }],
    });
    const c = close("12", id);
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
    expect(placed(c)).toBe(false);
  });

  it("must trade against the side the books hold", async () => {
    const bought = w.open({ side: "buy", size: "20", price: "0.016" });
    w.approve(bought);
    await s.tick();
    w.venue.fill(clientOrderId(bought), "20", true);
    await s.tick();
    const id = await inEffect({
      positions: [{ instrument: INSTRUMENT, side: "long", contracts: "8" }],
    });
    // A buy closes the sold open, but the strategy is long: it would add to the position.
    const c = close("5", id);
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
    expect(placed(c)).toBe(false);
  });

  it("still meets every other rule: outside the price band it is rejected", async () => {
    const id = await inEffect();
    const c = close("5", id, { price: "0.02" });
    await s.tick();
    expect(w.statuses(c)).toEqual(["rejected"]);
    expect(placed(c)).toBe(false);
  });

  it("is not let through once it has expired", async () => {
    const id = request();
    await closes.tick();
    const c = w.submit(
      {
        kind: "close",
        parent,
        order: order({ side: "buy", price: "0.017", size: "5" }),
        close_request: id,
      },
      { expires_at: new Date(w.clock.now.getTime() + 5_000).toISOString().replace(/\.\d+Z$/, "Z") },
    );
    await s.tick();
    later(HOLD_MS);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
    await s.tick();
    expect(placed(c)).toBe(false);
    expect(w.statuses(c)).toEqual(["expired"]);
  });

  it("waits when the venue no longer holds the position, and the human is told", async () => {
    const id = await inEffect();
    // Closed by hand at the venue: the books still say short 12.
    w.venue.positions.set(INSTRUMENT, "0");
    const c = close("12", id);
    await s.tick();
    expect(placed(c)).toBe(false);
    expect(await w.waiting(c)).toBe(true);
    expect(w.alerts.at(-1)).toMatch(/waits for an approval: the venue holds 0/);
  });

  it("waits when the venue holds less than the closes would buy back", async () => {
    const id = await inEffect();
    w.venue.positions.set(INSTRUMENT, "-4");
    const c = close("5", id);
    await s.tick();
    expect(placed(c)).toBe(false);
    expect(w.alerts.at(-1)).toMatch(/would pass the 4 the venue holds/);
  });

  it("waits when the venue does not answer", async () => {
    const id = await inEffect();
    w.venue.positions.set(INSTRUMENT, null);
    const c = close("5", id);
    await s.tick();
    expect(placed(c)).toBe(false);
    w.venue.positions.delete(INSTRUMENT);
    await s.tick();
    expect(w.statuses(c)).toEqual(["accepted", "sent"]);
  });

  it("is told in Telegram as let through, not as waiting for an approval", async () => {
    const id = await inEffect();
    const c = close("5", id);
    await s.tick();
    await w.bot.idle();
    const sent = w.telegram.sent().filter((t) => t.includes(shortCode(c)));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/已按平仓请求 .* 下单，无需逐笔批准/);
  });

  it("goes nowhere while the signer is tighten-only", async () => {
    const id = await inEffect();
    w.db = await freshStateDb();
    s = w.signer(deps());
    await s.start();
    expect(s.tightenOnly).toMatch(/lost/);
    const c = close("5", id);
    await s.tick();
    expect(placed(c)).toBe(false);
  });

  it("does not name a request of another strategy", async () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    s = w.signer({
      ...deps(),
      strategies: new Map([
        [
          "SmaStrike-001",
          {
            publicKey: createPublicKey(strategyKey),
            subaccount: "sma",
            slots: ["main-trade"],
            env: "demo",
          },
        ],
        [
          "Other-001",
          {
            publicKey: createPublicKey(other),
            subaccount: "oth",
            slots: ["main-trade"],
            env: "demo",
          },
        ],
      ]),
    });
    await s.start();
    const id = await inEffect();
    const theirs = { strategy: "Other-001", subaccount: "oth" };
    const opened = w.submit({ kind: "open", order: order() }, { ...theirs, nonce: 0 }, other);
    w.approve(opened);
    await s.tick();
    w.venue.fill(clientOrderId(opened), "12", true);
    await s.tick();
    const c = w.submit(
      {
        kind: "close",
        parent: opened,
        order: order({ side: "buy", price: "0.017", size: "5" }),
        close_request: id,
      },
      { ...theirs, nonce: 1 },
      other,
    );
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
    expect(placed(c)).toBe(false);
  });
});

describe("a close request's effect", () => {
  it("ends with a restart: closes wait for an approval again", async () => {
    const id = await inEffect();
    closes = make();
    s = w.signer(deps());
    await s.start();
    const c = close("5", id);
    await s.tick();
    expect(await w.waiting(c)).toBe(true);
  });

  it("is held again in full after a restart in its hold", async () => {
    const id = request();
    await closes.tick();
    later(HOLD_MS - 1_000);
    closes = make();
    await closes.tick();
    expect(closes.holds(id)).toBe(true);
    later(HOLD_MS - 1_000);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    later(1_000);
    await closes.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(true);
  });

  it("refuses a second request while one is in effect", async () => {
    await inEffect();
    const second = request({
      positions: [{ instrument: INSTRUMENT, side: "short", contracts: "12" }],
    });
    await closes.tick();
    expect(closes.holds(second)).toBe(false);
    expect(w.alerts.at(-1)).toMatch(/already in effect/);
  });

  it("is refused while the signer is tighten-only", async () => {
    w.db = await freshStateDb();
    s = w.signer(deps());
    await s.start();
    request();
    await closes.tick();
    expect(w.alerts.at(-1)).toMatch(/tighten-only/);
  });

  it("ends when the strategy stops being live", async () => {
    const id = await inEffect();
    w.register("enable");
    await s.tick();
    expect(closes.inEffect(id, "SmaStrike-001")).toBe(false);
    await closes.tick();
    await w.bot.idle();
    expect(w.telegram.sent().at(-1)).toMatch(/平仓请求已结束：策略已停用或版本已变/);
  });
});
