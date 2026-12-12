import { demoKeys } from "./helpers/fakes.ts";
// Key bindings at the signer, wired as main.ts wires them: key request version 2, the key
// library, the bindings and the signer, over one item store, one signer database and a fake
// OKX that answers each key by its API key and records which key placed which order. Only the
// venue, the clock and Telegram are fakes.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { KeyBindings, START_RETRY_MS } from "../src/bindings.ts";
import { bodyHash, clientOrderId } from "../src/codec.ts";
import {
  keyId,
  libraryStatusProblems,
  manifestHash,
  type KeyBindingBody,
  type LibraryKeyAdd,
  type LibraryKeyRemove,
  type LibraryStatus,
  type Manifest,
} from "../src/contracts.ts";
import {
  envelopeHash,
  requestId,
  sealEnvelope,
  type ApiKey,
  type KeyRequestBody,
  type KeyRequestV2Body,
} from "../src/intake.ts";
import { KeyIntake } from "../src/keys.ts";
import { LibraryIntake } from "../src/library.ts";
import { VenueBook } from "../src/okx.ts";
import {
  keyName,
  type KeyRequestStore,
  type LibraryStatusStore,
  type StoredKeyRequest,
} from "../src/ports.ts";
import { shortCode } from "../src/shortcode.ts";
import type { Signer } from "../src/signer.ts";
import { DbVault } from "../src/vault.ts";
import { MANIFEST, order, passkey, rawHex, strategyKey, world } from "./helpers/world.ts";
import type { World } from "./helpers/world.ts";

const HOLD = 10_000;
const HOUR = 60 * 60 * 1000;
const MASTER = "11".repeat(32);
const EGRESS = "203.0.113.7";
const intake = generateKeyPairSync("ec", { namedCurve: "P-256" });
const INTAKE_SPKI = intake.publicKey.export({ format: "der", type: "spki" }).toString("base64");

const A: ApiKey = { apiKey: "ak-bind-a", secret: "sk-bind-a", passphrase: "pp-bind-a" };
const B: ApiKey = { apiKey: "ak-bind-b", secret: "sk-bind-b", passphrase: "pp-bind-b" };
const V2: ApiKey = { apiKey: "ak-bind-v2", secret: "sk-bind-v2", passphrase: "pp-bind-v2" };
const SECRETS = /ak-bind|sk-bind|pp-bind/;
const ID_A = keyId(A.apiKey);
const ID_B = keyId(B.apiKey);

/** A manifest with two trade slots, so one key can be offered to two. */
const TWO_TRADE: Manifest = {
  ...MANIFEST,
  keys: [...MANIFEST.keys, { slot: "alt-trade", venue: "okx", permission: "trade" }],
};

interface Account {
  perm: string;
  ip: string;
  uid: string;
  mainUid: string;
  label: string;
  type: string;
}
const SUB: Account = {
  perm: "read_only,trade",
  ip: EGRESS,
  uid: MANIFEST.subaccount_uid,
  mainUid: "448800",
  label: "sun-trade",
  type: "1",
};

/** OKX as the signer's keys meet it: each key's account, and every order with the key that sent it. */
class FakeOkx {
  /**
   * What OKX answers each API key: its account; an error code (a revoked key: every call
   * with it gets the code); or null: no answer at all (HTTP 503) to its account check.
   */
  accounts = new Map<string, Account | string | null>();
  orders = new Map<string, { key: string; live: boolean }>();
  placed: { key: string; clOrdId: string }[] = [];
  canceled: { key: string; clOrdId: string }[] = [];
  asked: string[] = [];
  /**
   * Whether another key of the same subaccount may query and cancel an order. Not verified
   * at OKX (the design's assumption 2): tests take both answers.
   */
  crossKey = true;
  /** Whether OKX answers "no such order" (51603) to a key asking about another key's order. */
  otherKeyAbsent = false;
  /** Whether a send is taken but never answered (the process stops while it waits). */
  hangPlace = false;

  readonly fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const key = (init?.headers as Record<string, string> | undefined)?.["OK-ACCESS-KEY"] ?? "";
    const ok = (data: unknown[]) => new Response(JSON.stringify({ code: "0", msg: "", data }));
    const code = (c: string) => new Response(JSON.stringify({ code: c, msg: "", data: [] }));
    const a = this.accounts.get(key);
    if (u.pathname === "/api/v5/account/config") {
      this.asked.push(key);
      if (a === null) return new Response("", { status: 503 });
      return typeof a === "string" ? code(a) : ok([a]);
    }
    if (typeof a === "string") return code(a);
    const other = (o: { key: string } | undefined) => o !== undefined && o.key !== key;
    if (u.pathname === "/api/v5/trade/order" && init?.method === "POST") {
      const body = JSON.parse(init.body as string) as { clOrdId: string };
      this.orders.set(body.clOrdId, { key, live: true });
      this.placed.push({ key, clOrdId: body.clOrdId });
      if (this.hangPlace) return new Promise<Response>(() => {});
      return ok([{ ordId: String(this.placed.length), sCode: "0", sMsg: "" }]);
    }
    if (u.pathname === "/api/v5/trade/order") {
      const o = this.orders.get(u.searchParams.get("clOrdId") ?? "");
      if (other(o) && this.otherKeyAbsent) return code("51603");
      if (other(o) && !this.crossKey) return code("50000");
      if (o === undefined) return new Response(JSON.stringify({ code: "51603", data: [] }));
      return ok([{ ordId: "1", state: o.live ? "live" : "canceled", accFillSz: "0", avgPx: "" }]);
    }
    if (u.pathname === "/api/v5/trade/cancel-order") {
      const body = JSON.parse(init?.body as string) as { clOrdId: string };
      const o = this.orders.get(body.clOrdId);
      if (other(o) && !this.crossKey) return code("50000");
      this.canceled.push({ key, clOrdId: body.clOrdId });
      if (o !== undefined) o.live = false;
      return ok([{ sCode: "0" }]);
    }
    if (u.pathname === "/api/v5/public/mark-price") return ok([{ markPx: "0.016" }]);
    if (u.pathname === "/api/v5/public/instruments") {
      return ok([{ ctVal: "0.01", ctMult: "1", expTime: "" }]);
    }
    throw new Error(`unexpected ${u.pathname}`);
  }) as typeof fetch;
}

