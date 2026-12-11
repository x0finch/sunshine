// Tunables (#72): a human sets a live strategy's numeric limits below its approved manifest's
// values, or back up to them. A lowering needs no signature and applies at once; anything that
// would leave a limit higher than the value in force is a raise, which only a passkey-signed
// change makes, held with undo, never above the manifest. Lowered limits bind new positions
// only. Every change is bound to the live version it names.
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { bodyHash, clientOrderId } from "../src/codec.ts";
import type { RequestOutcome } from "../src/close-request.ts";
import {
  SignerLimits,
  type InForce,
  type LimitChangeStore,
  type StoredLimitChange,
} from "../src/limits.ts";
import type { Signer } from "../src/signer.ts";
import { DbVault } from "../src/vault.ts";
import { freshStateDb } from "./helpers/state.ts";
import { order, passkey, world, type World } from "./helpers/world.ts";

const HOLD_MS = 10_000;
const STRATEGY = "SmaStrike-001";

class Changes implements LimitChangeStore {
  rows: StoredLimitChange[] = [];
  undos = new Map<string, string>();
  outcomes: RequestOutcome[] = [];
  /** The values in force as last reported, by limit. */
  reported = new Map<string, InForce>();
  async limitChangesAfter(pos: number) {
    return structuredClone(this.rows.filter((r) => r.pos > pos));
  }
  async undone(ids: string[]) {
    return new Set(ids.filter((id) => this.undos.has(id)));
  }
  async recordUndo(id: string, by: string) {
    if (!this.undos.has(id)) this.undos.set(id, by);
  }
  async recordOutcome(o: RequestOutcome) {
    if (!this.outcomes.some((k) => k.request === o.request)) this.outcomes.push(o);
  }
  async publishLimits(rows: InForce[]) {
    for (const r of rows) this.reported.set(r.limit, structuredClone(r));
  }
}

let w: World;
let s: Signer;
let store: Changes;
let limits: SignerLimits;

