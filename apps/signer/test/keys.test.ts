import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import {
  envelopeHash,
  openEnvelope,
  requestId,
  sealEnvelope,
  type ApiKey,
  type KeyRequestBody,
} from "../src/intake.ts";
import { KeyIntake } from "../src/keys.ts";
import type { KeyIntakeDeps } from "../src/keys.ts";
import { Bot } from "../src/telegram.ts";
import { FakeTelegram } from "./helpers/fakes.ts";
import { tradeKeyRefusal, VenueBook } from "../src/okx.ts";
import type { KeyRequestStore, StoredKeyRequest } from "../src/ports.ts";
import { DbVault } from "../src/vault.ts";
import { freshStateDb } from "./helpers/state.ts";
import { softPasskey } from "./helpers/passkey.ts";

const NOW = new Date("2026-12-08T09:00:00Z");
const KEY: ApiKey = { apiKey: "ak-1", secret: "sk-1", passphrase: "pp-1" };
const intake = generateKeyPairSync("ec", { namedCurve: "P-256" });
const INTAKE_SPKI = intake.publicKey.export({ format: "der", type: "spki" }).toString("base64");

class Store implements KeyRequestStore {
  rows: StoredKeyRequest[] = [];
  async keyRequests() {
    return [...this.rows];
  }
  async deleteKeyRequest(pos: number) {
    this.rows = this.rows.filter((r) => r.pos !== pos);
  }
}

async function setup(
  perm = "read_only,trade",
  ip = "203.0.113.7",
  over: Partial<KeyIntakeDeps> = {},
  clock = { now: NOW },
) {
  const passkey = softPasskey();
  const store = new Store();
  const alerts: string[] = [];
  const calls: string[] = [];
  const venues = new VenueBook({
    demo: true,
    fetch: (async (url: string) => {
      calls.push(new URL(url).pathname);
      const data = url.includes("account/config")
        ? [{ perm, ip }]
        : [{ ordId: "1", sCode: "0", sMsg: "" }];
      return new Response(JSON.stringify({ code: "0", msg: "", data }));
    }) as typeof fetch,
  });
  const db = await freshStateDb();
  const vault = new DbVault(db, "11".repeat(32), () => NOW);
  const keys = new KeyIntake({
    store,
    vault,
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    subaccountOf: (name) => (name === "SmaStrike-001" ? "sma" : undefined),
    alerts: { alert: (m) => alerts.push(m) },
    now: () => clock.now,
    // The hold has its own tests below; elsewhere a request is applied at once.
    holdMs: 0,
    ...over,
  });
  let pos = 0;
  const submit = (over: Partial<KeyRequestBody> = {}, envelopeKey: ApiKey = KEY) => {
    const envelope = sealEnvelope(envelopeKey, "signer", INTAKE_SPKI);
    const body: KeyRequestBody = {
      version: 1,
      type: "key_request",
      strategy: "SmaStrike-001",
      subaccount: "sma",
      nonce: "ab".repeat(16),
      expires_at: "2026-12-08T09:10:00Z",
      envelopes: { trade: envelopeHash(envelope) },
      ...over,
    };
    const id = requestId(body);
    const row = { pos: ++pos, id, role: "trade", body, envelope, assertion: passkey.approve(id) };
    store.rows.push(row);
    return row;
  };
  return { keys, store, vault, db, venues, alerts, calls, submit, passkey };
}

