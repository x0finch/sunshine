// What waits for what at the signer, with the signer and its key intake wired as in main.ts:
// a trade key waits for its strategy's registration, and an item waits for its strategy's
// enable and for its slot's trade key. Each pair: the wait, a restart inside it, and an undo
// of the thing waited for, after which the waiting key or item is refused.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { manifestHash } from "../src/contracts.ts";
import {
  envelopeHash,
  requestId,
  sealEnvelope,
  type KeyRequestBody,
  type KeyRequestV2Body,
} from "../src/intake.ts";
import { KeyIntake } from "../src/keys.ts";
import { VenueBook } from "../src/okx.ts";
import { keyName, type KeyRequestStore, type StoredKeyRequest } from "../src/ports.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer } from "../src/signer.ts";
import { DbVault } from "../src/vault.ts";
import { MANIFEST, passkey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;
const intake = generateKeyPairSync("ec", { namedCurve: "P-256" });
const INTAKE_SPKI = intake.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const NAME = keyName("sma", "main-trade");

class Requests implements KeyRequestStore {
  rows: StoredKeyRequest[] = [];
  async keyRequests() {
    return [...this.rows];
  }
  async deleteKeyRequest(pos: number) {
    this.rows = this.rows.filter((r) => r.pos !== pos);
  }
}

let w: World;
let requests: Requests;
let venues: VenueBook;
let vault: DbVault;
let s: Signer;
let k: KeyIntake;

/** A signer process with its key intake, as main.ts opens them; call again to restart. */
function open(): void {
  s = w.signer({
    holdMs: HOLD,
    // SmaStrike-001 is known only by registration here.
    strategies: new Map(),
    heldElsewhere: (id) => k.holds(id),
    tradeKeyHeld: (subaccount, slot) => venues.has(keyName(subaccount, slot)),
    tradeKeyPending: (strategy, slot) => k.pendingFor(strategy, slot),
  });
  k = new KeyIntake({
    store: requests,
    vault,
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    manifestOf: (name) => s.manifest(name),
    registering: (name) => s.registering(name),
    alerts: { alert: (m) => w.alerts.push(m) },
    now: () => w.clock.now,
    telegram: w.bot,
    holdMs: HOLD,
  });
}

async function restart(): Promise<void> {
  open();
  await k.start();
  await s.start();
}

/** One round of the runner: key intake, then the signer. */
async function tick(): Promise<void> {
  await k.tick();
  await s.tick();
}

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};

let pos = 0;
/** A human enters the trade key of SmaStrike-001's main-trade slot. */
function enterKey(): string {
  const envelope = sealEnvelope(
    { apiKey: "ak-1", secret: "sk-1", passphrase: "pp-1" },
    "signer",
    INTAKE_SPKI,
  );
  const body: KeyRequestV2Body = {
    version: 2,
    type: "key_request",
    strategy: "SmaStrike-001",
    subaccount: "sma",
    manifest: manifestHash(MANIFEST),
    nonce: String(++pos).padStart(32, "0"),
    expires_at: "2026-12-08T09:30:00Z",
    envelopes: { "main-trade": envelopeHash(envelope) },
  };
  const id = requestId(body as unknown as KeyRequestBody);
  requests.rows.push({
    pos,
    id,
    role: "main-trade",
    body,
    envelope,
    assertion: passkey.approve(id),
  });
  return id;
}

/** Whether the key's message with the buttons was sent: verified and in its hold. */
async function keyHeld(id: string): Promise<boolean> {
  await w.bot.idle();
  return w.telegram.sent().some((t) => t.startsWith(`交易密钥 ${shortCode(id)}\n`));
}

const stored = async () => Object.keys(await vault.fingerprints());
const detail = (id: string) =>
  w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body.detail;

beforeEach(async () => {
  w = await world();
  requests = new Requests();
  venues = new VenueBook({
    demo: true,
    fetch: (async (url: string) => {
      const data = url.includes("account/config")
        ? [{ perm: "read_only,trade", ip: "203.0.113.7" }]
        : [{ ordId: "1", sCode: "0", sMsg: "" }];
      return new Response(JSON.stringify({ code: "0", msg: "", data }));
    }) as typeof fetch,
  });
  vault = new DbVault(w.db, "11".repeat(32), () => w.clock.now);
  await restart();
});

/** The enable of SmaStrike-001, applied at once with place now. */
async function enabled(): Promise<void> {
  const reg = w.register("enable");
  await tick();
  await w.tap("now", reg);
  await tick();
}