/** The item store's key requests as RLS shows them to the signer, and the status it writes. */
class Requests implements KeyRequestStore, LibraryStatusStore {
  rows: StoredKeyRequest[] = [];
  status = new Map<string, LibraryStatus>();
  async keyRequests() {
    return [...this.rows];
  }
  async deleteKeyRequest(pos: number) {
    this.rows = this.rows.filter((r) => r.pos !== pos);
  }
  async publishLibraryStatus(s: LibraryStatus) {
    const problems = libraryStatusProblems(s);
    if (problems.length > 0) throw new Error(`not a library status: ${problems.join("; ")}`);
    this.status.set(s.key_id, structuredClone(s));
  }
}

let w: World;
let okx: FakeOkx;
let requests: Requests;
let venues: VenueBook;
let s: Signer;
let k: KeyIntake;
let l: LibraryIntake;
let b: KeyBindings;
let pos = 0;
let registrations = 0;
let enabled: Manifest | null = null;
/** The signer's configured egress IPs; null as when SIGNER_EGRESS_IPS is not set. */
let egressIps: string[] | null = [EGRESS];

/** The signer process and its intakes, as main.ts opens them; call again to restart. */
function open(): void {
  venues = new VenueBook(demoKeys({ demo: true, fetch: okx.fetch }));
  const alert = { alert: (m: string) => w.alerts.push(m) };
  // The signer first: each process has its own bot, which the intakes share.
  s = w.signer({
    venue: venues,
    strategies: new Map(),
    heldElsewhere: (id) => k.holds(id) || b.holds(id),
    tradeKeyHeld: (subaccount, slot) => venues.has(keyName(subaccount, slot)),
    tradeKeyPending: (strategy, slot) =>
      k.pendingFor(strategy, slot) || b.pendingFor(strategy, slot),
  });
  b = new KeyBindings({
    store: requests,
    db: w.db,
    masterKey: MASTER,
    venues,
    passkey: passkey.config,
    egressIps,
    liveManifest: (name) => s.manifest(name),
    envOf: (name) => s.registration(name)?.env ?? null,
    approved: () => w.db.approved(),
    registering: (name) => s.registering(name),
    ordersAtVenue: (name, slot) => s.ordersAtVenue(name, slot),
    record: (fields, also) => s.recordAll(fields, also),
    alerts: alert,
    now: () => w.clock.now,
    telegram: w.bot,
    holdMs: HOLD,
    recheckMs: HOUR,
    halted: () => s.halted,
  });
  k = new KeyIntake({
    store: requests,
    vault: new DbVault(w.db, MASTER, () => w.clock.now),
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    manifestOf: (name) => s.manifest(name),
    approved: () => w.db.approved(),
    registering: (name) => s.registering(name),
    alerts: alert,
    now: () => w.clock.now,
    telegram: w.bot,
    holdMs: 0,
    record: (fields, also) => s.record(fields, also),
    halted: () => s.halted,
    everBound: (name, slot) => b.everBound(name, slot),
  });
  l = new LibraryIntake({
    store: requests,
    db: w.db,
    masterKey: MASTER,
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    egressIps,
    alerts: alert,
    now: () => w.clock.now,
    telegram: w.bot,
    halted: () => s.halted,
    bindings: b,
  });
}

async function restart(): Promise<void> {
  open();
  await b.load();
  await k.start();
  await b.start();
  await s.start();
  await l.start();
}

async function tick(): Promise<void> {
  await k.tick();
  await l.tick();
  await b.tick();
  await s.tick();
}

