import { generateKeyPairSync } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { bodyHash } from "../src/codec.ts";
import {
  keyId,
  libraryStatusProblems,
  type LibraryKeyAdd,
  type LibraryKeyRemove,
  type LibraryStatus,
} from "../src/contracts.ts";
import { envelopeHash, sealEnvelope, type ApiKey } from "../src/intake.ts";
import { LibraryIntake, type LibraryIntakeDeps } from "../src/library.ts";
import { VenueBook } from "../src/okx.ts";
import type { KeyRequestStore, LibraryStatusStore, StoredKeyRequest } from "../src/ports.ts";
import type { StateDb, TradeKeyUse } from "../src/state/db.ts";
import { Bot } from "../src/telegram.ts";
import { TradeKeys } from "../src/trade-keys.ts";
import { masterKey, openLibraryKey } from "../src/vault.ts";
import { FakeTelegram } from "./helpers/fakes.ts";
import { softPasskey } from "./helpers/passkey.ts";
import { freshStateDb } from "./helpers/state.ts";
import { MANIFEST } from "./helpers/world.ts";

const NOW = new Date("2026-12-11T09:00:00Z");
const MASTER = "11".repeat(32);
const EGRESS = "203.0.113.7";
const KEY: ApiKey = { apiKey: "ak-lib-1", secret: "sk-lib-1", passphrase: "pp-lib-1" };
const SECRETS = /ak-lib|sk-lib|pp-lib/;
const intake = generateKeyPairSync("ec", { namedCurve: "P-256" });
const INTAKE_SPKI = intake.publicKey.export({ format: "der", type: "spki" }).toString("base64");

/** The item store as the signer meets it: its key requests and the status it writes. */
class Store implements KeyRequestStore, LibraryStatusStore {
  rows: StoredKeyRequest[] = [];
  status = new Map<string, LibraryStatus>();
  async keyRequests() {
    return [...this.rows];
  }
  async deleteKeyRequest(pos: number) {
    this.rows = this.rows.filter((r) => r.pos !== pos);
  }
  async publishLibraryStatus(s: LibraryStatus) {
    // What the item store holds must be a valid record: the console reads it as one.
    const problems = libraryStatusProblems(s);
    if (problems.length > 0) throw new Error(`not a library status: ${problems.join("; ")}`);
    this.status.set(s.key_id, structuredClone(s));
  }
}

/** What OKX answers for the key's account/config, unless `answer` is null (an error code). */
interface Account {
  perm: string;
  ip: string;
  uid: string;
  mainUid: string;
  label: string;
  type: string;
}
const SUBACCOUNT: Account = {
  perm: "read_only,trade",
  ip: EGRESS,
  uid: "448811",
  mainUid: "448800",
  label: "sun-trade",
  type: "1",
};

