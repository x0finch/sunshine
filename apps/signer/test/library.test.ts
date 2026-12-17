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
  async function refused(
    t: Awaited<ReturnType<typeof setup>>,
    why: RegExp | string,
    said: RegExp | string = why,
  ) {
    await t.library.tick();
    expect(t.store.rows).toEqual([]);
    expect(await t.db.libraryEntries()).toEqual([]);
    const status = t.store.status.get(ID);
    expect(status?.state).toBe("refused");
    expect(status?.reason).toMatch(why);
    expect(status?.bound).toBeNull();
    expect(t.alerts.at(-1)).toMatch(said);
    // Neither the key nor a value OKX reported is in what anyone reads.
    const read = JSON.stringify([status?.reason, t.alerts]);
    expect(read).not.toMatch(SECRETS);
    expect(read).not.toMatch(/448811|448800|198\.51/);
    return status!;
  }

  it.each([
    ["a main account's key", { uid: "448800" }, "密钥是主账户的"],
    ["a key that can withdraw", { perm: "read_only,trade,withdraw" }, "密钥可以提币"],
    ["a read-only key sealed to the signer", { perm: "read_only" }, "密钥不能交易"],
    ["a key bound to no IP", { ip: "" }, "密钥没有绑定 IP"],
    ["a key bound to another IP", { ip: "198.51.100.1" }, "密钥绑定的 IP 不是签名机的出口 IP"],
    [
      "a key also bound to another IP",
      { ip: `${EGRESS},198.51.100.1` },
      "密钥绑定的 IP 不是签名机的出口 IP",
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
    ["50111", "OKX does not know the key", "已拒绝：OKX 不认识这把密钥"],
    ["50119", "OKX says the key does not exist", "已拒绝：OKX 说这把密钥不存在"],
    [
      "50110",
      "the key's IP whitelist does not admit this machine",
      "已拒绝：密钥的 IP 白名单不包含这台机器",
    ],
    ["50105", "OKX says the key's passphrase is wrong", "已拒绝：OKX 说密钥的口令不对"],
  ])("refuses a key OKX answers with %s, and the request is used up", async (code, why, said) => {
    const t = await setup();
    t.venue.answer = code;
    const row = t.add();
    await refused(t, why, said);
    t.venue.answer = { ...SUBACCOUNT };
    t.store.rows.push(row);
    await t.library.tick();
    expect(t.store.status.get(ID)).toMatchObject({
      state: "refused",
      reason: "请求已用过",
    });
  });

  it.each(["null", "[]", '"x"', '{"code":"0","data":[null]}', '{"code":"0","data":null}'])(
    "takes a body that is not OKX's envelope (%s) as no answer",
    async (raw) => {
      const t = await setup();
      t.venue.answer = { raw, status: 401 };
      const row = t.add();
      await refused(t, "OKX 没有应答密钥检查");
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
    await refused(t, "OKX 没有应答密钥检查");
    t.venue.answer = { ...SUBACCOUNT };
    t.store.rows.push(row);
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
  });

  it("refuses an add or remove that expires more than 15 minutes ahead, before asking OKX", async () => {
    const t = await setup();
    t.add({ expires_at: "2026-12-11T09:15:01Z" });
    await refused(t, "有效期过长");
    t.add({ expires_at: "2026-12-11T09:15:00Z", nonce: "34".repeat(16) });
    await t.library.tick();
    expect(t.store.status.get(ID)?.state).toBe("stored");
    t.remove({ expires_at: "2026-12-12T09:00:00Z" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("已拒绝：有效期过长");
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
    await refused(t, "密钥绑定了 IP，但签名机没有配置出口 IP");
    expect(t.calls).toEqual(["/api/v5/account/config"]);
  });

  it("refuses an envelope holding another key than the key id names, without asking OKX", async () => {
    const t = await setup();
    t.add({ key_id: ID }, { ...KEY, apiKey: "ak-lib-other" });
    await refused(t, "密钥编号不是信封里那把 API 密钥的哈希");
    expect(t.calls).toEqual([]);
  });

  it("refuses an add the passkey did not sign, an expired one and a replayed one", async () => {
    const forged = await setup();
    forged.add({}, KEY, { sign: false });
    await refused(forged, "通行密钥验证不通过");

    const expired = await setup();
    expired.add({ expires_at: "2026-12-11T08:59:59Z" });
    await refused(expired, "已过期");
    expect([...forged.calls, ...expired.calls]).toEqual([]);

    const replayed = await setup();
    const row = replayed.add();
    await replayed.library.tick();
    // Removed, then the same signed add put back: refused, and the key stays removed.
    replayed.remove();
    await replayed.library.tick();
    replayed.store.rows.push(row);
    await replayed.library.tick();
    expect(replayed.alerts.at(-1)).toMatch("已拒绝：请求已用过");
    expect(replayed.store.status.get(ID)).toMatchObject({
      state: "refused",
      reason: "请求已用过",
    });
    expect((await replayed.db.libraryEntries()).map((e) => e.state)).toEqual(["removed"]);
  });

  it("refuses a record that is not one, or is addressed to the supervisor", async () => {
    const t = await setup();
    const tampered = t.add();
    tampered.body = { ...(tampered.body as object), nonce: "99".repeat(16) };
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("已拒绝：请求格式不对：编号不是内容的哈希");
    t.add({ recipient: "supervisor" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(/密钥信封的收件方与请求写明的不同|请求是发给/);
    t.remove({ recipient: "supervisor" });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("已拒绝：请求是发给进程管理器的");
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
    expect(t.alerts.at(-1)).toMatch(/密钥库请求 \w{12} 已拒绝：/);
  });

  it("leaves a request OKX did not answer for unused: entered again, it is decided again", async () => {
    const t = await setup();
    t.venue.answer = null;
    const row = t.add();
    await refused(t, "OKX 没有应答密钥检查");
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
    expect(t.alerts.at(-1)).toMatch("已拒绝：通行密钥验证不通过");
    expect(t.store.status.get(ID)?.state).toBe("stored");
    expect((await t.db.libraryEntries())[0]?.sealed).not.toBeNull();
  });

  it("refuses a remove of a key the library does not hold", async () => {
    const t = await setup();
    t.remove();
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch("已拒绝：密钥不在密钥库里");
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
    ["a key the library does not hold", { keyId: "0".repeat(64) }, "交易密钥不在密钥库里"],
    ["a key of another subaccount", { uid: "448899" }, "交易密钥不属于启用时写明的子账户（UID）"],
    ["a key of the other environment", { env: "live" as const }, "交易密钥是模拟盘的"],
  ])("refuses an enable with %s", async (_, over, reason) => {
    const t = await withKeys();
    const ask = { keyId: ID, uid: SUBACCOUNT.uid, env: "demo" as const, ...over };
    expect(await t.keys.enableRefusal(STRATEGY, ask.keyId, ask.uid, ask.env)).toBe(reason);
    expect(t.venues.has(STRATEGY)).toBe(false);
  });

  it("refuses an enable when OKX no longer allows the key, asked at the enable", async () => {
    const t = await withKeys();
    t.venue.answer = { ...SUBACCOUNT, perm: "read_only,trade,withdraw" };
    expect(await t.enable()).toBe("密钥可以提币");
    expect(t.venues.has(STRATEGY)).toBe(false);
  });

  it("refuses a key that serves another enabled strategy", async () => {
    const t = await withKeys();
    await t.enable();
    expect(await t.keys.enableRefusal("Other-001", ID, SUBACCOUNT.uid, "demo")).toBe(
      `交易密钥正在给 ${STRATEGY} 用`,
    );
  });

  it("is not removed while it serves a strategy, nor while orders it placed are at the venue", async () => {
    const t = await withKeys();
    await t.enable();
    t.remove();
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(`这把密钥是 ${STRATEGY} 的交易密钥：先停用该策略`);
    expect((await t.db.libraryEntries())[0]?.sealed).not.toBeNull();
    t.uses.set(STRATEGY, { ...t.uses.get(STRATEGY)!, enabled: false });
    await t.keys.takeOff(STRATEGY, ID);
    t.setAtVenue(1);
    t.remove({ nonce: "12".repeat(16) });
    await t.library.tick();
    expect(t.alerts.at(-1)).toMatch(`${STRATEGY} 用这把密钥下的单还在交易所`);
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
      reason: "密钥没有绑定 IP",
    });
    expect(t.alerts.at(-1)).toMatch("复查未通过，已停用：密钥没有绑定 IP");
  });
});
