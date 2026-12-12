import { demoKeys } from "./helpers/fakes.ts";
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
    record: (fields, also) => s.record(fields, also),
    halted: () => s.halted,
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
  venues = new VenueBook(
    demoKeys({
      demo: true,
      fetch: (async (url: string) => {
        const data = url.includes("account/config")
          ? [
              {
                perm: "read_only,trade",
                ip: "203.0.113.7",
                uid: MANIFEST.subaccount_uid,
                mainUid: "448800",
              },
            ]
          : [{ ordId: "1", sCode: "0", sMsg: "" }];
        return new Response(JSON.stringify({ code: "0", msg: "", data }));
      }) as typeof fetch,
    }),
  );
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

describe("what the signer decides about a registration or a key is a receipt in its chain", () => {
  const decisions = () =>
    w.store.receiptRows
      .map((r) => r.body)
      .filter((b) => b.registration !== undefined || b.key_request !== undefined)
      .map(({ seq: _seq, prev: _prev, version: _v, type: _t, ...rest }) => rest);
  const at = (ms: number) =>
    new Date(Date.parse("2026-12-08T09:00:00Z") + ms).toISOString().replace(/\.\d{3}Z$/, "Z");

  it("an enable: held with the end of its hold, again after a restart, then applied", async () => {
    const reg = w.register("enable");
    await tick();
    later(4000);
    await restart();
    later(HOLD);
    await tick();
    expect(decisions()).toEqual([
      {
        ts: at(0),
        status: "held",
        registration: reg,
        strategy: "SmaStrike-001",
        hold_ends: at(HOLD),
      },
      {
        ts: at(4000),
        status: "held",
        registration: reg,
        strategy: "SmaStrike-001",
        hold_ends: at(4000 + HOLD),
      },
      {
        ts: at(4000 + HOLD),
        status: "applied",
        registration: reg,
        strategy: "SmaStrike-001",
        detail: "SmaStrike-001 is live on sma",
      },
    ]);
  });

  it("an undone enable and one refused at verification, with the reason", async () => {
    const reg = w.register("enable");
    await tick();
    await w.tap("undo", reg);
    await tick();
    const late = w.register("enable", { expires_at: "2026-12-08T10:00:00Z" });
    await tick();
    expect(decisions().map((d) => [d.registration, d.status, d.detail])).toEqual([
      [reg, "held", undefined],
      [reg, "undone", undefined],
      [late, "refused", "expires too late"],
    ]);
  });

  it("a trade key: held naming its slot, then applied, and never anything of the key", async () => {
    await enabled();
    const key = enterKey();
    await tick();
    later(HOLD);
    await tick();
    const mine = decisions().filter((d) => d.key_request === key);
    expect(mine.map((d) => [d.status, d.strategy, d.slot, d.hold_ends, d.detail])).toEqual([
      ["held", "SmaStrike-001", "main-trade", at(HOLD), undefined],
      ["applied", "SmaStrike-001", "main-trade", undefined, mine[1]?.detail],
    ]);
    expect(mine[0]?.ts).toBe(at(0));
    expect(mine[1]?.detail).toMatch(/^trade key \S+ stored and enabled for sma\/main-trade$/);
    const text = JSON.stringify(w.store.receiptRows);
    for (const secret of ["ak-1", "sk-1", "pp-1"]) expect(text).not.toContain(secret);
  });

  it("a trade key undone, and one refused, with the reason", async () => {
    await enabled();
    const undone = enterKey();
    await tick();
    await w.tap("undo", undone);
    await tick();
    expect(
      decisions()
        .filter((d) => d.key_request === undone)
        .map((d) => d.status),
    ).toEqual(["held", "undone"]);
    // A request for a slot the manifest lacks.
    const id = enterKey();
    const row = requests.rows.find((r) => r.id === id);
    if (row !== undefined) row.role = "other-trade";
    await tick();
    expect(decisions().filter((d) => d.key_request === id)).toEqual([
      expect.objectContaining({
        status: "refused",
        slot: "other-trade",
        detail: "slot other-trade is not in the approved manifest",
      }),
    ]);
  });

  it("a key whose storing fails leaves neither the key nor its receipt, and is decided again", async () => {
    await enabled();
    const key = enterKey();
    await tick();
    later(HOLD);
    const commit = w.db.commit.bind(w.db);
    w.db.commit = async (change) => {
      if (change.vault?.put !== undefined) throw new Error("connection lost");
      return commit(change);
    };
    await expect(tick()).rejects.toThrow("connection lost");
    expect(await stored()).toEqual([]);
    expect(
      decisions()
        .filter((d) => d.key_request === key)
        .map((d) => d.status),
    ).toEqual(["held"]);
    w.db.commit = commit;
    await restart();
    await tick();
    later(HOLD);
    await tick();
    expect(await stored()).toEqual([NAME]);
    expect(
      decisions()
        .filter((d) => d.key_request === key)
        .map((d) => d.status),
    ).toEqual(["held", "held", "applied"]);
  });

  it("the chain with these receipts verifies after a restart", async () => {
    await enabled();
    enterKey();
    await tick();
    later(HOLD);
    await tick();
    await restart();
    expect(s.halted).toBeNull();
  });
});