const later = (ms: number) => {
  w.clock.now = new Date(w.clock.now.getTime() + ms);
};
const inTen = () =>
  new Date(w.clock.now.getTime() + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A human's passkey-signed enable of `manifest` for SmaStrike-001; applied in the next tick. */
function enable(manifest: Manifest = MANIFEST, env: "demo" | "live" = "demo"): string {
  const m =
    enabled === null || manifestHash(enabled) === manifestHash(manifest)
      ? manifest
      : { ...manifest, previous: manifestHash(enabled) };
  enabled = m;
  return register({ action: "enable", env, item_public_key: rawHex(strategyKey), manifest: m });
}

function disable(): string {
  return register({ action: "disable", manifest_hash: manifestHash(enabled ?? MANIFEST) });
}

function register(carried: Record<string, unknown>): string {
  registrations += 1;
  const body = {
    version: 2,
    type: "strategy_registration",
    strategy: "SmaStrike-001",
    ...carried,
    nonce: registrations.toString(16).padStart(32, "0"),
    expires_at: inTen(),
  };
  const id = bodyHash(body);
  w.store.addRegistration(id, body, passkey.approve(id));
  return id;
}

/** A human adds a trade key to the library, sealed to the signer. */
function addKey(key: ApiKey): string {
  const envelope = sealEnvelope(key, "signer", INTAKE_SPKI);
  const body: LibraryKeyAdd = {
    version: 1,
    type: "library_key",
    action: "add",
    venue: "okx",
    key_id: keyId(key.apiKey),
    recipient: "signer",
    envelope: envelopeHash(envelope),
    nonce: String(++pos).padStart(32, "0"),
    expires_at: inTen(),
  };
  return push("library", body, envelope);
}

function removeKey(key: ApiKey): string {
  const body: LibraryKeyRemove = {
    version: 1,
    type: "library_key",
    action: "remove",
    key_id: keyId(key.apiKey),
    recipient: "signer",
    nonce: String(++pos).padStart(32, "0"),
    expires_at: inTen(),
  };
  return push("library", body, null);
}

function push(role: string, body: object, envelope: unknown, signedId?: string): string {
  const id = bodyHash({ ...body });
  requests.rows.push({
    pos: ++pos,
    id,
    role,
    body,
    envelope,
    assertion: passkey.approve(signedId ?? id),
  });
  return id;
}

/**
 * A human binds slots to library keys: one row per slot, as the console delivers it. `rows`
 * names the slots whose rows reach the signer (its trade slots, unless a test says otherwise).
 */
function bind(
  keys: Record<string, string>,
  over: Partial<KeyBindingBody> = {},
  opts: { rows?: string[]; signedId?: string; manifest?: Manifest } = {},
): string {
  const manifest = opts.manifest ?? enabled ?? MANIFEST;
  const body: KeyBindingBody = {
    version: 1,
    type: "key_binding",
    strategy: manifest.id,
    subaccount: manifest.subaccount,
    subaccount_uid: manifest.subaccount_uid,
    manifest: manifestHash(manifest),
    keys,
    nonce: String(++pos).padStart(32, "0"),
    expires_at: inTen(),
    ...over,
  };
  const id = bodyHash({ ...body });
  const trade = new Set(manifest.keys.filter((x) => x.permission === "trade").map((x) => x.slot));
  for (const slot of opts.rows ?? Object.keys(keys).filter((x) => trade.has(x))) {
    requests.rows.push({
      pos: ++pos,
      id,
      role: slot,
      body,
      envelope: null,
      assertion: passkey.approve(opts.signedId ?? id),
    });
  }
  return id;
}

/** A human enters a trade key for main-trade by key request version 2. */
function enterV2(key: ApiKey): string {
  const envelope = sealEnvelope(key, "signer", INTAKE_SPKI);
  const body: KeyRequestV2Body = {
    version: 2,
    type: "key_request",
    strategy: "SmaStrike-001",
    subaccount: "sma",
    manifest: manifestHash(enabled ?? MANIFEST),
    nonce: String(++pos).padStart(32, "0"),
    expires_at: inTen(),
    envelopes: { "main-trade": envelopeHash(envelope) },
  };
  const id = requestId(body as unknown as KeyRequestBody);
  requests.rows.push({
    pos: ++pos,
    id,
    role: "main-trade",
    body,
    envelope,
    assertion: passkey.approve(id),
  });
  return id;
}

/** The binding's hold ran its course. */
async function afterHold(): Promise<void> {
  await tick();
  later(HOLD);
  await tick();
}

/** Every decision the signer recorded about a key request or binding: status, slot, detail. */
const decisions = (id: string) =>
  w.store.receiptRows
    .map((r) => r.body)
    .filter((x) => x.key_request === id)
    .map((x) => [x.status, x.slot, x.detail]);

/**
 * The API key a new order of `slot` goes out with, or why the signer rejected it. Unless `keep`,
 * the order is then canceled at the venue and the signer sees it done, so no order is left there.
 */
async function orderWith(slot = "main-trade", keep = false): Promise<string> {
  const id = w.submit({ kind: "open", order: order() }, { slot, expires_at: inTen() });
  w.approve(id);
  await tick();
  const placed = okx.placed.find((p) => p.clOrdId === clientOrderId(id));
  if (placed === undefined) {
    const last = w.store.receiptRows.filter((r) => r.body.item === id).at(-1)?.body;
    return `${last?.status ?? "nothing"}: ${last?.detail ?? ""}`;
  }
  if (!keep) {
    const o = okx.orders.get(clientOrderId(id));
    if (o !== undefined) o.live = false;
    await tick();
  }
  return placed.key;
}

const NO_KEY = "rejected: no trade key for slot main-trade yet";

/** Whether the binding's message with the buttons went out: verified and in its hold. */
async function inHold(id: string): Promise<boolean> {
  await w.bot.idle();
  return w.telegram.sent().some((t) => t.startsWith(`绑定交易密钥 ${shortCode(id)}\n`));
}

beforeEach(async () => {
  w = await world();
  okx = new FakeOkx();
  okx.accounts.set(A.apiKey, { ...SUB, label: "sun-a" });
  okx.accounts.set(B.apiKey, { ...SUB, label: "sun-b" });
  okx.accounts.set(V2.apiKey, { ...SUB });
  requests = new Requests();
  pos = 0;
  registrations = 0;
  enabled = null;
  egressIps = [EGRESS];
  await restart();
});

/** SmaStrike-001 enabled with key A in the library. */
async function enabledWithA(manifest: Manifest = MANIFEST): Promise<void> {
  enable(manifest);
  addKey(A);
  await tick();
  expect(requests.status.get(ID_A)?.state).toBe("stored");
}

describe("a trade slot bound to a library key", () => {
  it("bound to no IP while the signer's egress IPs are not configured, sends the slot's orders", async () => {
    egressIps = null;
    await restart();
    okx.accounts.set(A.apiKey, { ...SUB, label: "sun-a", ip: "" });
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await tick();
    later(HOLD);
    await tick();
    expect(await orderWith()).toBe(A.apiKey);
    // The hourly re-check keeps it in use.
    later(HOUR);
    await tick();
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("sends the slot's orders with the library key after the hold, and refuses them before", async () => {
    await enabledWithA();
    expect(await orderWith()).toBe(NO_KEY);
    const asked = okx.asked.length;
    const id = bind({ "main-trade": ID_A });
    await tick();
    expect(await inHold(id)).toBe(true);
    // Nothing is opened or asked of the venue during the hold.
    expect(okx.asked.length).toBe(asked);
    later(HOLD);
    await tick();
    expect(decisions(id)).toEqual([
      ["held", "main-trade", undefined],
      ["applied", "main-trade", `trade key ${ID_A.slice(0, 12)} bound to main-trade`],
    ]);
    expect(await orderWith()).toBe(A.apiKey);
    expect(requests.status.get(ID_A)?.bound).toEqual({
      strategy: "SmaStrike-001",
      slot: "main-trade",
    });
    expect(requests.rows).toEqual([]);
    expect(JSON.stringify(w.store.receiptRows)).not.toMatch(SECRETS);
    expect(w.telegram.sent().join("\n")).not.toMatch(SECRETS);
  });

  it("shows the human the strategy, slot, fingerprint, UID and OKX note during the hold", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A });
    await tick();
    await w.bot.idle();
    const shown = w.telegram.sent().find((t) => t.startsWith(`绑定交易密钥 ${shortCode(id)}`));
    expect(shown).toBe(
      [
        `绑定交易密钥 ${shortCode(id)}`,
        "策略 SmaStrike-001 · 子账户 sma（UID 448801）",
        `密钥槽 main-trade：指纹 ${ID_A.slice(0, 12)} · UID 448801 · OKX 备注 sun-a`,
        "已验证。10 秒后生效，可撤销或立即生效。",
      ].join("\n"),
    );
  });

  it("is undone in the hold: the slot stays without a key and the binding cannot be replayed", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A });
    const row = requests.rows.find((r) => r.id === id) as StoredKeyRequest;
    await tick();
    await w.tap("undo", id);
    await tick();
    expect(decisions(id).map((d) => d[0])).toEqual(["held", "undone"]);
    expect(await orderWith()).toBe(NO_KEY);
    requests.rows.push({ ...row, pos: ++pos });
    await tick();
    expect(decisions(id).map((d) => [d[0], d[2]])).toEqual([
      ["held", undefined],
      ["undone", undefined],
      ["refused", "request already used"],
    ]);
    expect(await orderWith()).toBe(NO_KEY);
  });

  it("place now applies it at once", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A });
    await tick();
    await w.tap("now", id);
    await tick();
    expect(decisions(id).map((d) => d[0])).toEqual(["held", "applied"]);
    expect(await orderWith()).toBe(A.apiKey);
  });
});