const make = () =>
  new SignerLimits({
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

/**
 * A limit change as the console stores it: unsigned unless `signed`, for the live version
 * unless the body says otherwise.
 */
function change(
  limit: string,
  value: string,
  {
    signed = false,
    signedId,
    ...over
  }: Record<string, unknown> & { signed?: boolean; signedId?: string } = {},
): string {
  const body = {
    version: 1,
    type: "limit_change",
    strategy: STRATEGY,
    manifest: s.version(STRATEGY),
    limit,
    value,
    nonce: `${store.rows.length}`.padStart(32, "0"),
    expires_at: inMinutes(10),
    ...over,
  };
  const id = bodyHash(body);
  store.rows.push({
    pos: store.rows.length + 1,
    id,
    body,
    assertion: signed ? passkey.approve(signedId ?? id) : null,
  });
  return id;
}

const inForce = (limit: string) => limits.inForce(STRATEGY)?.find((r) => r.limit === limit);
const outcome = (id: string) => store.outcomes.find((o) => o.request === id);
const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

/** A signed raise through its hold. */
async function raised(limit: string, value: string): Promise<string> {
  const id = change(limit, value, { signed: true });
  await limits.tick();
  expect(limits.holds(id)).toBe(true);
  later(HOLD_MS);
  await limits.tick();
  expect(outcome(id)?.outcome).toBe("applied");
  return id;
}

/** An open of `size` approved, placed and filled. */
async function filled(size: string): Promise<string> {
  const id = w.open({ size });
  w.approve(id);
  await s.tick();
  w.venue.fill(clientOrderId(id), size, true);
  await s.tick();
  expect(w.statuses(id)).toEqual(["accepted", "sent", "filled"]);
  return id;
}

beforeEach(async () => {
  w = await world();
  store = new Changes();
  s = w.signer();
  await s.start();
  w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
  await s.tick();
  if (s.caps(STRATEGY)?.max_size !== "10")
    throw new Error("SmaStrike-001 is not live by version 2");
  limits = make();
});

describe("a lowering", () => {
  it("applies at once with no signature, and binds new positions", async () => {
    const id = change("max_size", "5");
    await limits.tick();
    expect(outcome(id)).toMatchObject({ outcome: "applied", reason: null });
    expect(inForce("max_size")).toMatchObject({ value: "5", setBy: "console", request: id });
    const big = w.open({ size: "6" });
    const ok = w.open({ size: "5" });
    await s.tick();
    expect(detail(big)).toBe("size 6 exceeds 5");
    expect(await w.waiting(ok)).toBe(true);
  });

  it("of the orders a day binds the next open", async () => {
    change("max_orders_per_day", "1");
    await limits.tick();
    await filled("1");
    const second = w.open({ size: "1" });
    await s.tick();
    expect(detail(second)).toBe(`${STRATEGY} has reached 1 orders today (UTC)`);
  });

  it("refuses an open already approved and in its hold when it comes in before the placing", async () => {
    const open = w.open({ size: "6" });
    await s.tick();
    change("max_size", "5");
    await limits.tick();
    w.approve(open);
    await s.tick();
    expect(w.statuses(open)).toEqual(["rejected"]);
    expect(detail(open)).toBe("size 6 exceeds 5");
  });

  it("never stops a close, a reprice of one or a cancel: they are checked against the manifest", async () => {
    const opened = await filled("8");
    const working = w.open({ size: "2", price: "0.0156" });
    w.approve(working);
    await s.tick();
    for (const [limit, value] of [
      ["max_size", "0"],
      ["max_open_contracts", "0"],
      ["max_notional", "0"],
      ["max_orders_per_day", "0"],
      ["price_band", "0"],
    ] as const) {
      change(limit, value);
    }
    await limits.tick();
    expect(store.outcomes.map((o) => o.outcome)).toEqual(Array(5).fill("applied"));
    // A new position is refused ...
    const another = w.open({ size: "1" });
    await s.tick();
    expect(w.statuses(another)).toEqual(["rejected"]);
    // ... while the close of 8 and its reprice wait for an approval as before, and go out.
    const close = w.submit({
      kind: "close",
      parent: opened,
      order: order({ side: "buy", price: "0.017", size: "8" }),
    });
    await s.tick();
    expect(await w.waiting(close)).toBe(true);
    w.approve(close);
    await s.tick();
    expect(w.statuses(close)).toEqual(["accepted", "sent"]);
    const reprice = w.submit({ kind: "reprice", parent: close, price: "0.0175" });
    w.approve(reprice);
    await s.tick();
    expect(w.statuses(reprice)).toEqual(["accepted", "sent"]);
    const cancel = w.submit({ kind: "cancel", parent: working });
    w.approve(cancel);
    await s.tick();
    expect(w.statuses(cancel)).toContain("accepted");
    // And a reprice of the working open is a new position's: refused.
    const repriceOpen = w.submit({ kind: "reprice", parent: working, price: "0.0157" });
    await s.tick();
    expect(w.statuses(repriceOpen)).toEqual(["rejected"]);
  });

  it("applies while the signer is tighten-only", async () => {
    w.db = await freshStateDb();
    s = w.signer();
    await s.start();
    expect(s.tightenOnly).toMatch(/lost/);
    w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
    await s.tick();
    limits = make();
    const id = change("max_size", "5");
    await limits.tick();
    expect(outcome(id)?.outcome).toBe("applied");
    expect(inForce("max_size")?.value).toBe("5");
  });

  it("outside the schema is refused: a negative value or a fraction of an order", async () => {
    const negative = change("max_size", "-1");
    const fraction = change("max_orders_per_day", "2.5");
    await limits.tick();
    expect(outcome(negative)?.reason).toMatch(/does not match the contract/);
    expect(outcome(fraction)?.reason).toMatch(/does not match the contract/);
    expect(inForce("max_size")?.value).toBe("10");
    expect(inForce("max_orders_per_day")?.value).toBe("5");
  });
});

describe("a raise", () => {
  it("unsigned is refused: lower to 5, an unsigned row says 8, the value stays 5", async () => {
    change("max_size", "5");
    await limits.tick();
    const up = change("max_size", "8");
    await limits.tick();
    expect(outcome(up)).toMatchObject({ outcome: "refused" });
    expect(outcome(up)?.reason).toMatch(/a raise needs the passkey: max_size is 5 in force/);
    expect(inForce("max_size")?.value).toBe("5");
  });

  it("is not made by undoing a lowering: the lowering stays", async () => {
    const down = change("max_size", "5");
    await limits.tick();
    store.undos.set(down, "console");
    await limits.tick();
    later(HOLD_MS);
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("5");
  });

  it("signed is held with undo, then applied up to the manifest's value", async () => {
    change("max_size", "5");
    await limits.tick();
    const id = change("max_size", "8", { signed: true });
    await limits.tick();
    expect(limits.holds(id)).toBe(true);
    expect(inForce("max_size")?.value).toBe("5");
    const big = w.open({ size: "7" });
    await s.tick();
    expect(detail(big)).toBe("size 7 exceeds 5");
    later(HOLD_MS);
    await limits.tick();
    expect(outcome(id)?.outcome).toBe("applied");
    expect(inForce("max_size")).toMatchObject({ value: "8", setBy: "passkey", request: id });
    const now = w.open({ size: "7" });
    await s.tick();
    expect(await w.waiting(now)).toBe(true);
  });

  it("signed is never above the manifest's value", async () => {
    const id = change("max_size", "11", { signed: true });
    await limits.tick();
    expect(limits.holds(id)).toBe(false);
    expect(outcome(id)?.reason).toBe("11 is over the approved max_size of 10");
    expect(inForce("max_size")?.value).toBe("10");
  });

  it("signed can be undone in its hold, in the console or in Telegram", async () => {
    change("max_size", "5");
    await limits.tick();
    const inConsole = change("max_size", "8", { signed: true });
    await limits.tick();
    store.undos.set(inConsole, "console");
    await limits.tick();
    expect(outcome(inConsole)?.outcome).toBe("undone");
    const inTelegram = change("max_size", "9", { signed: true });
    await limits.tick();
    await w.tap("undo", inTelegram);
    await limits.tick();
    expect(outcome(inTelegram)?.outcome).toBe("undone");
    expect(store.undos.get(inTelegram)).toBe("telegram");
    later(HOLD_MS);
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("5");
  });

  it("signed by a passkey over something else is refused", async () => {
    change("max_size", "5");
    await limits.tick();
    const id = change("max_size", "8", { signed: true, signedId: "ab".repeat(32) });
    await limits.tick();
    expect(outcome(id)?.reason).toBe("passkey did not verify");
    expect(inForce("max_size")?.value).toBe("5");
  });

  it("must arrive within 15 minutes of being made, and acts once", async () => {
    change("max_size", "5");
    await limits.tick();
    const late = change("max_size", "8", { signed: true, expires_at: inMinutes(16) });
    await limits.tick();
    expect(outcome(late)?.reason).toBe("expires too late");
    const id = await raised("max_size", "8");
    change("max_size", "6");
    await limits.tick();
    // After a restart nothing settled is read again: neither the raise nor the lowering
    // before it, which would bring the value back under the raise.
    s = w.signer();
    await s.start();
    limits = make();
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("6");
    // Read from the start, as after the database is lost, the signed raise still acts once.
    store.rows = store.rows.filter((r) => r.id === id);
    store.rows[0]!.pos = s.limitPos + 1;
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("6");
  });

  it("held is refused when a lowering of the same limit comes after it: the later one stands", async () => {
    change("max_size", "5");
    await limits.tick();
    const up = change("max_size", "8", { signed: true });
    await limits.tick();
    expect(limits.holds(up)).toBe(true);
    const down = change("max_size", "3");
    await limits.tick();
    expect(outcome(down)?.outcome).toBe("applied");
    expect(outcome(up)).toMatchObject({
      outcome: "refused",
      reason: "max_size changed during the hold",
    });
    later(HOLD_MS);
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("3");
  });

  it("held across a restart ends the same way: both are read again in order, and the lowering stands", async () => {
    change("max_size", "5");
    await limits.tick();
    const up = change("max_size", "8", { signed: true });
    await limits.tick();
    expect(limits.holds(up)).toBe(true);
    const down = change("max_size", "3");
    s = w.signer();
    await s.start();
    limits = make();
    await limits.tick();
    expect(outcome(down)?.outcome).toBe("applied");
    expect(outcome(up)?.reason).toBe("max_size changed during the hold");
    later(HOLD_MS);
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("3");
  });

  it("is refused while the signer is tighten-only", async () => {
    change("max_size", "5");
    await limits.tick();
    w.db = await freshStateDb();
    s = w.signer();
    await s.start();
    expect(s.tightenOnly).toMatch(/lost/);
    w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
    await s.tick();
    limits = make();
    const id = change("max_size", "8", { signed: true });
    await limits.tick();
    expect(limits.holds(id)).toBe(false);
    expect(outcome(id)?.reason).toMatch(/tighten-only/);
  });
});

describe("a change", () => {
  it("is bound to the live version it names, and a new version starts from its manifest", async () => {
    const other = change("max_size", "5", { manifest: "ab".repeat(32) });
    await limits.tick();
    expect(outcome(other)?.reason).toBe(`names another version of ${STRATEGY}`);
    change("max_size", "5");
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("5");
    const before = s.version(STRATEGY);
    w.register("enable", { limits: { max_size: "12", max_orders_per_day: 5 } });
    await s.tick();
    expect(s.version(STRATEGY)).not.toBe(before);
    await limits.tick();
    expect(inForce("max_size")).toMatchObject({
      value: "12",
      setBy: "manifest",
      request: null,
      manifest: s.version(STRATEGY),
    });
    // A late change for the old version changes nothing.
    const late = change("max_size", "3", { manifest: before });
    await limits.tick();
    expect(outcome(late)?.reason).toBe(`names another version of ${STRATEGY}`);
    expect(inForce("max_size")?.value).toBe("12");
  });

  it("raise in its hold is refused when the strategy's live version changes meanwhile", async () => {
    change("max_size", "5");
    await limits.tick();
    const up = change("max_size", "8", { signed: true });
    await limits.tick();
    w.register("enable", { limits: { max_size: "12", max_orders_per_day: 5 } });
    await s.tick();
    later(HOLD_MS);
    await limits.tick();
    expect(outcome(up)).toMatchObject({
      outcome: "refused",
      reason: `names another version of ${STRATEGY}`,
    });
    expect(inForce("max_size")).toMatchObject({ value: "12", setBy: "manifest" });
  });

  it("is dropped when the strategy is taken off, even if the same manifest is enabled again", async () => {
    change("max_size", "5");
    await limits.tick();
    const version = s.version(STRATEGY);
    w.register("disable");
    await s.tick();
    expect(s.version(STRATEGY)).toBeNull();
    w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
    await s.tick();
    expect(s.version(STRATEGY)).toBe(version);
    await limits.tick();
    expect(inForce("max_size")).toMatchObject({ value: "10", setBy: "manifest" });
  });

  it("raise in its hold is held again in full after a restart; a lowering read again changes nothing", async () => {
    const down = change("max_size", "5");
    await limits.tick();
    const up = change("max_size", "8", { signed: true });
    await limits.tick();
    const after = change("max_orders_per_day", "2");
    await limits.tick();
    expect(s.limitPos).toBe(1);
    // A new signer process: what it settled is in its database, the hold is not.
    s = w.signer();
    await s.start();
    limits = make();
    await limits.tick();
    expect(limits.holds(up)).toBe(true);
    expect(inForce("max_size")?.value).toBe("5");
    expect(inForce("max_orders_per_day")?.value).toBe("2");
    later(HOLD_MS);
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("8");
    expect(s.limitPos).toBe(3);
    expect([down, after].map((id) => outcome(id)?.outcome)).toEqual(["applied", "applied"]);
  });

  it("is reported to the console: the manifest's values, then who set each and when", async () => {
    await limits.tick();
    expect([...store.reported.values()].map((r) => [r.limit, r.value, r.setBy])).toEqual([
      ["max_size", "10", "manifest"],
      ["price_band", "0.2", "manifest"],
      ["max_orders_per_day", "5", "manifest"],
      ["max_open_contracts", "100000", "manifest"],
      ["max_notional", "100000", "manifest"],
    ]);
    const id = change("price_band", "0.05");
    await limits.tick();
    expect(store.reported.get("price_band")).toMatchObject({
      value: "0.05",
      setBy: "console",
      request: id,
      setAt: w.clock.now,
      manifest: s.version(STRATEGY),
    });
  });
});

describe("the signer's own state", () => {
  it("can only tighten: a tuned value above the manifest's is enforced at the manifest's", async () => {
    const version = s.version(STRATEGY) as string;
    const row = (limit: "max_size" | "max_orders_per_day", value: string) => ({
      strategy: STRATEGY,
      limit,
      manifest: version,
      value,
      setBy: "passkey" as const,
      request: "ab".repeat(32),
      setAt: w.clock.now,
    });
    await s.tune([row("max_size", "20"), row("max_orders_per_day", "9")]);
    const big = w.open({ size: "11" });
    const ok = w.open({ size: "10" });
    await s.tick();
    expect(detail(big)).toBe("size 11 exceeds 10");
    expect(await w.waiting(ok)).toBe(true);
    for (let i = 0; i < 5; i++) await filled("1");
    const sixth = w.open({ size: "1" });
    await s.tick();
    expect(detail(sixth)).toBe(`${STRATEGY} has reached 5 orders today (UTC)`);
  });
});

describe("after the signer's database is lost", () => {
  it("reads the lowerings again and never applies a raise again", async () => {
    change("max_size", "5");
    await limits.tick();
    await raised("max_size", "8");
    change("max_size", "6");
    await limits.tick();
    expect(inForce("max_size")?.value).toBe("6");
    w.db = await freshStateDb();
    s = w.signer();
    await s.start();
    expect(s.tightenOnly).toMatch(/lost/);
    expect(s.limitPos).toBe(0);
    // The strategy's enable is read again from the item store.
    w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
    await s.tick();
    limits = make();
    await limits.tick();
    // 5 again; the raise to 8 is refused while tighten-only, so 6 would be a raise too.
    expect(inForce("max_size")?.value).toBe("5");
    expect(w.alerts.some((a) => /refused: the signer is tighten-only/.test(a))).toBe(true);
    expect(w.alerts.some((a) => /refused: a raise needs the passkey: max_size is 5/.test(a))).toBe(
      true,
    );
  });

  it("applies a signed lowering read again after it expired: it never comes back looser", async () => {
    // Signed because the console had no value in force to compare with yet.
    const id = change("max_size", "2", { signed: true });
    await limits.tick();
    expect(inForce("max_size")).toMatchObject({ value: "2", setBy: "passkey" });
    later(60 * 60_000);
    w.db = await freshStateDb();
    s = w.signer();
    await s.start();
    w.register("enable", { limits: { max_size: "10", max_orders_per_day: 5 } });
    await s.tick();
    limits = make();
    await limits.tick();
    expect(inForce("max_size")).toMatchObject({ value: "2", setBy: "console" });
    expect(outcome(id)?.outcome).toBe("applied");
  });
});