describe("key intake", () => {
  it("opens what the browser sealed, and nothing else", () => {
    const e = sealEnvelope(KEY, "signer", INTAKE_SPKI);
    expect(openEnvelope(e, intake.privateKey, "signer")).toEqual(KEY);
    expect(() => openEnvelope(e, intake.privateKey, "supervisor")).toThrow(
      "envelope is for signer",
    );
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    expect(() => openEnvelope(e, other, "signer")).toThrow(
      "Unsupported state or unable to authenticate data",
    );
    const ct = Buffer.from(e.ct, "base64");
    ct[0] = (ct[0] ?? 0) ^ 1;
    expect(() =>
      openEnvelope({ ...e, ct: ct.toString("base64") }, intake.privateKey, "signer"),
    ).toThrow("Unsupported state or unable to authenticate data");
  });

  it("stores an approved, safe trade key, encrypted, and routes its subaccount", async () => {
    const t = await setup();
    t.submit();
    await t.keys.tick();
    expect(t.store.rows).toEqual([]);
    expect(t.alerts[0]).toMatch(/stored and enabled for sma/);
    expect(await t.vault.get("sma")).toEqual(KEY);
    const rows = await t.db.db.execute(sql`SELECT * FROM vault_keys`);
    expect(JSON.stringify(rows)).not.toContain("sk-1");
    expect(t.venues.has("sma")).toBe(true);
    // A fresh signer re-checks and re-enables it from the vault.
    const again = new VenueBook({
      demo: true,
      fetch: (async () =>
        new Response(
          JSON.stringify({
            code: "0",
            msg: "",
            data: [{ perm: "read_only,trade", ip: "1.2.3.4" }],
          }),
        )) as typeof fetch,
    });
    const restarted = new KeyIntake({
      store: new Store(),
      vault: new DbVault(t.db, "11".repeat(32)),
      venues: again,
      intakeKey: intake.privateKey,
      passkey: t.passkey.config,
      subaccountOf: () => undefined,
      alerts: { alert: () => {} },
      now: () => NOW,
    });
    await restarted.start();
    expect(again.has("sma")).toBe(true);
  });

  it.each([
    ["read_only,trade,withdraw", "1.2.3.4", /can withdraw/],
    ["read_only", "1.2.3.4", /cannot trade/],
    ["read_only,trade", "", /not bound to an IP/],
  ])("refuses a key with perm %s ip '%s'", async (perm, ip, why) => {
    const t = await setup(perm, ip);
    t.submit();
    await t.keys.tick();
    expect(t.alerts[0]).toMatch(why);
    expect(await t.vault.get("sma")).toBeNull();
    expect(t.venues.has("sma")).toBe(false);
  });

  it("refuses expired, replayed, unregistered, unsigned and swapped requests", async () => {
    const t = await setup();
    t.submit({ expires_at: "2026-12-08T08:59:59Z" });
    t.submit({ subaccount: "other" });
    const forged = t.submit();
    forged.assertion = t.passkey.approve("cd".repeat(32));
    const swapped = t.submit();
    swapped.envelope = sealEnvelope({ ...KEY, apiKey: "attacker" }, "signer", INTAKE_SPKI);
    await t.keys.tick();
    expect(t.alerts).toEqual([
      expect.stringMatching(/expired/),
      expect.stringMatching(/not SmaStrike-001's registered subaccount/),
      expect.stringMatching(/passkey did not verify/),
      expect.stringMatching(/envelope does not match/),
    ]);
    const ok = t.submit();
    await t.keys.tick();
    t.store.rows.push(ok);
    await t.keys.tick();
    expect(t.alerts.at(-1)).toMatch(/already used/);
  });

  it("refuses an order for a subaccount with no key", async () => {
    const t = await setup();
    const r = await t.venues.place({
      clOrdId: "c",
      subaccount: "sma",
      instrument: "BTC-USD-261218-92000-P",
      side: "sell",
      size: "1",
      price: "0.01",
    });
    expect(r).toEqual({ kind: "refused", reason: "no trade key for sma" });
    expect(tradeKeyRefusal(null)).toMatch(/did not answer/);
  });
});

describe("shared key intake vector", () => {
  const v = JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/key_intake.json", import.meta.url), "utf8"),
  );
  it("hashes and opens every envelope as the other implementations do", async () => {
    const { intakeKeyFromBase64, checkRequest } = await import("../src/intake.ts");
    const { isKeyRequest } = await import("../src/schema.ts");
    expect(isKeyRequest(v.request)).toBe(true);
    expect(requestId(v.request.body)).toBe(v.request.id);
    for (const [role, recipient] of [
      ["trade", "signer"],
      ["read", "supervisor"],
    ] as const) {
      const e = v.request.envelopes[role];
      expect(checkRequest(v.request.id, v.request.body, role, e, NOW)).toEqual({ ok: true });
      const own = intakeKeyFromBase64(v.private_keys_pkcs8[recipient]);
      expect(openEnvelope(e, own, recipient)).toEqual(v.plaintext);
    }
  });
});