describe("a binding the signer refuses leaves the slot as it was", () => {
  /** Key A bound to main-trade; then `attempt` tries to change it, and A still places orders. */
  async function boundToA(): Promise<void> {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    expect(await orderWith()).toBe(A.apiKey);
  }

  it("to a demo key for a strategy enabled for live, refused once the hold ends", async () => {
    enable(MANIFEST, "live");
    addKey(A);
    await tick();
    expect(requests.status.get(ID_A)?.reported?.env).toBe("demo");
    const id = bind({ "main-trade": ID_A });
    await afterHold();
    expect(decisions(id).map((d) => [d[0], d[2]])).toEqual([
      ["held", undefined],
      [
        "refused",
        `trade key ${ID_A.slice(0, 12)} refused: the key is a demo key, SmaStrike-001 trades live`,
      ],
    ]);
    expect(requests.status.get(ID_A)?.bound).toBeNull();
  });

  it("to a key whose venue-reported account is another uid, refused once the hold ends", async () => {
    await boundToA();
    okx.accounts.set(B.apiKey, { ...SUB, uid: "448899" });
    addKey(B);
    await tick();
    const id = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(id).map((d) => [d[0], d[2]])).toEqual([
      ["held", undefined],
      [
        "refused",
        `trade key ${ID_B.slice(0, 12)} refused: the key is not of the manifest's subaccount (uid)`,
      ],
    ]);
    expect(await orderWith()).toBe(A.apiKey);
  });

  it.each([
    [
      "a key not in the library",
      () => bind({ "main-trade": ID_B }),
      `key ${ID_B.slice(0, 12)} is not in the library`,
    ],
    [
      "a wrong manifest hash",
      () => bind({ "main-trade": ID_A }, { manifest: "ef".repeat(32) }),
      "manifest: not the approved manifest",
    ],
    [
      "another uid than the manifest's",
      () => bind({ "main-trade": ID_A }, { subaccount_uid: "448899" }),
      "subaccount_uid: not the manifest's",
    ],
    [
      "a bad passkey",
      () => bind({ "main-trade": ID_A }, {}, { signedId: "cd".repeat(32) }),
      "passkey did not verify",
    ],
    [
      "an expired one",
      () => bind({ "main-trade": ID_A }, { expires_at: "2026-12-08T08:59:59Z" }),
      "expired",
    ],
    [
      "one that expires more than 15 minutes ahead (held back by the console)",
      () => bind({ "main-trade": ID_A }, { expires_at: "2026-12-08T10:00:00Z" }),
      "expires too late",
    ],
  ])("naming %s", async (_, attempt, reason) => {
    await boundToA();
    const before = requests.status.get(ID_A);
    const id = attempt();
    await afterHold();
    expect(decisions(id).at(-1)?.slice(0, 1)).toEqual(["refused"]);
    expect(decisions(id).map((d) => d[0])).not.toContain("held");
    expect(decisions(id).at(-1)?.[2]).toBe(reason);
    expect(await inHold(id)).toBe(false);
    expect(requests.rows).toEqual([]);
    expect(await orderWith()).toBe(A.apiKey);
    expect(requests.status.get(ID_A)?.bound).toEqual(before?.bound);
  });

  it("replayed after it applied: taken away with an alert, no receipt says it was refused", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A });
    const row = requests.rows.find((r) => r.id === id) as StoredKeyRequest;
    await afterHold();
    requests.rows.push({ ...row, pos: ++pos });
    await tick();
    expect(decisions(id).map((d) => d[0])).toEqual(["held", "applied"]);
    expect(requests.rows).toEqual([]);
    expect(w.alerts.at(-1)).toMatch(
      `key binding ${id.slice(0, 12)}: delivered again after it applied`,
    );
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("replayed after it was refused, still refused", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_B });
    const row = requests.rows.find((r) => r.id === id) as StoredKeyRequest;
    await afterHold();
    requests.rows.push({ ...row, pos: ++pos });
    await tick();
    expect(decisions(id).map((d) => d[2])).toEqual([
      `key ${ID_B.slice(0, 12)} is not in the library`,
      "request already used",
    ]);
  });

  it("to a key that already fills another slot, or one key for two slots", async () => {
    await enabledWithA(TWO_TRADE);
    bind({ "main-trade": ID_A });
    await afterHold();
    const elsewhere = bind({ "alt-trade": ID_A });
    await afterHold();
    expect(decisions(elsewhere).at(-1)).toEqual([
      "refused",
      "alt-trade",
      `key ${ID_A.slice(0, 12)} fills SmaStrike-001/main-trade`,
    ]);
    const twice = bind({ "main-trade": ID_A, "alt-trade": ID_A });
    await afterHold();
    expect(decisions(twice).map((d) => d[2])).toEqual([
      "keys: one key in two slots",
      "keys: one key in two slots",
    ]);
    expect(await orderWith("alt-trade")).toBe("rejected: no trade key for slot alt-trade yet");
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("for a strategy that is not enabled here", async () => {
    addKey(A);
    await tick();
    const id = bind({ "main-trade": ID_A }, {}, { manifest: MANIFEST });
    await afterHold();
    expect(decisions(id)).toEqual([
      ["refused", "main-trade", "SmaStrike-001 has no approved manifest here"],
    ]);
  });
});