describe("a trade key entered while its strategy's enable is in its hold", () => {
  it("waits, unverified and unheld, and is held once the enable applies", async () => {
    w.register("enable");
    await tick();
    const key = enterKey();
    await tick();
    later(HOLD - 1000);
    await tick();
    expect(await keyHeld(key)).toBe(false);
    expect(requests.rows).toHaveLength(1);
    expect(w.alerts).toEqual([]);
    later(1000);
    await tick();
    await tick();
    expect(await keyHeld(key)).toBe(true);
    later(HOLD);
    await tick();
    expect(await stored()).toEqual([NAME]);
  });

  it("keeps waiting across a restart inside the wait, then is held", async () => {
    w.register("enable");
    await tick();
    const key = enterKey();
    await tick();
    later(HOLD - 1000);
    await restart();
    await tick();
    // The enable's hold starts again in full: the key waits through it.
    later(HOLD - 1000);
    await tick();
    expect(await keyHeld(key)).toBe(false);
    expect(requests.rows).toHaveLength(1);
    later(1000);
    await tick();
    await tick();
    expect(await keyHeld(key)).toBe(true);
    later(HOLD);
    await tick();
    expect(await stored()).toEqual([NAME]);
  });

  it("is refused when the enable is undone, and nothing is stored", async () => {
    const reg = w.register("enable");
    await tick();
    const key = enterKey();
    await tick();
    await w.tap("undo", reg);
    await tick();
    await tick();
    expect(requests.rows).toEqual([]);
    expect(await keyHeld(key)).toBe(false);
    expect(w.alerts).toContain(
      `key request ${key.slice(0, 12)}: refused: SmaStrike-001 has no approved manifest here`,
    );
    expect(await stored()).toEqual([]);
  });
});

describe("an item while its slot's trade key is in its hold", () => {
  it("waits unchecked, and is checked once the key is stored", async () => {
    await enabled();
    const key = enterKey();
    await tick();
    expect(await keyHeld(key)).toBe(true);
    const id = w.open();
    await tick();
    later(HOLD - 1000);
    await tick();
    expect(await w.untouched(id)).toBe(true);
    later(1000);
    await tick();
    await tick();
    expect(await stored()).toEqual([NAME]);
    expect(await w.waiting(id)).toBe(true);
  });

  it("keeps waiting across a restart inside the wait, then is checked", async () => {
    await enabled();
    enterKey();
    await tick();
    const id = w.open();
    await tick();
    later(HOLD - 1000);
    await restart();
    await tick();
    // The key's hold starts again in full: the item waits through it.
    later(HOLD - 1000);
    await tick();
    expect(await w.untouched(id)).toBe(true);
    later(1000);
    await tick();
    await tick();
    expect(await w.waiting(id)).toBe(true);
  });

  it("is refused for want of a key when the key is undone", async () => {
    await enabled();
    const key = enterKey();
    await tick();
    const id = w.open();
    await tick();
    await w.tap("undo", key);
    await tick();
    expect(requests.rows).toEqual([]);
    expect(w.statuses(id)).toEqual(["rejected"]);
    expect(detail(id)).toBe("no trade key for slot main-trade yet");
    expect(await stored()).toEqual([]);
  });
});

describe("an enable, its trade key and a first item entered together", () => {
  it("settle in that order: enable, then key, then item", async () => {
    w.register("enable");
    await tick();
    const key = enterKey();
    const id = w.open();
    await tick();
    later(HOLD);
    await tick();
    expect(await w.untouched(id)).toBe(true);
    await tick();
    expect(await keyHeld(key)).toBe(true);
    expect(await w.untouched(id)).toBe(true);
    later(HOLD);
    await tick();
    await tick();
    expect(await w.waiting(id)).toBe(true);
  });

  it("undoing the enable refuses the key and then the item, and nothing is stored", async () => {
    const reg = w.register("enable");
    await tick();
    const key = enterKey();
    const id = w.open();
    await tick();
    await w.tap("undo", reg);
    await tick();
    await tick();
    expect(requests.rows).toEqual([]);
    expect(await keyHeld(key)).toBe(false);
    expect(w.statuses(id)).toEqual(["rejected"]);
    expect(detail(id)).toBe("strategy SmaStrike-001 is not registered");
    expect(await stored()).toEqual([]);
  });
});