async function setup(over: Partial<LibraryIntakeDeps> = {}, db?: StateDb) {
  const passkey = softPasskey();
  const store = new Store();
  const alerts: string[] = [];
  const calls: string[] = [];
  // An account; an OKX error code; null: OKX does not answer (an HTTP 503); or a raw body.
  // `live`: the key is a live key; otherwise a demo key, as OKX treats each (50101 elsewhere).
  const venue: {
    answer: Account | string | null | { raw: string; status: number };
    live?: boolean;
  } = { answer: { ...SUBACCOUNT } };
  const okx = (async (url: string, init?: RequestInit) => {
    const demo = (init?.headers as Record<string, string> | undefined)?.["x-simulated-trading"];
    if ((demo === "1") === (venue.live === true)) {
      return new Response(JSON.stringify({ code: "50101", msg: "", data: [] }));
    }
    calls.push(new URL(url).pathname);
    if (venue.answer === null) return new Response("", { status: 503 });
    if ("raw" in Object(venue.answer)) {
      const { raw, status } = venue.answer as { raw: string; status: number };
      return new Response(raw, { status });
    }
    const body =
      typeof venue.answer === "string"
        ? { code: venue.answer, msg: "", data: [] }
        : { code: "0", msg: "", data: [venue.answer] };
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  const venues = new VenueBook({ fetch: okx });
  const state = db ?? (await freshStateDb());
  const clock = { now: NOW };
  const deps: LibraryIntakeDeps = {
    store,
    db: state,
    masterKey: MASTER,
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    egressIps: [EGRESS],
    alerts: { alert: (m) => alerts.push(m) },
    now: () => clock.now,
    ...over,
  };
  const library = new LibraryIntake(deps);
  let pos = 0;
  const push = (body: object, envelope: unknown, sign = true): StoredKeyRequest => {
    const id = bodyHash({ ...body });
    const row = {
      pos: ++pos,
      id,
      role: "library",
      body,
      envelope,
      assertion: passkey.approve(sign ? id : "cd".repeat(32)),
    };
    store.rows.push(row);
    return row;
  };
  /** A human's add, as the console's page would build and sign it. */
  const add = (
    over: Partial<LibraryKeyAdd> = {},
    key: ApiKey = KEY,
    opts: { sign?: boolean } = {},
  ) => {
    const envelope = sealEnvelope(key, "signer", INTAKE_SPKI);
    const body: LibraryKeyAdd = {
      version: 1,
      type: "library_key",
      action: "add",
      venue: "okx",
      key_id: keyId(key.apiKey),
      recipient: "signer",
      envelope: envelopeHash(envelope),
      nonce: "ab".repeat(16),
      expires_at: "2026-12-11T09:10:00Z",
      ...over,
    };
    return push(body, envelope, opts.sign);
  };
  const remove = (over: Partial<LibraryKeyRemove> = {}, opts: { sign?: boolean } = {}) => {
    const body: LibraryKeyRemove = {
      version: 1,
      type: "library_key",
      action: "remove",
      key_id: keyId(KEY.apiKey),
      recipient: "signer",
      nonce: "ef".repeat(16),
      expires_at: "2026-12-11T09:10:00Z",
      ...over,
    };
    return push(body, null, opts.sign);
  };
  /** The sealed rows of the signer's own database, as stored. */
  const sealedRows = async () =>
    (await state.db.execute(sql`SELECT * FROM library_keys`)) as unknown as {
      rows: Record<string, unknown>[];
    };
  return {
    library,
    deps,
    store,
    db: state,
    venues,
    venue,
    alerts,
    calls,
    clock,
    passkey,
    add,
    remove,
    sealedRows,
  };
}

const ID = keyId(KEY.apiKey);

describe("the key library at the signer: an add", () => {
  it("stores the key sealed under its key id, reports OKX's labels, and serves no strategy yet", async () => {
    const t = await setup();
    const row = t.add();
    await t.library.tick();
    expect(t.store.rows).toEqual([]);
    expect(t.store.status.get(ID)).toEqual({
      version: 1,
      type: "library_status",
      key_id: ID,
      holder: "signer",
      venue: "okx",
      state: "stored",
      reason: null,
      checked_at: "2026-12-11T09:00:00Z",
      request: row.id,
      reported: {
        uid: "448811",
        is_main: false,
        perm: ["read_only", "trade"],
        ip: [EGRESS],
        okx_label: "sun-trade",
        acct_type: "1",
        env: "demo",
      },
      bound: null,
    });
    const [stored] = (await t.db.libraryEntries()).filter((e) => e.state === "stored");
    expect(stored?.keyId).toBe(ID);
    // Sealed under the master key with its key id bound in: it opens as this key only.
    expect(openLibraryKey(masterKey(MASTER), stored!.sealed!, ID)).toEqual(KEY);
    expect(() => openLibraryKey(masterKey(MASTER), stored!.sealed!, "0".repeat(64))).toThrow(
      "Unsupported state or unable to authenticate data",
    );
    expect(JSON.stringify(await t.sealedRows())).not.toMatch(SECRETS);
    // Nothing reads a library key for an order until an enable names it.
    expect(t.venues.get(MANIFEST.id)).toBeUndefined();
    expect(t.alerts).toEqual([expect.stringMatching(`trade key ${ID.slice(0, 12)} stored`)]);
  });

  it("asks live first and demo only after 50101, and reports the environment that answered", async () => {
    const live = await setup();
    live.venue.live = true;
    live.add();
    await live.library.tick();
    expect(live.store.status.get(ID)?.reported?.env).toBe("live");
    const demo = await setup();
    demo.add();
    await demo.library.tick();
    expect(demo.store.status.get(ID)?.reported?.env).toBe("demo");
    // Refused on both: neither environment knows it, and nothing is held.
    const neither = await setup();
    neither.venue.answer = "50111";
    neither.add();
    await neither.library.tick();
    expect(neither.store.status.get(ID)?.state).toBe("refused");
  });

  it("tells the human in Telegram what OKX said of the key, never the key", async () => {
    const telegram = new FakeTelegram();
    const bot = new Bot({
      transport: telegram.transport,
      chatId: "-100200",
      userId: "4242",
      now: () => NOW,
      log: () => {},
    });
    const t = await setup({ telegram: bot });
    t.add();
    await t.library.tick();
    await bot.idle();
    const text = telegram.sent().join("\n");
    expect(text).toMatch(
      new RegExp(
        `^交易密钥 ${ID.slice(0, 12)}（\\S{8}，UID 448811，OKX 备注 sun-trade）已加入密钥库。$`,
      ),
    );
    expect(text).not.toMatch(SECRETS);
  });

  it("entered again, replaces the sealed copy and reports the new request", async () => {
    const t = await setup();
    t.add();
    await t.library.tick();
    t.venue.answer = { ...SUBACCOUNT, label: "renamed" };
    const again = t.add({ nonce: "12".repeat(16) });
    await t.library.tick();
    expect(t.store.status.get(ID)?.request).toBe(again.id);
    expect(t.store.status.get(ID)?.reported?.okx_label).toBe("renamed");
    expect((await t.db.libraryEntries()).map((e) => [e.keyId, e.state])).toEqual([[ID, "stored"]]);
  });

  /** An add refused: nothing stored, and the status names the reason. */
  async function refused(t: Awaited<ReturnType<typeof setup>>, why: RegExp | string) {
    await t.library.tick();
    expect(t.store.rows).toEqual([]);
    expect(await t.db.libraryEntries()).toEqual([]);
    const status = t.store.status.get(ID);
    expect(status?.state).toBe("refused");
    expect(status?.reason).toMatch(why);
    expect(status?.bound).toBeNull();
    expect(t.alerts.at(-1)).toMatch(why);
    // Neither the key nor a value OKX reported is in what anyone reads.
    const said = JSON.stringify([status?.reason, t.alerts]);
    expect(said).not.toMatch(SECRETS);
    expect(said).not.toMatch(/448811|448800|198\.51/);
    return status!;
  }

  it.each([
    ["a main account's key", { uid: "448800" }, "the key is a main account's key"],
    ["a key that can withdraw", { perm: "read_only,trade,withdraw" }, "the key can withdraw"],
    ["a read-only key sealed to the signer", { perm: "read_only" }, "the key cannot trade"],
    ["a key bound to no IP", { ip: "" }, "the key is not bound to an IP"],
    [
      "a key bound to another IP",
      { ip: "198.51.100.1" },
      "the key's bound IPs are not the signer's egress IPs",
    ],
    [
      "a key also bound to another IP",
      { ip: `${EGRESS},198.51.100.1` },
      "the key's bound IPs are not the signer's egress IPs",
    ],
  ])("refuses %s, with OKX's labels in its status", async (_, answer, why) => {
    const t = await setup();
    const account = { ...SUBACCOUNT, ...answer };
    t.venue.answer = account;
    t.add();
    const status = await refused(t, why);
    expect(status.reported?.uid).toBe(account.uid);
  });

  it.each([
    ["50111", "OKX does not know the key"],
    ["50119", "OKX says the key does not exist"],
    ["50110", "the key's IP whitelist does not admit this machine"],
    ["50105", "OKX says the key's passphrase is wrong"],
  ])("refuses a key OKX answers with %s, and the request is used up", async (code, why) => {
    const t = await setup();
    t.venue.answer = code;
    const row = t.add();
    await refused(t, why);
    t.venue.answer = { ...SUBACCOUNT };
    t.store.rows.push(row);
    await t.library.tick();
    expect(t.store.status.get(ID)).toMatchObject({
      state: "refused",
      reason: "request already used",
    });
  });

  it.each(["null", "[]", '"x"', '{"code":"0","data":[null]}', '{"code":"0","data":null}'])(
    "takes a body that is not OKX's envelope (%s) as no answer",
    async (raw) => {
      const t = await setup();
      t.venue.answer = { raw, status: 401 };
      const row = t.add();
      await refused(t, "OKX did not answer the key check");
      t.venue.answer = { ...SUBACCOUNT };
      t.store.rows.push(row);
      await t.library.tick();
      expect(t.store.status.get(ID)?.state).toBe("stored");
    },
  );

  it("takes any other OKX error code as no answer: the request is not used up", async () => {
    const t = await setup();
    // 50011: rate limit reached.
    t.venue.answer = "50011";
    const row = t.add();
    await refused(t, "OKX did not answer the key check");
    t.venue.answer = { ...SUBACCOUNT };
    t.store.rows.push(row);
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
  });

  it("refuses an add or remove that expires more than 15 minutes ahead, before asking OKX", async () => {
    const t = await setup();
    t.add({ expires_at: "2026-12-11T09:15:01Z" });
    await refused(t, "expires too late");
    t.add({ expires_at: "2026-12-11T09:15:00Z", nonce: "34".repeat(16) });
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
    t.remove({ expires_at: "2026-12-12T09:00:00Z" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("expires too late");
    expect(t.store.status.get(ID)?.state).toBe("stored");
    expect(t.calls).toEqual(["/api/v5/account/config"]);
  });

  it("takes a key bound to every egress IP, in any order", async () => {
    const t = await setup({ egressIps: [EGRESS, "2001:db8::1"] });
    t.venue.answer = { ...SUBACCOUNT, ip: `2001:DB8::1, ${EGRESS}` };
    t.add();
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
  });

  it("takes a key bound to no IP while the signer's egress IPs are not configured", async () => {
    const t = await setup({ egressIps: null });
    t.venue.answer = { ...SUBACCOUNT, ip: "" };
    t.add();
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
    expect(t.store.status.get(ID)?.reported?.ip).toEqual([]);
  });

  it("refuses a key bound to an IP while the signer's egress IPs are not configured", async () => {
    const t = await setup({ egressIps: null });
    t.add();
    await refused(t, "the key is bound to an IP, but the signer's egress IPs are not configured");
    expect(t.calls).toEqual(["/api/v5/account/config"]);
  });

  it("refuses an envelope holding another key than the key id names, without asking OKX", async () => {
    const t = await setup();
    t.add({ key_id: ID }, { ...KEY, apiKey: "ak-lib-other" });
    await refused(t, "key_id: not the hash of the API key in the envelope");
    expect(t.calls).toEqual([]);
  });

  it("refuses an add the passkey did not sign, an expired one and a replayed one", async () => {
    const forged = await setup();
    forged.add({}, KEY, { sign: false });
    await refused(forged, "passkey did not verify");

    const expired = await setup();
    expired.add({ expires_at: "2026-12-11T08:59:59Z" });
    await refused(expired, "expired");
    expect([...forged.calls, ...expired.calls]).toEqual([]);

    const replayed = await setup();
    const row = replayed.add();
    await replayed.library.tick();
    // Removed, then the same signed add put back: refused, and the key stays removed.
    replayed.remove();
    await replayed.library.tick();
    replayed.store.rows.push(row);
    await replayed.library.tick();
    expect(replayed.alerts.at(-1)).toMatch("request already used");
    expect(replayed.store.status.get(ID)).toMatchObject({
      state: "refused",
      reason: "request already used",
    });
    expect((await replayed.db.libraryEntries()).map((e) => e.state)).toEqual(["removed"]);
  });

  it("refuses a record that is not one, or is addressed to the supervisor", async () => {
    const t = await setup();
    const tampered = t.add();
    tampered.body = { ...(tampered.body as object), nonce: "99".repeat(16) };
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("id: not the hash of the body");
    t.add({ recipient: "supervisor" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(/envelope: sealed to another recipient|addressed to/);
    t.remove({ recipient: "supervisor" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("addressed to the supervisor");
    expect(await t.db.libraryEntries()).toEqual([]);
    expect(t.calls).toEqual([]);
  });

  it("refuses a row whose body is no record at all, and files no status for it", async () => {
    const t = await setup();
    const row = t.add();
    // Only the type that routes it here is left.
    row.body = { type: "library_key" };
    await t.library.tick();
    expect(t.store.rows).toEqual([]);
    expect(t.store.status.size).toBe(0);
    expect(t.alerts.at(-1)).toMatch(/library key request \w{12}: refused: /);
  });

  it("leaves a request OKX did not answer for unused: entered again, it is decided again", async () => {
    const t = await setup();
    t.venue.answer = null;
    const row = t.add();
    await refused(t, "OKX did not answer the key check");
    expect(t.store.status.get(ID)?.reported).toBeNull();
    t.venue.answer = { ...SUBACCOUNT };
    t.store.rows.push(row);
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
  });

  it("decides nothing while the signer is halted", async () => {
    let halted: string | null = "receipt chain does not match";
    const t = await setup({ halted: () => halted });
    t.add();
    await t.library.tick();
    expect(t.store.rows).toHaveLength(1);
    expect(t.calls).toEqual([]);
    halted = null;
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
  });
});

describe("the key library at the signer: a remove", () => {
  it("takes the sealed key away and reports it removed, with what OKX last said", async () => {
    const t = await setup();
    t.add();
    await t.library.tick();
    const row = t.remove();
    await t.library.tick();
    expect(t.store.rows).toEqual([]);
    expect(t.store.status.get(ID)).toMatchObject({
      state: "removed",
      reason: null,
      request: row.id,
      reported: { uid: "448811", okx_label: "sun-trade" },
      bound: null,
    });
    expect(await t.db.libraryEntries()).toEqual([
      expect.objectContaining({ keyId: ID, state: "removed", sealed: null }),
    ]);
    const rows = (await t.sealedRows()).rows;
    expect(rows.map((r) => [r.iv, r.ct])).toEqual([[null, null]]);
    expect(t.alerts.at(-1)).toMatch(`trade key ${ID.slice(0, 12)} removed`);
  });

  it("refuses a remove the passkey did not sign, and the key stays stored and reported so", async () => {
    const t = await setup();
    t.add();
    await t.library.tick();
    t.remove({}, { sign: false });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("passkey did not verify");
    expect(t.store.status.get(ID)?.state).toBe("stored");
    expect((await t.db.libraryEntries())[0]?.sealed).not.toBeNull();
  });

  it("refuses a remove of a key the library does not hold", async () => {
    const t = await setup();
    t.remove();
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("the key is not in the library");
    expect(t.store.status.get(ID)).toMatchObject({ state: "refused" });
  });
});

describe("the key library across a restart", () => {
  it("reports every stored and removed key again from the signer's own database", async () => {
    const t = await setup();
    t.add();
    const other: ApiKey = { apiKey: "ak-lib-2", secret: "sk-lib-2", passphrase: "pp-lib-2" };
    t.add({ nonce: "34".repeat(16) }, other);
    await t.library.tick();
    t.remove({ key_id: keyId(other.apiKey) });
    await t.library.tick();
    const before = new Map(t.store.status);
    // A new signer process, whose status writes before the restart were lost.
    const again = await setup({}, t.db);
    await again.library.start();
    expect(again.store.status).toEqual(before);
    expect(again.calls).toEqual([]);
  });
});

describe("a library key as a strategy's trade key", () => {
  const STRATEGY = "SmaStrike-001";

  /** The library with its trade keys, as main.ts wires them; `uses` is what the signer enabled. */
  async function withKeys() {
    const t = await setup();
    const uses = new Map<string, TradeKeyUse & { enabled: boolean }>();
    let atVenue = 0;
    const keys = new TradeKeys({
      db: t.db,
      masterKey: MASTER,
      venues: t.venues,
      egressIps: [EGRESS],
      store: t.store,
      alerts: { alert: (m) => t.alerts.push(m) },
      now: () => t.clock.now,
      uses: () => uses,
      ordersAtVenue: () => atVenue,
    });
    t.deps.tradeKeys = keys;
    t.add();
    await t.library.tick();
    const enable = async () => {
      const refusal = await keys.enableRefusal(STRATEGY, ID, SUBACCOUNT.uid, "demo");
      if (refusal === null) {
        uses.set(STRATEGY, { keyId: ID, env: "demo", uid: SUBACCOUNT.uid, enabled: true });
        await keys.use(STRATEGY, ID, "demo");
      }
      return refusal;
    };
    return { ...t, keys, uses, enable, setAtVenue: (n: number) => (atVenue = n) };
  }

  it("serves the strategy an enable names, and the console sees it bound", async () => {
    const t = await withKeys();
    expect(await t.enable()).toBeNull();
    expect(t.venues.has(STRATEGY)).toBe(true);
    expect(t.store.status.get(ID)?.bound).toEqual({ strategy: STRATEGY });
  });

  it.each([
    [
      "a key the library does not hold",
      { keyId: "0".repeat(64) },
      "the trade key is not in the library",
    ],
    [
      "a key of another subaccount",
      { uid: "448899" },
      "the trade key is not of the subaccount the enable names (uid)",
    ],
    ["a key of the other environment", { env: "live" as const }, "the trade key is a demo key"],
  ])("refuses an enable with %s", async (_, over, reason) => {
    const t = await withKeys();
    const ask = { keyId: ID, uid: SUBACCOUNT.uid, env: "demo" as const, ...over };
    expect(await t.keys.enableRefusal(STRATEGY, ask.keyId, ask.uid, ask.env)).toBe(reason);
    expect(t.venues.has(STRATEGY)).toBe(false);
  });

  it("refuses an enable when OKX no longer allows the key, asked at the enable", async () => {
    const t = await withKeys();
    t.venue.answer = { ...SUBACCOUNT, perm: "read_only,trade,withdraw" };
    expect(await t.enable()).toBe("the key can withdraw");
    expect(t.venues.has(STRATEGY)).toBe(false);
  });

  it("refuses a key that serves another enabled strategy", async () => {
    const t = await withKeys();
    await t.enable();
    expect(await t.keys.enableRefusal("Other-001", ID, SUBACCOUNT.uid, "demo")).toBe(
      `the trade key serves ${STRATEGY}`,
    );
  });

  it("is not removed while it serves a strategy, nor while orders it placed are at the venue", async () => {
    const t = await withKeys();
    await t.enable();
    t.remove();
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(`the key is the trade key of ${STRATEGY}: take it off first`);
    expect((await t.db.libraryEntries())[0]?.sealed).not.toBeNull();
    t.uses.set(STRATEGY, { ...t.uses.get(STRATEGY)!, enabled: false });
    await t.keys.takeOff(STRATEGY, ID);
    t.setAtVenue(1);
    t.remove({ nonce: "12".repeat(16) });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(
      `orders of ${STRATEGY} placed with the key are still at the venue`,
    );
    t.setAtVenue(0);
    t.remove({ nonce: "13".repeat(16) });
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("removed");
    expect(t.venues.get(STRATEGY)).toBeUndefined();
  });

  it("is asked about again each hour, and taken out of use when OKX no longer allows it", async () => {
    const t = await withKeys();
    await t.enable();
    await t.keys.tick();
    expect(t.venues.has(STRATEGY)).toBe(true);
    t.venue.answer = { ...SUBACCOUNT, ip: "" };
    t.clock.now = new Date(NOW.getTime() + 30 * 60_000);
    await t.keys.tick();
    expect(t.venues.has(STRATEGY)).toBe(true);
    t.clock.now = new Date(NOW.getTime() + 60 * 60_000);
    await t.keys.tick();
    expect(t.venues.has(STRATEGY)).toBe(false);
    expect(t.venues.restricted(STRATEGY)).toBe(true);
    expect(t.store.status.get(ID)).toMatchObject({
      state: "venue_refused",
      reason: "the key is not bound to an IP",
    });
    expect(t.alerts.at(-1)).toMatch("refused by the venue: the key is not bound to an IP");
  });
});