describe("a binding row for a read slot sent to the signer", () => {
  it("is ignored with an alert and does not use the binding up: its trade slot is still bound", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A, "main-read": ID_B }, {}, { rows: ["main-read"] });
    const readRow = requests.rows.find((r) => r.id === id) as StoredKeyRequest;
    await afterHold();
    expect(decisions(id)).toEqual([]);
    expect(requests.rows).toEqual([]);
    expect(w.alerts.join("\n")).toMatch(
      `key binding ${id.slice(0, 12)}: slot main-read of SmaStrike-001 is a read slot, the supervisor's; its row here is ignored`,
    );
    expect(await orderWith()).toBe(NO_KEY);
    // The same signed binding's trade row, delivered now, still decides.
    requests.rows.push({ ...readRow, pos: ++pos, role: "main-trade" });
    await afterHold();
    expect(decisions(id).map((d) => [d[0], d[1]])).toEqual([
      ["held", "main-trade"],
      ["applied", "main-trade"],
    ]);
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("next to the trade slot's row, leaves only the trade slot to decide", async () => {
    await enabledWithA();
    const id = bind(
      { "main-trade": ID_A, "main-read": ID_B },
      {},
      { rows: ["main-trade", "main-read"] },
    );
    await afterHold();
    expect(decisions(id).map((d) => [d[0], d[1]])).toEqual([
      ["held", "main-trade"],
      ["applied", "main-trade"],
    ]);
    expect(await orderWith()).toBe(A.apiKey);
  });
});

describe("a binding while an order is at the venue", () => {
  it("is refused for another key, since the order is queried and canceled with the key that placed it", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    expect(await orderWith("main-trade", true)).toBe(A.apiKey);
    addKey(B);
    await tick();
    const other = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(other).at(-1)?.[2]).toBe(
      "an order of SmaStrike-001 is at the venue: slot main-trade keeps its key until none is",
    );
    // The same key again is not a change of key.
    const same = bind({ "main-trade": ID_A });
    await afterHold();
    expect(decisions(same).at(-1)?.[0]).toBe("applied");
    // Once the order is done, the slot may take another key.
    for (const o of okx.orders.values()) o.live = false;
    await tick();
    const now = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(now).at(-1)?.[0]).toBe("applied");
    expect(await orderWith()).toBe(B.apiKey);
    expect(requests.status.get(ID_A)?.bound).toBeNull();
  });
});

describe("removing a bound key", () => {
  it("is refused while its strategy is enabled; once it is off, it ends the binding and the slot waits", async () => {
    await enabledWithA();
    const binding = bind({ "main-trade": ID_A });
    await afterHold();
    removeKey(A);
    await tick();
    expect(requests.status.get(ID_A)?.state).toBe("stored");
    expect(w.alerts.join("\n")).toMatch(
      "refused: the key fills SmaStrike-001/main-trade of an enabled strategy",
    );
    expect(await orderWith()).toBe(A.apiKey);
    disable();
    await tick();
    removeKey(A);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({ state: "removed", bound: null });
    expect(decisions(binding).at(-1)).toEqual([
      "undone",
      "main-trade",
      "unbound: the key was removed from the library",
    ]);
    enable();
    await tick();
    expect(await orderWith()).toBe(NO_KEY);
  });
});