describe("a trade-key request is held like an approved item (B8)", () => {
  const HUMAN = { chat: -100200, user: 4242 };
  async function held() {
    const clock = { now: NOW };
    const telegram = new FakeTelegram();
    const bot = new Bot({
      transport: telegram.transport,
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => clock.now,
      log: () => {},
    });
    const t = await setup(
      "read_only,trade",
      "203.0.113.7",
      { holdMs: 10_000, telegram: bot },
      clock,
    );
    const press = async (kind: "u" | "p", id: string) => {
      telegram.press(`${kind}:${Buffer.from(id, "hex").toString("base64url")}`, HUMAN);
      await bot.poll();
    };
    return { ...t, clock, telegram, bot, press };
  }

  it("opens, checks and stores nothing until the hold ends, then stores it as before", async () => {
    const t = await held();
    const row = t.submit();
    await t.keys.tick();
    expect(await t.vault.fingerprints()).toEqual({});
    expect(t.calls).toEqual([]);
    expect(t.store.rows).toHaveLength(1);
    await t.bot.idle();
    const text = t.telegram.sent()[0] ?? "";
    expect(text).toMatch(/^交易密钥 \S{8}\n策略 SmaStrike-001 · 子账户 sma\n/);
    for (const secret of ["ak-1", "sk-1", "pp-1"]) expect(text).not.toContain(secret);
    t.clock.now = new Date(NOW.getTime() + 10_000);
    await t.keys.tick();
    expect(await t.vault.get("sma")).toEqual(KEY);
    expect(t.store.rows).toEqual([]);
    await t.bot.idle();
    expect(t.telegram.edits().at(-1)?.text).toMatch(
      /已生效：trade key .* stored and enabled for sma$/,
    );
    expect(row.id).toBeTruthy();
  });

  it("undone, leaves the vault untouched and the venue uncalled, and cannot be replayed", async () => {
    const t = await held();
    const row = t.submit();
    await t.keys.tick();
    await t.press("u", row.id);
    await t.keys.tick();
    expect(t.store.rows).toEqual([]);
    t.clock.now = new Date(NOW.getTime() + 10_000);
    await t.keys.tick();
    expect(await t.vault.fingerprints()).toEqual({});
    expect(t.calls).toEqual([]);
    t.store.rows.push(row);
    await t.keys.tick();
    expect(await t.vault.fingerprints()).toEqual({});
    expect(t.alerts.at(-1)).toMatch(/refused: request already used/);
  });

  it("its taps are left to key intake when the signer reads the same bot first", async () => {
    const t = await held();
    const row = t.submit();
    await t.keys.tick();
    await t.press("u", row.id);
    // What the signer takes from the bot: everything key intake does not hold.
    expect(t.bot.takeTaps((id) => !t.keys.holds(id))).toEqual([]);
    await t.keys.tick();
    expect(t.store.rows).toEqual([]);
    expect(await t.vault.used(row.id)).toBe(true);
  });

  it("place now applies it at once", async () => {
    const t = await held();
    const row = t.submit();
    await t.keys.tick();
    await t.press("p", row.id);
    await t.keys.tick();
    expect(await t.vault.get("sma")).toEqual(KEY);
  });

  it("a key the venue refuses when the hold ends is an alert as well as the edit", async () => {
    const clock = { now: NOW };
    const telegram = new FakeTelegram();
    const bot = new Bot({
      transport: telegram.transport,
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => clock.now,
      log: () => {},
    });
    const t = await setup("read_only", "1.2.3.4", { holdMs: 10_000, telegram: bot }, clock);
    t.submit();
    await t.keys.tick();
    clock.now = new Date(NOW.getTime() + 10_000);
    await t.keys.tick();
    expect(await t.vault.fingerprints()).toEqual({});
    expect(t.alerts.at(-1)).toMatch(/cannot trade/);
    await bot.idle();
    expect(telegram.edits().at(-1)?.text).toMatch(/已拒绝：.*cannot trade/);
  });
});
