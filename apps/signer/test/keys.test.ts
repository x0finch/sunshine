import type { DecisionFields } from "../src/types.ts";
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
  type KeyRequestV2Body,
} from "../src/intake.ts";
import { manifestHash, type Manifest } from "../src/contracts.ts";
import { KeyIntake } from "../src/keys.ts";
import type { KeyIntakeDeps } from "../src/keys.ts";
import { Bot } from "../src/telegram.ts";
import { FakeTelegram, demoKeys } from "./helpers/fakes.ts";
import { tradeKeyRefusal, VenueBook } from "../src/okx.ts";
import { keyName, type KeyRequestStore, type StoredKeyRequest } from "../src/ports.ts";
import { DbVault } from "../src/vault.ts";
import { freshStateDb } from "./helpers/state.ts";
import { softPasskey } from "./helpers/passkey.ts";

const NOW = new Date("2026-12-08T09:00:00Z");
// The shared manifest vector, moved to this file's strategy and subaccount.
const MANIFEST: Manifest = {
  ...(JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/manifest.json", import.meta.url), "utf8"),
  ).valid[0].manifest as Manifest),
  id: "SmaStrike-001",
  subaccount: "sma",
};
// What the vault and the venues know the trade key of SmaStrike-001's main-trade slot by.
const NAME = keyName("sma", "main-trade");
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
  // The account OKX says the key belongs to: by default the manifest's subaccount.
  const account = { uid: MANIFEST.subaccount_uid, mainUid: "448800" };
  const venues = new VenueBook(
    demoKeys({
      demo: true,
      fetch: (async (url: string) => {
        calls.push(new URL(url).pathname);
        const data = url.includes("account/config")
          ? [{ perm, ip, ...account }]
          : [{ ordId: "1", sCode: "0", sMsg: "" }];
        return new Response(JSON.stringify({ code: "0", msg: "", data }));
      }) as typeof fetch,
    }),
  );
  const db = await freshStateDb();
  const vault = new DbVault(db, "11".repeat(32), () => NOW);
  const keys = new KeyIntake({
    store,
    vault,
    venues,
    intakeKey: intake.privateKey,
    passkey: passkey.config,
    manifestOf: (strategy) => (strategy === "SmaStrike-001" ? MANIFEST : null),
    alerts: { alert: (m) => alerts.push(m) },
    now: () => clock.now,
    // The hold has its own tests below; elsewhere a request is applied at once.
    holdMs: 0,
    ...over,
  });
  let pos = 0;
  const submit = (over: Partial<KeyRequestV2Body> = {}, envelopeKey: ApiKey = KEY) => {
    const envelope = sealEnvelope(envelopeKey, "signer", INTAKE_SPKI);
    const body: KeyRequestV2Body = {
      version: 2,
      type: "key_request",
      strategy: "SmaStrike-001",
      subaccount: "sma",
      manifest: manifestHash(MANIFEST),
      nonce: "ab".repeat(16),
      expires_at: "2026-12-08T09:10:00Z",
      envelopes: { "main-trade": envelopeHash(envelope) },
      ...over,
    };
    const id = requestId(body as unknown as KeyRequestBody);
    const row = {
      pos: ++pos,
      id,
      role: "main-trade",
      body,
      envelope,
      assertion: passkey.approve(id),
    };
    store.rows.push(row);
    return row;
  };
  return { keys, store, vault, db, venues, alerts, calls, submit, passkey, account };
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
    expect(t.alerts[0]).toMatch(`stored and enabled for ${NAME}`);
    expect(await t.vault.get(NAME)).toEqual(KEY);
    const rows = await t.db.db.execute(sql`SELECT * FROM vault_keys`);
    expect(JSON.stringify(rows)).not.toContain("sk-1");
    expect(t.venues.has(NAME)).toBe(true);
    // A fresh signer re-checks and re-enables it from the vault.
    const again = new VenueBook(
      demoKeys({
        demo: true,
        fetch: (async () =>
          new Response(
            JSON.stringify({
              code: "0",
              msg: "",
              data: [{ perm: "read_only,trade", ip: "1.2.3.4" }],
            }),
          )) as typeof fetch,
      }),
    );
    const restarted = new KeyIntake({
      store: new Store(),
      vault: new DbVault(t.db, "11".repeat(32)),
      venues: again,
      intakeKey: intake.privateKey,
      passkey: t.passkey.config,
      alerts: { alert: () => {} },
      now: () => NOW,
    });
    await restarted.start();
    expect(again.has(NAME)).toBe(true);
  });

  /** A key stored for SmaStrike-001's slot, then a signer restarted with OKX reporting `uid`. */
  async function restartWith(uid: string) {
    const t = await setup();
    t.submit();
    await t.keys.tick();
    expect(t.venues.has(NAME)).toBe(true);
    // The signer's own record of the manifest approved for SmaStrike-001.
    await t.db.commit({
      registry: {
        "SmaStrike-001": {
          publicKey: "ab".repeat(32),
          subaccount: "sma",
          limits: null,
          manifest: MANIFEST,
        },
      },
    });
    const again = new VenueBook(
      demoKeys({
        demo: true,
        fetch: (async () =>
          new Response(
            JSON.stringify({
              code: "0",
              msg: "",
              data: [{ perm: "read_only,trade", ip: "1.2.3.4", uid, mainUid: "448800" }],
            }),
          )) as typeof fetch,
      }),
    );
    const alerts: string[] = [];
    const restarted = new KeyIntake({
      store: new Store(),
      vault: new DbVault(t.db, "11".repeat(32)),
      venues: again,
      intakeKey: intake.privateKey,
      passkey: t.passkey.config,
      approved: () => t.db.approved(),
      alerts: { alert: (m) => alerts.push(m) },
      now: () => NOW,
    });
    await restarted.start();
    return { venues: again, alerts };
  }

  it("after a restart, re-enables a stored key OKX still reports in its strategy's uid", async () => {
    const { venues, alerts } = await restartWith(MANIFEST.subaccount_uid);
    expect(venues.has(NAME)).toBe(true);
    expect(alerts).toEqual([]);
  });

  it("after a restart, leaves a slot without a venue when OKX reports its key in another uid", async () => {
    // Since it was stored, the key was moved to another account at the venue.
    const { venues, alerts } = await restartWith("999999");
    expect(venues.has(NAME)).toBe(false);
    expect(alerts).toEqual([
      expect.stringMatching(
        `for ${NAME} not enabled: the key is not of the manifest's subaccount \\(uid\\)`,
      ),
    ]);
    expect(alerts.join("\n")).not.toMatch(/999999|ak-1/);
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
    expect(await t.vault.get(NAME)).toBeNull();
    expect(t.venues.has(NAME)).toBe(false);
  });

  it.each([
    ["another subaccount's", { uid: "999999" }, /not of the manifest's subaccount/],
    ["the main account's", { uid: "448800" }, /main account's key/],
  ])(
    "refuses %s key with a refused receipt, naming why and nothing of the key",
    async (_, uid, why) => {
      const decisions: DecisionFields[] = [];
      const t = await setup(undefined, undefined, {
        record: async (fields) => {
          decisions.push(fields);
        },
      });
      Object.assign(t.account, uid);
      t.submit();
      await t.keys.tick();
      expect(await t.vault.get(NAME)).toBeNull();
      expect(t.venues.has(NAME)).toBe(false);
      const refused = decisions.find((d) => d.status === "refused");
      expect(refused?.detail).toMatch(why);
      expect(JSON.stringify(decisions)).not.toMatch(/ak-1|sk-1|999999/);
    },
  );

  it("refuses version 1, expired, replayed, misdirected, unsigned and swapped requests", async () => {
    const t = await setup();
    const v1 = t.submit();
    v1.body = { ...(v1.body as object), version: 1 } as unknown as KeyRequestV2Body;
    v1.id = requestId(v1.body as unknown as KeyRequestBody);
    v1.assertion = t.passkey.approve(v1.id);
    t.submit({ expires_at: "2026-12-08T08:59:59Z" });
    t.submit({ subaccount: "other" });
    const forged = t.submit();
    forged.assertion = t.passkey.approve("cd".repeat(32));
    const swapped = t.submit();
    swapped.envelope = sealEnvelope({ ...KEY, apiKey: "attacker" }, "signer", INTAKE_SPKI);
    await t.keys.tick();
    expect(t.alerts).toEqual([
      expect.stringMatching(/version 1 is retired: a key fills a trade slot of a manifest/),
      expect.stringMatching(/expired/),
      expect.stringMatching(/other is not the manifest's subaccount/),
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
    expect(text).toMatch(/^交易密钥 \S{8}\n策略 SmaStrike-001 · 子账户 sma · 密钥槽 main-trade\n/);
    for (const secret of ["ak-1", "sk-1", "pp-1"]) expect(text).not.toContain(secret);
    t.clock.now = new Date(NOW.getTime() + 10_000);
    await t.keys.tick();
    expect(await t.vault.get(NAME)).toEqual(KEY);
    expect(t.store.rows).toEqual([]);
    await t.bot.idle();
    expect(t.telegram.edits().at(-1)?.text).toMatch(
      /已生效：trade key .* stored and enabled for sma\/main-trade$/,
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
    expect(await t.vault.get(NAME)).toEqual(KEY);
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

describe("key intake, version 2: a trade key for a slot of the approved manifest", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../../contracts/vectors/manifest.json", import.meta.url), "utf8"),
  ).valid[0].manifest as Manifest;
  const approved = manifestHash(manifest);

  async function v2(live: Manifest | null = manifest, over: Partial<KeyIntakeDeps> = {}) {
    const s = await setup("read_only,trade", "203.0.113.7", { manifestOf: () => live, ...over });
    let pos = 100;
    const submit = (slot: string, over: Partial<KeyRequestV2Body> = {}, key: ApiKey = KEY) => {
      const envelope = sealEnvelope(key, "signer", INTAKE_SPKI);
      const body: KeyRequestV2Body = {
        version: 2,
        type: "key_request",
        strategy: manifest.id,
        subaccount: manifest.subaccount,
        manifest: approved,
        nonce: "cd".repeat(16),
        expires_at: "2026-12-08T09:10:00Z",
        envelopes: { [slot]: envelopeHash(envelope) },
        ...over,
      };
      const id = requestId(body as unknown as KeyRequestBody);
      const row = { pos: ++pos, id, role: slot, body, envelope, assertion: s.passkey.approve(id) };
      s.store.rows.push(row);
      return row;
    };
    return { ...s, submit };
  }

  it("is stored under its subaccount and slot and used for that slot's orders", async () => {
    const { keys, submit, vault, venues, alerts } = await v2();
    submit("main-trade");
    await keys.tick();
    const name = keyName(manifest.subaccount, "main-trade");
    expect(alerts.join("\n")).toMatch(`stored and enabled for ${name}`);
    expect(Object.keys(await vault.fingerprints())).toEqual([name]);
    expect(venues.has(name)).toBe(true);
    expect(venues.has(manifest.subaccount)).toBe(false);
  });

  it("is refused for a slot the manifest lacks, a read slot, or another manifest", async () => {
    const { keys, submit, vault, alerts } = await v2();
    submit("other-trade");
    submit("main-read");
    submit("main-trade", { manifest: "ef".repeat(32) });
    submit("main-trade", { subaccount: "sma" });
    await keys.tick();
    const text = alerts.join("\n");
    expect(text).toMatch("slot other-trade is not in the approved manifest");
    expect(text).toMatch("slot main-read is not a trade slot");
    expect(text).toMatch("names a manifest that is not the approved one");
    expect(text).toMatch("sma is not the manifest's subaccount");
    expect(await vault.fingerprints()).toEqual({});
  });

  it("is refused while no manifest of the strategy is approved here", async () => {
    const { keys, submit, vault, alerts } = await v2(null);
    submit("main-trade");
    await keys.tick();
    expect(alerts.join("\n")).toMatch(`${manifest.id} has no approved manifest here`);
    expect(await vault.fingerprints()).toEqual({});
  });

  it("entered while the approval of its manifest is still in its hold, waits for it", async () => {
    // The human approved the manifest and entered the keys at once: the signer has the
    // registration but has not applied it yet.
    let live: Manifest | null = null;
    let registering = true;
    const { keys, submit, vault, alerts } = await v2(null, {
      manifestOf: () => live,
      registering: async () => registering,
    });
    submit("main-trade");
    await keys.tick();
    expect(alerts).toEqual([]);
    expect(await vault.fingerprints()).toEqual({});
    live = manifest;
    registering = false;
    await keys.tick();
    expect(Object.keys(await vault.fingerprints())).toEqual([
      keyName(manifest.subaccount, "main-trade"),
    ]);
  });
});