describe("a bound key the venue no longer allows", () => {
  it("is taken out of use at the next re-check: orders are refused and the binding ends", async () => {
    await enabledWithA();
    const binding = bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, { ...SUB, perm: "read_only,trade,withdraw" });
    later(HOUR / 2);
    await tick();
    expect(await orderWith()).toBe(A.apiKey);
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "venue_refused",
      reason: "the key can withdraw",
      bound: null,
    });
    expect(decisions(binding).at(-1)).toEqual([
      "undone",
      "main-trade",
      "unbound: the venue refused the key: the key can withdraw",
    ]);
    expect(await orderWith()).toBe(NO_KEY);
    await w.bot.idle();
    expect(w.telegram.sent().join("\n")).toMatch("密钥槽 SmaStrike-001/main-trade 已解除绑定");
  });

  it.each([
    [
      "is bound to another IP",
      { ip: "198.51.100.9" },
      "the key's bound IPs are not the signer's egress IPs",
    ],
    ["moved to another account", { uid: "448899" }, "the key's account (uid) changed"],
    ["is a main account's", { uid: "448800" }, "the key is a main account's key"],
    ["lost its trade permission", { perm: "read_only" }, "the key cannot trade"],
  ])("also when it %s", async (_, change, reason) => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, { ...SUB, ...change });
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({ state: "venue_refused", reason });
    expect(await orderWith()).toBe(NO_KEY);
  });

  it("is used again only through a new binding, not by fixing it at OKX or adding it again", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, { ...SUB, perm: "read_only,trade,withdraw" });
    later(HOUR);
    await tick();
    okx.accounts.set(A.apiKey, { ...SUB });
    later(HOUR);
    await tick();
    addKey(A);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({ state: "stored", bound: null });
    expect(await orderWith()).toBe(NO_KEY);
    bind({ "main-trade": ID_A });
    await afterHold();
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("stays in use when OKX does not answer, and the status says the check could not tell", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, null);
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "stored",
      reason: "OKX did not answer the last re-check",
      checked_at: w.clock.now.toISOString().replace(/\.\d{3}Z$/, "Z"),
      bound: { strategy: "SmaStrike-001", slot: "main-trade" },
    });
    okx.accounts.set(A.apiKey, { ...SUB });
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("stays in use when OKX answers with a code that does not say the key is unusable", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    // 50011: rate limit reached.
    okx.accounts.set(A.apiKey, "50011");
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "stored",
      reason: "OKX did not answer the last re-check",
    });
    okx.accounts.set(A.apiKey, { ...SUB });
    expect(await orderWith()).toBe(A.apiKey);
  });

  it.each([
    ["50111", "OKX does not know the key"],
    ["50119", "OKX says the key does not exist"],
    ["50110", "the key's IP whitelist does not admit this machine"],
    ["50100", "OKX froze the key"],
  ])(
    "is refused when OKX answers %s: revoking it at OKX takes it out of use",
    async (code, reason) => {
      await enabledWithA();
      bind({ "main-trade": ID_A });
      await afterHold();
      okx.accounts.set(A.apiKey, code);
      later(HOUR);
      await tick();
      expect(requests.status.get(ID_A)).toMatchObject({
        state: "venue_refused",
        reason,
        bound: null,
      });
      okx.accounts.set(A.apiKey, { ...SUB });
      expect(await orderWith()).toBe(NO_KEY);
    },
  );
});

describe("a refused trade key whose order is at the venue", () => {
  const NAME = keyName("sma", "main-trade");

  /** Key A bound to main-trade, with one order of it working at the venue; its id. */
  async function workingWithA(): Promise<{ working: string; binding: string }> {
    await enabledWithA();
    const binding = bind({ "main-trade": ID_A });
    await afterHold();
    const working = w.submit(
      { kind: "open", order: order() },
      { slot: "main-trade", expires_at: inTen() },
    );
    w.approve(working);
    await tick();
    expect(okx.placed.at(-1)).toEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
    return { working, binding };
  }

  /** The strategy's cancel of `parent`, as it would send it. */
  const cancel = (parent: string) =>
    w.submit({ kind: "cancel", parent }, { slot: "main-trade", expires_at: inTen() });

  it("places nothing more, still cancels its order, and is dropped once none is left", async () => {
    const { working, binding } = await workingWithA();
    okx.accounts.set(A.apiKey, { ...SUB, ip: `${EGRESS},198.51.100.9` });
    later(HOUR);
    await tick();
    // At once: the binding ends, the status says so, a human is told.
    const reason = "the key's bound IPs are not the signer's egress IPs";
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "venue_refused",
      reason,
      bound: null,
    });
    expect(decisions(binding).at(-1)?.[2]).toBe(`unbound: the venue refused the key: ${reason}`);
    expect(w.alerts.join("\n")).toMatch(`library key ${ID_A.slice(0, 12)} refused by the venue`);
    const placed = okx.placed.length;
    expect(await orderWith("main-trade", true)).toBe(NO_KEY);
    expect(okx.placed.length).toBe(placed);
    // Neither removed nor replaced while it is the one key known to reach its order.
    removeKey(A);
    await tick();
    expect(w.alerts.join("\n")).toMatch(
      "refused: the key still queries and cancels orders of SmaStrike-001/main-trade at the venue",
    );
    addKey(B);
    await tick();
    const early = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(early).at(-1)?.[2]).toBe(
      "an order of SmaStrike-001 is at the venue: slot main-trade keeps its key until none is",
    );
    // The strategy's cancel goes out with it.
    cancel(working);
    await tick();
    expect(okx.canceled).toContainEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(0);
    await tick();
    expect(venues.restricted(NAME)).toBe(false);
    expect(w.alerts.join("\n")).toMatch(
      "no order of it is at the venue any more; it is out of use",
    );
    // Then another key, by a new signed binding.
    const next = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(next).at(-1)?.[0]).toBe("applied");
    expect(await orderWith()).toBe(B.apiKey);
  });

  it("is still used by the take-off to cancel its order", async () => {
    const { working } = await workingWithA();
    okx.accounts.set(A.apiKey, { ...SUB, perm: "read_only,trade,withdraw" });
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)?.state).toBe("venue_refused");
    disable();
    await tick();
    expect(okx.canceled).toContainEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
    await tick();
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(0);
    expect(venues.restricted(NAME)).toBe(false);
  });

  it("at a restart, a bound key OKX now refuses is kept to cancel the order it placed", async () => {
    const { working } = await workingWithA();
    okx.accounts.set(A.apiKey, { ...SUB, uid: "448899" });
    await restart();
    expect(venues.has(NAME)).toBe(false);
    expect(venues.restricted(NAME)).toBe(true);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "venue_refused",
      reason: "the key's account (uid) changed",
    });
    expect(await orderWith("main-trade", true)).toBe(NO_KEY);
    disable();
    await tick();
    expect(okx.canceled).toContainEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
  });

  /** A revoked at OKX, its order still working; B then bound in its place. */
  async function revokedThenB(): Promise<{ working: string; next: string }> {
    const { working } = await workingWithA();
    okx.accounts.set(A.apiKey, "50111");
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "venue_refused",
      reason: "OKX does not know the key",
    });
    addKey(B);
    await tick();
    const next = bind({ "main-trade": ID_B });
    await tick();
    await w.bot.idle();
    expect(w.telegram.sent().join("\n")).toMatch(
      `交易所上有 1 笔订单是用旧密钥 ${ID_A.slice(0, 12)} 下的，将改用新密钥查询和撤销（OKX 是否允许尚未验证）`,
    );
    later(HOLD);
    await tick();
    expect(decisions(next).at(-1)?.[0]).toBe("applied");
    return { working, next };
  }

  it("revoked at OKX, lets another key take the slot by a new binding, and its order with it", async () => {
    const { working } = await revokedThenB();
    disable();
    await tick();
    expect(okx.canceled).toContainEqual({ key: B.apiKey, clOrdId: clientOrderId(working) });
    await tick();
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(0);
  });

  it("revoked at OKX, its order stays at the venue with an alert when the new key cannot reach it", async () => {
    okx.crossKey = false;
    const { working } = await revokedThenB();
    for (let i = 0; i < 3; i += 1) await tick();
    expect(w.alerts.join("\n")).toMatch(
      `order ${working.slice(0, 12)} of SmaStrike-001: the venue has not answered about it 3 times`,
    );
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(1);
  });

  /** A's egress IP is not admitted for a while (50110): A is refused, its order still out. */
  async function ipFlipped(): Promise<{ working: string }> {
    const { working } = await workingWithA();
    okx.accounts.set(A.apiKey, "50110");
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({
      state: "venue_refused",
      reason: "the key's IP whitelist does not admit this machine",
    });
    // The IP comes back.
    okx.accounts.set(A.apiKey, { ...SUB });
    addKey(B);
    await tick();
    return { working };
  }

  it("a key OKX refused only for a while is asked again when a swap would replace it: the swap is refused", async () => {
    const { working } = await ipFlipped();
    const next = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(next).at(-1)).toEqual([
      "refused",
      "main-trade",
      "refused: an order of SmaStrike-001 is at the venue: slot main-trade keeps its key until none is",
    ]);
    // A, the key known to reach the order, still cancels it; it never places again.
    expect(requests.status.get(ID_A)?.reason).toBe(
      "refused earlier (the key's IP whitelist does not admit this machine); OKX answers for it again",
    );
    expect(await orderWith("main-trade", true)).toBe(NO_KEY);
    disable();
    await tick();
    expect(okx.canceled).toContainEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
  });

  it("a key OKX answers for again at the next re-check is no longer taken for dead", async () => {
    await ipFlipped();
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)).toMatchObject({ state: "venue_refused", bound: null });
    expect(requests.status.get(ID_A)?.reason).toMatch("OKX answers for it again");
    const next = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(next).at(-1)?.[2]).toBe(
      "an order of SmaStrike-001 is at the venue: slot main-trade keeps its key until none is",
    );
    expect(await inHold(next)).toBe(false);
    // Kept out of use all along: only a new binding of A puts it back.
    expect(await orderWith("main-trade", true)).toBe(NO_KEY);
  });

  it("a key revived and then revoked at OKX is dead again: a new binding of another key applies", async () => {
    await ipFlipped();
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)?.reason).toMatch("OKX answers for it again");
    okx.accounts.set(A.apiKey, "50111");
    later(HOUR);
    await tick();
    expect(requests.status.get(ID_A)?.reason).toBe("OKX does not know the key");
    const next = bind({ "main-trade": ID_B });
    await tick();
    expect(await inHold(next)).toBe(true);
    later(HOLD);
    await tick();
    expect(decisions(next).at(-1)?.[0]).toBe("applied");
  });

  it("a second swap waits while the slot still keeps an earlier key beside its own", async () => {
    await revokedThenB();
    const C: ApiKey = { apiKey: "ak-bind-c", secret: "sk-bind-c", passphrase: "pp-bind-c" };
    okx.accounts.set(C.apiKey, { ...SUB });
    addKey(C);
    await tick();
    okx.accounts.set(B.apiKey, "50111");
    later(HOUR);
    await tick();
    const third = bind({ "main-trade": keyId(C.apiKey) });
    await afterHold();
    expect(decisions(third).at(-1)?.[2]).toBe(
      `slot main-trade still keeps key ${ID_A.slice(0, 12)} for orders it placed: no other key until none is at the venue`,
    );
  });

  it("dead at the swap, the old key stays beside the new one, and answers for its order if it comes back", async () => {
    okx.crossKey = false;
    const { working } = await revokedThenB();
    expect(venues.hasBeside(NAME)).toBe(true);
    // A answers again: the order it placed is reached through it, though B cannot reach it.
    okx.accounts.set(A.apiKey, { ...SUB });
    disable();
    await tick();
    expect(okx.canceled).toContainEqual({ key: A.apiKey, clOrdId: clientOrderId(working) });
    await tick();
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(0);
    await tick();
    expect(venues.hasBeside(NAME)).toBe(false);
  });
});

describe("an order the old key was sending when a dead-key swap replaced it", () => {
  it("is not sent again when the new key says absent and the old one cannot answer, also after a restart", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    // The process stops while A's send waits for its answer: the order is out, its row says
    // it is being sent.
    okx.hangPlace = true;
    const sending = w.submit(
      { kind: "open", order: order() },
      { slot: "main-trade", expires_at: inTen() },
    );
    w.approve(sending);
    void tick();
    while (!okx.placed.some((p) => p.clOrdId === clientOrderId(sending))) {
      await new Promise((r) => setImmediate(r));
    }
    okx.hangPlace = false;
    // Meanwhile A is revoked, and B takes the slot by a new binding.
    okx.accounts.set(A.apiKey, "50111");
    later(HOUR);
    await b.tick();
    addKey(B);
    await l.tick();
    const next = bind({ "main-trade": ID_B });
    await b.tick();
    later(HOLD);
    await b.tick();
    expect(decisions(next).at(-1)?.[0]).toBe("applied");
    // B cannot see A's order (51603); A cannot answer.
    okx.otherKeyAbsent = true;
    const placed = okx.placed.length;
    await restart();
    for (let i = 0; i < 4; i += 1) await tick();
    expect(okx.placed.length).toBe(placed);
    expect(s.ordersAtVenue("SmaStrike-001")).toBe(1);
    expect(w.alerts.join("\n")).toMatch(
      `order ${sending.slice(0, 12)} of SmaStrike-001: the venue has not answered about it 3 times`,
    );
  });
});

describe("a late row of a binding the signer applied", () => {
  it("is taken away without a refused receipt, also after a newer binding replaced it", async () => {
    await enabledWithA();
    const first = bind({ "main-trade": ID_A });
    const row = requests.rows.find((r) => r.id === first) as StoredKeyRequest;
    await afterHold();
    addKey(B);
    await tick();
    const second = bind({ "main-trade": ID_B });
    await afterHold();
    expect(decisions(second).at(-1)?.[0]).toBe("applied");
    requests.rows.push({ ...row, pos: ++pos });
    await tick();
    expect(decisions(first).map((d) => d[0])).toEqual(["held", "applied"]);
    expect(requests.rows).toEqual([]);
    expect(w.alerts.at(-1)).toMatch(
      `key binding ${first.slice(0, 12)}: delivered again after it applied`,
    );
    expect(await orderWith()).toBe(B.apiKey);
  });
});

describe("a new manifest version that renames the subaccount (same uid)", () => {
  it("moves the bound key to the new name and leaves none in use under the old one", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    enable({ ...MANIFEST, subaccount: "sma2" });
    await tick();
    await tick();
    expect(venues.has(keyName("sma", "main-trade"))).toBe(false);
    expect(venues.has(keyName("sma2", "main-trade"))).toBe(true);
  });
});

describe("a restart at which OKX does not answer about a bound key", () => {
  it("asks again soon, with a growing pause, and puts the key in use once OKX answers", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, null);
    await restart();
    await tick();
    expect(await orderWith()).toBe(NO_KEY);
    const asked = () => okx.asked.filter((x) => x === A.apiKey).length;
    const n = asked();
    later(START_RETRY_MS);
    await tick();
    expect(asked()).toBe(n + 1);
    // The pause doubled.
    later(START_RETRY_MS);
    await tick();
    expect(asked()).toBe(n + 1);
    okx.accounts.set(A.apiKey, { ...SUB });
    later(START_RETRY_MS);
    await tick();
    expect(asked()).toBe(n + 2);
    expect(await orderWith()).toBe(A.apiKey);
    expect(w.alerts.join("\n")).toMatch(
      `bound trade key ${ID_A.slice(0, 12)} for SmaStrike-001/main-trade enabled: OKX answered`,
    );
  });
});

describe("bindings across a restart", () => {
  it("are recovered: the bound slot's orders go out with the library key again", async () => {
    await enabledWithA();
    bind({ "main-trade": ID_A });
    await afterHold();
    await restart();
    await tick();
    expect(await orderWith()).toBe(A.apiKey);
  });

  it("a bound key OKX now reports in another uid is not put in use, and its binding ends", async () => {
    await enabledWithA();
    const binding = bind({ "main-trade": ID_A });
    await afterHold();
    okx.accounts.set(A.apiKey, { ...SUB, uid: "448899" });
    await restart();
    expect(venues.has(keyName("sma", "main-trade"))).toBe(false);
    expect(w.alerts.join("\n")).toMatch(
      `bound trade key ${ID_A.slice(0, 12)} for SmaStrike-001/main-trade not enabled`,
    );
    await tick();
    expect(decisions(binding).at(-1)?.[0]).toBe("undone");
    expect(await orderWith()).toBe(NO_KEY);
  });

  it("a binding in its hold is held again in full", async () => {
    await enabledWithA();
    const id = bind({ "main-trade": ID_A });
    await tick();
    later(HOLD / 2);
    await restart();
    await tick();
    later(HOLD / 2);
    await tick();
    expect(decisions(id).map((d) => d[0])).toEqual(["held", "held"]);
    later(HOLD / 2);
    await tick();
    expect(decisions(id).map((d) => d[0])).toEqual(["held", "held", "applied"]);
  });
});

describe("a new manifest version without the bound slot", () => {
  it("ends the binding with an unbind receipt", async () => {
    await enabledWithA(TWO_TRADE);
    const binding = bind({ "alt-trade": ID_A });
    await afterHold();
    expect(await orderWith("alt-trade")).toBe(A.apiKey);
    for (const o of okx.orders.values()) o.live = false;
    await tick();
    enable({ ...MANIFEST, limits: { ...MANIFEST.limits, max_size: "19" } });
    await tick();
    await tick();
    expect(decisions(binding).at(-1)).toEqual([
      "undone",
      "alt-trade",
      "unbound: the approved manifest no longer has the slot",
    ]);
    expect(requests.status.get(ID_A)?.bound).toBeNull();
  });
});

describe("a slot's key entered by key request version 2", () => {
  it("is replaced by a binding, and never used again, not after the binding ends nor a restart", async () => {
    enable();
    await tick();
    enterV2(V2);
    await tick();
    expect(await orderWith()).toBe(V2.apiKey);
    for (const o of okx.orders.values()) o.live = false;
    await tick();
    addKey(A);
    await tick();
    const id = bind({ "main-trade": ID_A });
    await tick();
    await w.bot.idle();
    expect(w.telegram.sent().join("\n")).toMatch("替换原录入的密钥");
    later(HOLD);
    await tick();
    expect(decisions(id).at(-1)?.[0]).toBe("applied");
    expect(await orderWith()).toBe(A.apiKey);
    const v2 = enterV2(V2);
    await tick();
    expect(decisions(v2).at(-1)).toEqual([
      "refused",
      "main-trade",
      "slot main-trade is bound to the key library: bind a library key to it instead",
    ]);
    for (const o of okx.orders.values()) o.live = false;
    await tick();
    okx.accounts.set(A.apiKey, { ...SUB, perm: "read_only,trade,withdraw" });
    later(HOUR);
    await tick();
    expect(await orderWith()).toBe(NO_KEY);
    await restart();
    await tick();
    expect(await orderWith()).toBe(NO_KEY);
  });
});
