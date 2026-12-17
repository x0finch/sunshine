// The console's service against a real main database and item store, through the console's
// own roles: the checks the console makes, and what the console's roles can and cannot do in
// either database. A strategy's host and the supervisor are the outside world and are played by
// writing their rows.
import { readdirSync, readFileSync } from "node:fs";
import canonicalize from "canonicalize";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { manifestHash, type Manifest } from "@sunshine/signer/contracts";
import { closeDatabases, itemStore, mainPool } from "@/lib/server/db";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { itemHash } from "@/lib/item-hash";
import {
  buildLibraryAdd,
  enableChoice,
  keyName,
  libraryGroups,
  subaccountTitle,
} from "@/lib/library";
import type { Env } from "@/lib/env";
import { buildEnable, type EnableKeys } from "@/lib/registration";
import { buildCommandRequest } from "@/lib/requests";
import { buildSignerResume } from "@/lib/resume";
import { startFromTemplateAs } from "@/lib/server/template-start";
import { humanSubmitter, type TemplateForm } from "@/lib/template";
import { ConsoleService, Refusal, type Limits } from "@/lib/server/service";
import { PgConsoleTables } from "@/lib/server/tables";
import { buildSourceDisable, buildSourceEnable } from "@/lib/source-enable";
import { readSourceManifest } from "@/lib/manifest";
import { BUNDLE, ITEM_KEY, hashOf, hosted, remote, sha256, source } from "./helpers/agent-reads.ts";
import {
  SCHEMA_OWNER,
  agentStrategy,
  as,
  asAdmin,
  freshDatabases,
  useDatabases,
  type Databases,
} from "./helpers/console.ts";
import { Host } from "./helpers/host.ts";

let store: Databases;
let host: Host;
let console_: ConsoleService;
let n = 0;

const LIMITS: Limits = { maxStrategies: 20, maxStored: 500, maxWaiting: 4, maxCards: 20 };
const ASSERTION = {
  credentialId: "cred",
  authenticatorData: "data",
  clientDataJson: "client",
  signature: "sig",
};
const vector = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../contracts/vectors/${name}`, import.meta.url), "utf8"));

function service(limits: Limits = LIMITS): ConsoleService {
  // No wait for a host: a test plays the host before or after it asks.
  return new ConsoleService(new PgConsoleTables(mainPool(), itemStore()), limits, async () => {});
}

/** What the service refused with, as status and message. */
async function refusal(p: Promise<unknown>): Promise<[number, string]> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Refusal) return [e.status, e.message];
    throw e;
  }
  throw new Error("not refused");
}

/** What the service refused with, as the human is told it. */
async function told(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Refusal) return e.shown;
    throw e;
  }
  throw new Error("not refused");
}

const id = (prefix: string) => `${prefix}-${++n}`;
const hex = (c: string) => c.repeat(64);
const main = (text: string, values: unknown[] = []) => asAdmin(store.mainAdmin, text, values);
const items = (text: string, values: unknown[] = []) => asAdmin(store.itemsAdmin, text, values);
const asRole = (url: string, role: string, text: string) => asAdmin(as(url, role), text);

beforeAll(async () => {
  store = await freshDatabases();
  useDatabases(store);
  host = new Host(store.itemsAdmin);
  console_ = service();
  // The environment each holder reports (library_status.schema.json `reported.env`), as the
  // holders' own migrations add it; the console reads it whether or not they have yet.
  await main("ALTER TABLE library_status ADD COLUMN IF NOT EXISTS env text");
  await items("ALTER TABLE library_status ADD COLUMN IF NOT EXISTS env text");
});

/** A key its holder reported as stored, for `uid`, on `env`. */
async function reported(holder: "signer" | "supervisor", keyId: string, uid: string, env: string) {
  const columns =
    "key_id, state, checked_at, request, uid, is_main, perm, ip, okx_label, acct_type, env";
  const values = [keyId, hex("e"), uid, holder === "signer" ? "{trade}" : "{read_only}", env];
  const row = "$1, 'stored', now(), $2, $3, false, $4, '{}', 'note', '1', $5";
  if (holder === "signer")
    await items(
      `INSERT INTO library_status (holder, venue, ${columns}) VALUES ('signer', 'okx', ${row})`,
      values,
    );
  else await main(`INSERT INTO library_status (${columns}) VALUES (${row})`, values);
}

/** A trade and a read-only key their holders reported as stored, of one fresh subaccount. */
async function libraryPair(env: Env = "demo"): Promise<EnableKeys> {
  const uid = String(448_900_000 + ++n);
  const keys = { trade: sha256(`trade ${uid}`), read: sha256(`read ${uid}`) };
  await reported("signer", keys.trade, uid, env);
  await reported("supervisor", keys.read, uid, env);
  return { trade: { keyId: keys.trade, uid }, read: { keyId: keys.read, uid } };
}

/** The human's enable of `m` on `env`, naming two fresh library keys of one subaccount. */
async function enableOf(m: Manifest, env: Env = "demo") {
  return buildEnable(m, ITEM_KEY, env, await libraryPair(env));
}

afterAll(async () => {
  await closeDatabases();
  await store.drop();
});

describe("an agent", () => {
  async function propose(agent: string, over: Record<string, unknown> = {}) {
    const m = hosted({ id: id("Agent"), ...over });
    await console_.submitBundle(agent, { bundle: BUNDLE });
    const { hash } = await console_.submitManifest(agent, { manifest: m });
    return { m, hash };
  }

  test("sees and names only its own strategies and code", async () => {
    const { m, hash } = await propose("agent-a");

    expect(await console_.agentStrategies("agent-b")).toEqual([]);
    for (const read of [
      (who: string) => console_.agentStrategy(who, m.id),
      (who: string) => console_.agentManifest(who, hash),
      (who: string) => console_.agentContent(who, "code_bundle", m.code.hash),
    ]) {
      expect((await refusal(read("agent-b")))[0]).toBe(404);
      await expect(read("agent-a")).resolves.toBeTruthy();
    }
    // Taking over the strategy's name, or naming code another agent submitted, is refused.
    const taken = { ...m, title: "Mine now" };
    expect((await refusal(console_.submitManifest("agent-b", { manifest: taken })))[0]).toBe(403);
    const borrowed = { ...m, id: id("Agent") };
    expect(await refusal(console_.submitManifest("agent-b", { manifest: borrowed }))).toEqual([
      400,
      "code: submit the code bundle first",
    ]);
    expect(
      (await refusal(console_.requestEnable("agent-b", { strategy: m.id, manifest: hash })))[0],
    ).toBe(404);
    const [mine] = await console_.agentStrategies("agent-a");
    expect(mine).toMatchObject({ id: m.id, agent: "agent-a" });
  });

  test("asks a human to enable a version, which enables nothing", async () => {
    const { m, hash } = await propose("agent-a");

    await console_.requestEnable("agent-a", { strategy: m.id, manifest: hash });

    const asked = (await console_.enableRequests()).filter((r) => r.strategy === m.id);
    expect(asked).toMatchObject([{ manifest: hash, requestedBy: "agent-a", live: false }]);
    expect(await console_.humanStrategy(m.id)).toMatchObject({ enabled: false });
  });

  test("cannot take a built-in strategy's name", async () => {
    await main(
      "INSERT INTO strategies (id, subaccount, strategy_path, config_path, config) VALUES ('SmaStrike-001', 'sma', 'x', 'x', '{}')",
    );
    const m = remote({ id: "SmaStrike-001" });

    expect((await refusal(console_.submitManifest("agent-a", { manifest: m })))[0]).toBe(403);
  });

  test("cannot take every name or fill the database", async () => {
    const tight = service({ ...LIMITS, maxStrategies: 2, maxStored: 4 });
    const ids = [id("Agent"), id("Agent"), id("Agent")];
    for (const i of [0, 1]) {
      await tight.submitManifest("agent-c", {
        manifest: remote({ id: ids[i] }),
      });
    }
    const third = remote({ id: ids[2] });
    const [status, message] = await refusal(tight.submitManifest("agent-c", { manifest: third }));
    expect(status).toBe(403);
    expect(message).toContain("AGENT_MAX_STRATEGIES");
    // Another agent is not held back by this one.
    await tight.submitManifest("agent-d", { manifest: third });
    for (const title of ["two", "three"]) {
      const again = remote({ id: ids[0], title });
      await tight.submitManifest("agent-c", { manifest: again });
    }
    const full = remote({ id: ids[0], title: "four" });
    expect((await refusal(tight.submitManifest("agent-c", { manifest: full })))[1]).toContain(
      "AGENT_MAX_STORED",
    );
    expect((await refusal(tight.submitBundle("agent-c", { bundle: BUNDLE })))[1]).toContain(
      "AGENT_MAX_STORED",
    );
    // Sending what is already stored again costs nothing.
    const first = remote({ id: ids[0] });
    await tight.submitManifest("agent-c", { manifest: first });
  });

  test.each([
    ["hosted without its code", "code"],
    ["a field of the retired format", "not a manifest"],
    ["the retired format", "not a manifest"],
  ])("cannot store a manifest the supervisor would refuse: %s", async (change, fragment) => {
    await console_.submitBundle("agent-e", { bundle: BUNDLE });
    const m: Record<string, any> = hosted({ id: id("Agent") });
    if (change === "hosted without its code")
      m.code = { hash: "ef".repeat(32), entry: "strategy:Strategy" };
    if (change === "a field of the retired format") m.subaccount = "sub-1";
    if (change === "the retired format") m.version = 1;

    const [status, message] = await refusal(console_.submitManifest("agent-e", { manifest: m }));

    expect(status).toBe(400);
    expect(message).toContain(fragment);
    expect(await main("SELECT 1 FROM manifests WHERE strategy = $1", [m.id])).toEqual([]);
  });
});

describe("a human", () => {
  /** A hosted strategy whose version a human has reviewed, with the supervisor's item key. */
  async function reviewed() {
    const m = hosted({ id: id("Agent") });
    await console_.submitBundle("agent-a", { bundle: BUNDLE });
    await console_.submitManifest("agent-a", { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    return m as unknown as Manifest;
  }

  test("registers exactly the version reviewed, under no agent's identity", async () => {
    const m = await reviewed();
    const registration = await enableOf(m);

    await console_.register({ registration, assertion: ASSERTION });

    const rows = await items("SELECT * FROM registrations WHERE strategy = $1", [m.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(registration.id);
    expect(canonicalize(rows[0].body)).toBe(canonicalize(registration.body));
    expect(JSON.stringify(rows[0])).not.toContain("agent-a");
  });

  test("cannot register a version that is not the one stored, or with another item key", async () => {
    const m = await reviewed();
    const keys = await libraryPair();
    const changed = await buildEnable(
      { ...m, title: "not what was stored" },
      ITEM_KEY,
      "demo",
      keys,
    );
    const otherKey = await buildEnable(m, "A".repeat(43), "demo", keys);
    const v1 = { registration: { id: "x", body: { version: 1 } }, assertion: ASSERTION };

    expect(
      await refusal(console_.register({ registration: changed, assertion: ASSERTION })),
    ).toEqual([400, "manifest is not the one stored"]);
    expect(
      (await refusal(console_.register({ registration: otherKey, assertion: ASSERTION })))[0],
    ).toBe(400);
    expect((await refusal(console_.register(v1)))[1]).toMatch(/^this version is retired/);
    expect((await refusal(console_.register({ registration: changed })))[1]).toBe(
      "missing assertion",
    );
    expect(await items("SELECT 1 FROM registrations WHERE strategy = $1", [m.id])).toEqual([]);
  });

  test("approves only an item that waits for approval", async () => {
    const strategy = id("Remote");
    const expires_at = new Date(Date.now() + 60_000).toISOString();
    const item = await host.place(strategy, "req-00000001", { kind: "open" }, { expires_at });
    const done = await host.place(strategy, "req-00000002", { kind: "open" }, { expires_at });
    await host.receipt(done, "accepted");

    expect((await console_.pending()).map((p) => p.id)).toContain(item);
    await console_.approve({ item, assertion: ASSERTION });

    expect(await items("SELECT item FROM approvals WHERE item = $1", [item])).toEqual([{ item }]);
    const tried = [
      { item: done, assertion: ASSERTION },
      { item: "cd".repeat(32), assertion: ASSERTION },
      { item: "../x", assertion: ASSERTION },
      { item, assertion: { signature: "" } },
    ];
    const statuses = [];
    for (const t of tried) statuses.push((await refusal(console_.approve(t)))[0]);
    expect(statuses).toEqual([404, 404, 400, 400]);
    expect(await items("SELECT item FROM approvals WHERE item = $1", [done])).toEqual([]);
  });

  test("enables only with two library keys of one subaccount, which no other live strategy trades on", async () => {
    const m = await reviewed();
    const fresh = await libraryPair();
    const signed = (keys: EnableKeys) =>
      buildEnable(m, ITEM_KEY, "demo", keys).then((registration) =>
        refusal(console_.register({ registration, assertion: ASSERTION })),
      );

    // Not in the library, or not reported by the holder its role names.
    expect(await signed({ ...fresh, trade: { keyId: hex("9"), uid: fresh.trade.uid } })).toEqual([
      400,
      "trade key: not in the library",
    ]);
    expect(await signed({ trade: fresh.read, read: fresh.trade })).toEqual([
      400,
      "trade key: not in the library",
    ]);
    // Of another subaccount than the enable names.
    const other = await libraryPair();
    expect(await signed({ ...fresh, read: { ...other.read, uid: fresh.trade.uid } })).toEqual([
      400,
      `read key: not of subaccount uid ${fresh.trade.uid}`,
    ]);
    // Serving another strategy.
    await main("UPDATE library_status SET bound_strategy = 'Other-1' WHERE key_id = $1", [
      fresh.read.keyId,
    ]);
    expect(await signed(fresh)).toEqual([400, "read key: serves Other-1"]);
    // A subaccount another live strategy trades on.
    const theirs = id("Agent");
    await agentStrategy(store.mainAdmin, { id: theirs, agent: "agent-b", uid: other.trade.uid! });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [theirs]);
    expect(await signed(other)).toEqual([
      400,
      `subaccount uid ${other.trade.uid} belongs to ${theirs}`,
    ]);
    expect(await items("SELECT 1 FROM registrations WHERE strategy = $1", [m.id])).toEqual([]);
  });
});

describe("an order request", () => {
  async function live(agent: string, over: Record<string, unknown> = {}) {
    const body = remote({ id: id("Remote"), ...over });
    await agentStrategy(store.mainAdmin, {
      id: body.id,
      agent,
      manifest: { hash: manifestHash(body as Manifest), body },
    });
    return body.id as string;
  }
  const order = (strategy: string, requestId: string) => ({
    version: 2,
    type: "order_request",
    strategy,
    request_id: requestId,
    action: { kind: "cancel", parent: "req-00000000" },
  });

  test("is taken only for a remote strategy a human approved and enabled", async () => {
    const idle = id("Remote");
    await agentStrategy(store.mainAdmin, { id: idle, agent: "agent-o" });
    const off = await live("agent-o");
    await main("UPDATE strategies SET enabled = false WHERE id = $1", [off]);
    const hostedOne = hosted({ id: id("Agent") });
    await agentStrategy(store.mainAdmin, {
      id: hostedOne.id,
      agent: "agent-o",
      manifest: { hash: manifestHash(hostedOne as Manifest), body: hostedOne },
    });
    const on = await live("agent-o");

    const ask = (s: string) =>
      refusal(console_.submitOrderRequest("agent-o", { request: order(s, "req-00000001") }));
    expect((await ask(idle))[1]).toContain("is not live");
    expect((await ask(off))[1]).toContain("is not live");
    expect((await ask(hostedOne.id))[1]).toContain("is hosted");
    expect(
      (
        await refusal(
          console_.submitOrderRequest("agent-p", { request: order(on, "req-00000001") }),
        )
      )[0],
    ).toBe(404);
    expect(await items("SELECT 1 FROM order_requests WHERE agent = 'agent-o'")).toEqual([]);
  });

  test("is one of a bounded number an agent may have waiting for hosts at once", async () => {
    const tight = service({ ...LIMITS, maxWaiting: 2 });
    const s = await live("agent-w");
    await tight.submitOrderRequest("agent-w", { request: order(s, "req-00000001") });
    await tight.submitOrderRequest("agent-w", { request: order(s, "req-00000002") });

    expect(
      (
        await refusal(tight.submitOrderRequest("agent-w", { request: order(s, "req-00000003") }))
      )[1],
    ).toContain("wait for their answers");
    // The same request again is no new request.
    await tight.submitOrderRequest("agent-w", { request: order(s, "req-00000002") });
    await host.place(s, "req-00000001", order(s, "req-00000001").action);
    await expect(
      tight.submitOrderRequest("agent-w", { request: order(s, "req-00000003") }),
    ).resolves.toMatchObject({
      status: "requested",
    });
  });

  test("lists with what became of each: placed, refused, expired or still waiting", async () => {
    const s = await live("agent-l");
    for (const r of ["req-00000001", "req-00000002", "req-00000003", "req-00000004"]) {
      await console_.submitOrderRequest("agent-l", { request: order(s, r) });
    }
    const item = await host.place(s, "req-00000001", order(s, "req-00000001").action);
    await host.receipt(item, "canceled", { detail: "done" });
    await host.refuse(s, "req-00000002", "over the cap");
    await host.age(s, "req-00000003");

    const listed = await console_.agentOrders("agent-l", s);

    expect(Object.fromEntries(listed.map((o) => [o.request_id, o.status]))).toEqual({
      "req-00000001": "canceled",
      "req-00000002": "refused",
      "req-00000003": "expired",
      "req-00000004": "requested",
    });
    expect(await console_.humanOrders(s)).toEqual(listed);
  });
});

describe("a human rejecting what waits on the approvals page", () => {
  const HUMAN = "human-rejects";
  beforeAll(async () => {
    await main(
      "INSERT INTO web.user (id, name, email) VALUES ($1, 'Human', 'reject@example.com')",
      [HUMAN],
    );
  });

  /** A remote strategy of `agent` that a human approved and enabled, with an order waiting. */
  async function waitingOrder(agent: string) {
    const body = remote({ id: id("Remote") });
    await agentStrategy(store.mainAdmin, {
      id: body.id,
      agent,
      manifest: { hash: manifestHash(body as Manifest), body },
    });
    const requestId = `req-${String(++n).padStart(8, "0")}`;
    const expires_at = new Date(Date.now() + 60_000).toISOString();
    const item = await host.place(body.id, requestId, { kind: "open" }, { expires_at });
    return { strategy: body.id as string, requestId, item };
  }

  /** A first version of a hosted strategy its agent asked a human to enable. */
  async function askedVersion(agent = "agent-a") {
    const m = hosted({ id: id("Agent") });
    await console_.submitBundle(agent, { bundle: BUNDLE });
    const { hash } = await console_.submitManifest(agent, { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    await console_.requestEnable(agent, { strategy: m.id, manifest: hash });
    return { m: m as unknown as Manifest, hash };
  }

  test("an order leaves the list, is never approvable again, and its agent reads the refusal with the reason", async () => {
    const { strategy, requestId, item } = await waitingOrder("agent-r");
    expect((await console_.pending()).map((p) => p.id)).toContain(item);

    await console_.rejectItem(HUMAN, { item, reason: "  price is off  " });

    expect((await console_.pending()).map((p) => p.id)).not.toContain(item);
    expect(await console_.getPending(item)).toMatchObject({
      id: item,
      rejected: { reason: "price is off" },
    });
    expect(await refusal(console_.approve({ item, assertion: ASSERTION }))).toEqual([
      403,
      "a human rejected this item",
    ]);
    // The page is told in Chinese what an agent is told in English.
    await expect(console_.approve({ item, assertion: ASSERTION })).rejects.toMatchObject({
      shown: "这张单已被拒绝",
    });
    expect(await items("SELECT 1 FROM approvals WHERE item = $1", [item])).toEqual([]);
    const read = await console_.agentOrder("agent-r", strategy, requestId);
    expect(read).toMatchObject({ status: "rejected_by_human", order_id: item });
    expect(read.events.at(-1)).toMatchObject({
      status: "rejected_by_human",
      detail: "price is off",
    });

    // The signer never learns of it: the item runs out of time there, and was never placed.
    await host.receipt(item, "expired");
    const later = await console_.agentOrder("agent-r", strategy, requestId);
    expect(later.status).toBe("rejected_by_human");
    expect(later.events.map((e) => e.status)).toContain("expired");
    expect((await console_.agentOrders("agent-r", strategy))[0].status).toBe("rejected_by_human");
    expect(await console_.humanOrders(strategy)).toEqual(
      await console_.agentOrders("agent-r", strategy),
    );
  });

  test("an order rejected without a reason reads as refused by the human, with no detail", async () => {
    const { strategy, requestId, item } = await waitingOrder("agent-r");

    await console_.rejectItem(HUMAN, { item, reason: "   " });

    const read = await console_.agentOrder("agent-r", strategy, requestId);
    expect(read.status).toBe("rejected_by_human");
    expect(read.events.at(-1)).not.toHaveProperty("detail");
  });

  test("an order already approved, rejected or decided is not rejected again", async () => {
    const approved = await waitingOrder("agent-r");
    const twice = await waitingOrder("agent-r");
    const decided = await waitingOrder("agent-r");
    await console_.approve({ item: approved.item, assertion: ASSERTION });
    await console_.rejectItem(HUMAN, { item: twice.item });
    await host.receipt(decided.item, "rejected", { detail: "over the cap" });

    expect(await refusal(console_.rejectItem(HUMAN, { item: approved.item }))).toEqual([
      400,
      "already approved",
    ]);
    expect(await refusal(console_.rejectItem(HUMAN, { item: twice.item }))).toEqual([
      400,
      "already rejected",
    ]);
    expect((await refusal(console_.rejectItem(HUMAN, { item: decided.item })))[0]).toBe(404);
    expect((await refusal(console_.rejectItem(HUMAN, { item: "../x" })))[0]).toBe(400);
    expect(
      (
        await refusal(console_.rejectItem(HUMAN, { item: decided.item, reason: "x".repeat(501) }))
      )[1],
    ).toMatch(/^reason: more than 500/);
    const rows = await main(
      "SELECT target FROM web.rejection WHERE kind = 'item' AND target = ANY($1)",
      [[approved.item, decided.item]],
    );
    expect(rows).toEqual([]);
    expect(
      (await console_.agentOrder("agent-r", approved.strategy, approved.requestId)).status,
    ).toBe("submitted");
  });

  test("is recorded only under a signed-in human: an agent's identity or a made-up one cannot reject", async () => {
    const { item } = await waitingOrder("agent-r");
    const { hash } = await askedVersion();

    for (const who of ["agent-r", "agt_0123456789abcdef01234567", ""]) {
      await expect(console_.rejectItem(who, { item })).rejects.toThrow(/foreign key/);
      await expect(console_.rejectManifest(who, { manifest: hash })).rejects.toThrow(/foreign key/);
    }

    expect((await console_.pending()).map((p) => p.id)).toContain(item);
    expect((await console_.enableRequests()).map((r) => r.manifest)).toContain(hash);
  });

  test("a version waits no longer, cannot be approved or asked for again, and reads as rejected to its agent", async () => {
    const { m, hash } = await askedVersion();
    expect(await console_.humanStrategy(m.id)).toMatchObject({
      state: { state: "draft" },
      asked: true,
    });

    await console_.rejectManifest(HUMAN, { manifest: hash, reason: "reaches too many hosts" });

    // It waits no longer: the approvals list shows it below what waits, as rejected.
    expect((await console_.enableRequests()).filter((r) => r.manifest === hash)).toEqual([
      expect.objectContaining({ rejected: true }),
    ]);
    // Asked for no longer, and still a draft: nothing was ever approved.
    const human = await console_.humanStrategy(m.id);
    const agent = await console_.agentStrategy("agent-a", m.id);
    const listed = (await console_.agentStrategies("agent-a")).find((s) => s.id === m.id);
    for (const read of [human, agent, listed]) {
      expect(read).toMatchObject({ state: { state: "draft" }, asked: false });
    }
    expect(agent.versions).toEqual([
      expect.objectContaining({
        hash,
        approved: false,
        rejected: { at: expect.any(String), reason: "reaches too many hosts" },
      }),
    ]);
    const registration = await enableOf(m);
    expect(await refusal(console_.register({ registration, assertion: ASSERTION }))).toEqual([
      403,
      "a human rejected this version",
    ]);
    expect(await items("SELECT 1 FROM registrations WHERE strategy = $1", [m.id])).toEqual([]);
    expect(
      await refusal(console_.requestEnable("agent-a", { strategy: m.id, manifest: hash })),
    ).toEqual([403, "a human rejected this version; submit a new one to be reviewed"]);
    expect(await refusal(console_.rejectManifest(HUMAN, { manifest: hash }))).toEqual([
      400,
      "already rejected",
    ]);

    // A new version is asked for and reviewed as any other.
    const next = { ...m, title: "fewer hosts" } as Manifest;
    const again = await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: again.hash });
    expect((await console_.humanStrategy(m.id))?.asked).toBe(true);
  });

  test("a next version rejected leaves the approved one running", async () => {
    const { m, hash: h } = await askedVersion();
    const first = await enableOf(m);
    await console_.register({ registration: first, assertion: ASSERTION });
    await host.decision("applied", { strategy: m.id, registration: first.id });
    await main(
      "UPDATE strategies SET enabled = true, approved_hash = $2, approved_registration = $3 WHERE id = $1",
      [m.id, h, first.id],
    );
    await main(
      "INSERT INTO strategy_lifecycle (strategy, state, entered_at) VALUES ($1, 'running', now())",
      [m.id],
    );
    const next = { ...m, title: "the second version" } as Manifest;
    const asked = await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: asked.hash });
    expect(await console_.humanStrategy(m.id)).toMatchObject({
      state: { state: "running" },
      asked: true,
    });

    await console_.rejectManifest(HUMAN, { manifest: asked.hash });

    const read = await console_.agentStrategy("agent-a", m.id);
    expect(read).toMatchObject({ state: { state: "running" }, running: true, asked: false });
    expect(read.versions.find((v) => v.hash === h)?.rejected).toBeNull();
  });

  test("a version approved with a passkey, live, or never asked for is not rejected", async () => {
    const signed = await askedVersion();
    const registration = await enableOf(signed.m);
    await console_.register({ registration, assertion: ASSERTION });
    const quiet = hosted({ id: id("Agent") });
    const unasked = await console_.submitManifest("agent-a", { manifest: quiet });
    const live = remote({ id: id("Remote") });
    const liveHash = manifestHash(live as Manifest);
    await agentStrategy(store.mainAdmin, {
      id: live.id,
      agent: "agent-a",
      manifest: { hash: liveHash, body: live },
    });
    await main(
      "INSERT INTO enable_requests (strategy, manifest, requested_by) VALUES ($1, $2, 'agent-a')",
      [live.id, liveHash],
    );

    expect(await refusal(console_.rejectManifest(HUMAN, { manifest: signed.hash }))).toEqual([
      400,
      "already approved",
    ]);
    for (const h of [unasked.hash, liveHash]) {
      expect(await refusal(console_.rejectManifest(HUMAN, { manifest: h }))).toEqual([
        400,
        "no request waits for this version",
      ]);
    }
    expect((await refusal(console_.rejectManifest(HUMAN, { manifest: "cd".repeat(32) })))[0]).toBe(
      404,
    );
    expect(
      await main("SELECT target FROM web.rejection WHERE kind = 'manifest' AND target = ANY($1)", [
        [signed.hash, unasked.hash, liveHash],
      ]),
    ).toEqual([]);

    // Refused by the signer, the version waits again, and may be rejected.
    await host.decision("refused", { strategy: signed.m.id, registration: registration.id });
    await console_.rejectManifest(HUMAN, { manifest: signed.hash });
    expect((await console_.enableRequests()).filter((r) => r.manifest === signed.hash)).toEqual([
      expect.objectContaining({ rejected: true }),
    ]);
  });

  test("stands for good: no role changes or removes a rejection, and no engine role reads one", async () => {
    const { item } = await waitingOrder("agent-r");
    await console_.rejectItem(HUMAN, { item, reason: "no" });

    for (const statement of [
      "UPDATE web.rejection SET reason = 'yes'",
      "DELETE FROM web.rejection",
      "TRUNCATE web.rejection",
    ]) {
      await expect(asRole(store.mainAdmin, "arb_console", statement)).rejects.toThrow();
      await expect(main(statement)).rejects.toThrow(/append-only/);
    }
    for (const role of ["arb_supervisor", "arb_strategy"]) {
      await expect(asRole(store.mainAdmin, role, "SELECT 1 FROM web.rejection")).rejects.toThrow(
        /permission denied/,
      );
    }
    expect(await main("SELECT reason FROM web.rejection WHERE target = $1", [item])).toEqual([
      { reason: "no" },
    ]);
  });
});

describe("the console's roles", () => {
  test("cannot write an item or a receipt, or change or remove any row of the item store", async () => {
    const url = store.itemsAdmin;
    const refused = /permission denied/;
    await expect(
      asRole(
        url,
        "item_console",
        "INSERT INTO items (id, strategy, nonce, body, signature) VALUES (repeat('a', 64), 'S', 1, '{}', 's')",
      ),
    ).rejects.toThrow(refused);
    await expect(
      asRole(
        url,
        "item_console",
        "INSERT INTO receipts (seq, id, body, signature) VALUES (999, repeat('b', 64), '{}', 's')",
      ),
    ).rejects.toThrow(refused);
    const column = {
      items: "body",
      receipts: "body",
      approvals: "signature",
      registrations: "body",
      order_requests: "body",
      key_requests: "envelope",
    };
    for (const [table, c] of Object.entries(column)) {
      await expect(asRole(url, "item_console", `DELETE FROM ${table}`)).rejects.toThrow(refused);
      await expect(asRole(url, "item_console", `UPDATE ${table} SET ${c} = ${c}`)).rejects.toThrow(
        refused,
      );
    }
  });

  test("in the main database, append what agents submit and change nothing the engine keeps", async () => {
    const url = store.mainAdmin;
    const refused = /permission denied/;
    for (const table of [
      "strategies",
      "manifests",
      "code_bundles",
      "strategy_settings",
      "submissions",
      "enable_requests",
      "strategy_secrets",
      "strategy_panels",
      "strategy_commands",
    ]) {
      await expect(asRole(url, "arb_console", `DELETE FROM ${table}`)).rejects.toThrow(refused);
    }
    await expect(
      asRole(url, "arb_console", "UPDATE strategies SET enabled = true"),
    ).rejects.toThrow(refused);
    await expect(
      asRole(url, "arb_console", "UPDATE strategies SET approved_hash = NULL"),
    ).rejects.toThrow(refused);
    await expect(
      asRole(
        url,
        "arb_console",
        "INSERT INTO strategy_panels (strategy, panel) VALUES ('x', '{}')",
      ),
    ).rejects.toThrow(refused);
    await expect(asRole(url, "arb_console", "SELECT sealed FROM strategy_secrets")).rejects.toThrow(
      refused,
    );
    await expect(
      asRole(url, "arb_console", "SELECT public_info FROM strategy_secrets"),
    ).resolves.toBeTruthy();
    for (const table of ["orders", "trading_state", "strategy_accounts"]) {
      await expect(
        asRole(url, "arb_console", `UPDATE ${table} SET strategy = strategy`),
      ).rejects.toThrow();
    }
  });

  test("no engine role reaches the console's schema, and the console's own does not own it", async () => {
    for (const role of ["arb_supervisor", "arb_strategy"]) {
      for (const table of ["web.user", "web.apikey", "web.agent", "web.mcp_audit", "web.session"]) {
        await expect(asRole(store.mainAdmin, role, `SELECT 1 FROM ${table}`)).rejects.toThrow(
          /permission denied/,
        );
      }
    }
    const [{ owner }] = await main(
      "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'web'",
    );
    expect(owner).toBe(SCHEMA_OWNER);
    await expect(
      asRole(store.mainAdmin, "arb_console", "CREATE TABLE web.x (a int)"),
    ).rejects.toThrow(/permission denied/);
  });

  test("each side's migrations touch only their own schema", async () => {
    // The console's owner holds only what is in its schemas, and may change no engine table.
    const owned = await main(
      "SELECT DISTINCT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
        "WHERE pg_get_userbyid(c.relowner) = $1 AND n.nspname <> 'pg_toast' ORDER BY 1",
      [SCHEMA_OWNER],
    );
    expect(owned.map((r) => r.nspname)).toEqual(["web", "web_migrations"]);
    const foreign = await main(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
        "WHERE n.nspname IN ('web', 'web_migrations') AND pg_get_userbyid(c.relowner) <> $1",
      [SCHEMA_OWNER],
    );
    expect(foreign).toEqual([]);
    const [{ can }] = await main(
      "SELECT bool_or(has_table_privilege($1, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')) AS can " +
        "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'",
      [SCHEMA_OWNER],
    );
    expect(can).toBe(false);
    // The engine's SQL files never name the console's schema.
    const dir = new URL("../../engine/src/arb/store/migrations/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql"))) {
      expect(readFileSync(new URL(file, dir), "utf8")).not.toMatch(/\bweb\./);
    }
    // And the console's never name a table outside it.
    const web = new URL("../drizzle/", import.meta.url);
    for (const file of readdirSync(web).filter((f) => f.endsWith(".sql"))) {
      const text = readFileSync(new URL(file, web), "utf8");
      for (const table of text.matchAll(
        /(?:TABLE|ON|INTO|REFERENCES)\s+("?[a-z_]+"?\.)?"?([a-z_]+)"?/g,
      )) {
        if (["SCHEMA", "SEQUENCE"].includes(table[2].toUpperCase())) continue;
        expect([`"web".`, "web.", undefined], `${file}: ${table[0]}`).toContain(table[1]);
      }
    }
  });
});

describe("a strategy's lifecycle, as the human and its agent read it", () => {
  /** Read the same from the human's console, the agent's strategy and the agent's list. */
  async function stateOf(s: ConsoleService, strategy: string) {
    const human = await s.humanStrategy(strategy);
    const agent = await s.agentStrategy("agent-a", strategy);
    const listed = (await s.agentStrategies("agent-a")).find((x) => x.id === strategy);
    for (const read of [agent, listed]) {
      expect([read?.state, read?.running, read?.asked]).toEqual([
        human?.state,
        human?.running,
        human?.asked,
      ]);
    }
    return { state: human?.state, running: human?.running, asked: human?.asked };
  }
  // The supervisor applies a registration it verified: played by writing its row.
  const supervisor = (strategy: string, enabled: boolean, approved: string, registration: string) =>
    main(
      "UPDATE strategies SET enabled = $2, approved_hash = $3, approved_registration = $4 " +
        "WHERE id = $1",
      [strategy, enabled, approved, registration],
    );
  // The supervisor's lifecycle stores a state: played by writing its row.
  const stored = (strategy: string, state: string, restartAt: string | null = null) =>
    main(
      "INSERT INTO strategy_lifecycle (strategy, state, entered_at, restart_at) " +
        "VALUES ($1, $2, '2026-12-09T00:00:00Z', $3) ON CONFLICT (strategy) DO UPDATE SET " +
        "state = EXCLUDED.state, restart_at = EXCLUDED.restart_at",
      [strategy, state, restartAt],
    );
  async function submitted() {
    const m = hosted({ id: id("Agent") });
    await console_.submitBundle("agent-a", { bundle: BUNDLE });
    await console_.submitManifest("agent-a", { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    return m as unknown as Manifest;
  }

  test("reads what the supervisor stored, and whether a version waits for approval", async () => {
    const s = service();
    const m = await submitted();
    const h = manifestHash(m);
    const since = "2026-12-09T00:00:00.000Z";
    expect(await stateOf(s, m.id)).toEqual({
      state: { state: "draft" },
      running: false,
      asked: false,
    });

    await console_.requestEnable("agent-a", { strategy: m.id, manifest: h });
    expect(await stateOf(s, m.id)).toMatchObject({ state: { state: "draft" }, asked: true });

    // Signed, held by the signer and applied by the supervisor: what runs is the lifecycle's.
    const signed = await enableOf(m);
    await console_.register({ registration: signed, assertion: ASSERTION });
    const about = { strategy: m.id, registration: signed.id };
    await host.decision("held", about, { hold_ends: "2026-12-09T00:10:00Z" });
    await supervisor(m.id, true, h, signed.id);
    // Approved once, nothing stored yet: off, until the supervisor writes.
    expect(await stateOf(s, m.id)).toEqual({
      state: { state: "off" },
      running: false,
      asked: false,
    });
    await stored(m.id, "starting");
    expect(await stateOf(s, m.id)).toEqual({
      state: { state: "starting", since },
      running: true,
      asked: false,
    });
    // The approval's own course is the approval machine's: in the registration.
    expect((await s.humanStrategy(m.id))?.registration?.decision).toEqual({
      status: "held",
      hold_ends: "2026-12-09T00:10:00Z",
    });

    await stored(m.id, "running");
    const next = { ...m, title: "the next version" };
    await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: manifestHash(next) });
    expect(await stateOf(s, m.id)).toEqual({
      state: { state: "running", since },
      running: true,
      asked: true,
    });

    await stored(m.id, "restarting", "2026-12-09T00:00:05Z");
    expect(await stateOf(s, m.id)).toMatchObject({
      state: { state: "restarting", since, restartAt: "2026-12-09T00:00:05.000Z" },
      running: true,
    });

    await stored(m.id, "off");
    expect(await stateOf(s, m.id)).toMatchObject({
      state: { state: "off", since },
      running: false,
    });
  });

  test("a second version's approval is the approval machine's; what runs stays as stored (#48 B7)", async () => {
    const s = service();
    const m = await submitted();
    const h = manifestHash(m);
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: h });
    const first = await enableOf(m);
    await console_.register({ registration: first, assertion: ASSERTION });
    await host.decision("applied", { strategy: m.id, registration: first.id });
    await supervisor(m.id, true, h, first.id);
    await stored(m.id, "running");

    const next = { ...m, title: "the second version" } as Manifest;
    const hNext = manifestHash(next);
    await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: hNext });
    expect(await stateOf(s, m.id)).toMatchObject({ state: { state: "running" }, asked: true });

    // The human signs the second version on the console; the signer holds it.
    const second = await enableOf(next);
    await console_.register({ registration: second, assertion: ASSERTION });
    await host.decision(
      "held",
      { strategy: m.id, registration: second.id },
      { hold_ends: "2026-12-09T01:00:00Z" },
    );
    // Each version's approval as the approvals list reads it: the first signed and applied, the
    // second signed and held.
    const approvals = new Map(
      (await s.enableRequests())
        .filter((r) => r.strategy === m.id)
        .map((r) => [r.manifest, r.approval?.decision?.status]),
    );
    expect(approvals).toEqual(
      new Map([
        [h, "applied"],
        [hNext, "held"],
      ]),
    );
    // The first version keeps running through the hold: nothing the console derives says otherwise.
    expect(await stateOf(s, m.id)).toMatchObject({ state: { state: "running" }, running: true });
  });

  test("a newer version closes the one waiting: its enable is refused and it waits no longer", async () => {
    const m = await submitted();
    const h = manifestHash(m);
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: h });
    const next = { ...m, title: "the newer version" } as Manifest;
    await console_.submitManifest("agent-a", { manifest: next });

    const old = await enableOf(m);
    expect(await refusal(console_.register({ registration: old, assertion: ASSERTION }))).toEqual([
      403,
      "v1 was overtaken by v2: only the newest version may be enabled",
    ]);
    const asked = (await console_.enableRequests()).find((r) => r.manifest === h);
    expect(asked).toMatchObject({ latest: false, version: 1, newest: { version: 2 } });
    expect((await console_.names())[m.id]).toEqual({ name: "the newer version", newest: 2 });
    expect((await refusal(console_.rejectManifest("u1", { manifest: h })))[1]).toBe(
      "no request waits for this version",
    );
    await console_.register({ registration: await enableOf(next), assertion: ASSERTION });
  });
});

describe("starting a strategy from a template (#48 B5)", () => {
  const form = (over: Partial<TemplateForm> = {}): TemplateForm => ({
    template: "sma_strike",
    id: id("SmaStrike"),
    title: "Sell two-week BTC options at the 30-day average",
    description: "",
    ...over,
  });

  test("stores the bundle, manifest and enable request as the signed-in human", async () => {
    const by = humanSubmitter("user_b5");
    const f = form();
    const { hash } = await startFromTemplateAs(console_, by, f);

    const [strategy] = await main(
      "SELECT kind, agent, subaccount, subaccount_uid, enabled FROM strategies WHERE id = $1",
      [f.id],
    );
    // Where it trades is chosen when a human enables it.
    expect(strategy).toEqual({
      kind: "agent",
      agent: by,
      subaccount: null,
      subaccount_uid: null,
      enabled: false,
    });
    const [manifest] = await main("SELECT body, submitted_by FROM manifests WHERE hash = $1", [
      hash,
    ]);
    expect(manifest?.submitted_by).toBe(by);
    const body = manifest?.body as Manifest & { code: { hash: string } };
    expect(manifestHash(body)).toBe(hash);
    expect(body).toMatchObject({ id: f.id, title: f.title });
    expect(
      await main("SELECT count(*)::int AS n FROM code_bundles WHERE hash = $1", [body.code.hash]),
    ).toEqual([{ n: 1 }]);
    expect(
      await main("SELECT manifest, requested_by FROM enable_requests WHERE strategy = $1", [f.id]),
    ).toEqual([{ manifest: hash, requested_by: by }]);
    // What the review page lists for a passkey; nothing is approved or live.
    expect(await console_.enableRequests()).toContainEqual(
      expect.objectContaining({ strategy: f.id, manifest: hash, live: false }),
    );
  });

  test("writes nothing for a name another strategy has", async () => {
    const theirs = form();
    await startFromTemplateAs(console_, humanSubmitter("user_b5"), theirs);
    const f = form({ id: theirs.id, title: "Mine" });

    await expect(startFromTemplateAs(console_, humanSubmitter("user_b6"), f)).rejects.toThrow(
      `strategy id ${theirs.id} is taken`,
    );
    expect(
      await main("SELECT count(*)::int AS n FROM manifests WHERE strategy = $1", [f.id]),
    ).toEqual([{ n: 1 }]);
  });
});

describe("starting a data source from a template (2026-12-17)", () => {
  test("stores a source manifest as the signed-in human, waiting for review as a data source", async () => {
    const by = humanSubmitter("user_src");
    const templates = {
      quotes: {
        id: "quotes",
        type: "source" as const,
        title: "领口报价",
        description: "每五分钟读一次期权报价",
        entry: "quotes:Quotes",
        files: { "quotes.py": "class Quotes: ...\n" },
        hosts: ["www.deribit.com"],
        run: { every_secs: 300 },
      },
    };
    const f = { template: "quotes", id: id("Quotes"), title: "领口报价", description: "" };
    const { hash } = await startFromTemplateAs(console_, by, f, templates);

    const [stored] = await main("SELECT body, submitted_by FROM manifests WHERE hash = $1", [hash]);
    expect(stored).toMatchObject({
      submitted_by: by,
      body: {
        type: "source_manifest",
        id: f.id,
        run: { every_secs: 300 },
        code: { entry: "quotes:Quotes", hosts: ["www.deribit.com"] },
      },
    });
    expect(stored?.body).not.toHaveProperty("read_key");
    expect(
      await main("SELECT kind, agent, item_public_key, enabled FROM strategies WHERE id = $1", [
        f.id,
      ]),
    ).toEqual([{ kind: "agent", agent: by, item_public_key: null, enabled: false }]);
    expect((await console_.listStrategies()).find((s) => s.id === f.id)).toMatchObject({
      source: true,
      asked: true,
    });
    expect(await console_.enableRequests()).toContainEqual(
      expect.objectContaining({ strategy: f.id, manifest: hash, live: false }),
    );
  });
});

describe("a human's resume, from the strategies page", () => {
  test("shows what the signer tightened, and writes a resume only for what it shows", async () => {
    await items(
      "INSERT INTO signer_status (state, reason) VALUES ('tighten_only', 'local storage was lost')",
    );
    expect(await console_.resumable()).toEqual({
      signer: { state: "tighten_only", reason: "local storage was lost" },
    });

    // Signed for a reason other than the current one: nothing is written.
    const stale = await buildSignerResume("an older reason");
    expect(await refusal(console_.resume({ resume: stale, assertion: ASSERTION }))).toEqual([
      400,
      "the state has changed since",
    ]);
    const forged = { ...(await buildSignerResume("local storage was lost")), id: "ab".repeat(32) };
    expect((await refusal(console_.resume({ resume: forged, assertion: ASSERTION })))[1]).toMatch(
      /not a resume/,
    );
    // The engine keeps no trading state a human resumes any more.
    const engine = {
      ...forged,
      body: { ...forged.body, target: "engine", strategy: "a", state: "HALTED" },
    };
    expect((await refusal(console_.resume({ resume: engine, assertion: ASSERTION })))[1]).toMatch(
      /not a resume/,
    );

    const signer = await buildSignerResume("local storage was lost");
    await console_.resume({ resume: signer, assertion: ASSERTION });
    expect(
      await items("SELECT id, target, credential_id FROM resumes WHERE id = $1", [signer.id]),
    ).toEqual([{ id: signer.id, target: "signer", credential_id: "cred" }]);
  });
});

describe("a strategy's commands from the run page (#86)", () => {
  const live = async () => {
    const strategy = id("Live");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: "agent-a" });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [strategy]);
    return strategy;
  };
  const press = async (strategy: string, command = "close", data: string | null = null) => {
    const r = await buildCommandRequest(strategy, command, data, "立刻平仓");
    await console_.commandRequest({ request: r, assertion: ASSERTION });
    return r;
  };
  /** What a strategy's warden publishes of its commands, as the strategy declared them. */
  const declare = (strategy: string) =>
    asAdmin(
      as(store.mainAdmin, "arb_strategy"),
      "INSERT INTO strategy_panels (strategy, panel) VALUES ($1, $2)",
      [
        strategy,
        JSON.stringify({
          defaults: [],
          commands: [
            {
              command: "leverage",
              description: "杠杆",
              current: "1 倍",
              inline_keyboard: [[{ text: "2 倍", callback_data: "2" }]],
            },
          ],
        }),
      ],
    );

  test("stores a signed press of a default command for a live strategy only", async () => {
    const strategy = await live();
    const first = await press(strategy);
    expect(
      await items("SELECT id, strategy, credential_id FROM command_requests WHERE id = $1", [
        first.id,
      ]),
    ).toEqual([{ id: first.id, strategy, credential_id: "cred" }]);

    const off = id("Off");
    await agentStrategy(store.mainAdmin, { id: off, agent: "agent-a" });
    const notLive = await buildCommandRequest(off, "close", null, "立刻平仓");
    expect(
      await refusal(console_.commandRequest({ request: notLive, assertion: ASSERTION })),
    ).toEqual([400, `${off} is not a live strategy`]);
    const forged = { ...first, id: "ab".repeat(32) };
    expect(
      (await refusal(console_.commandRequest({ request: forged, assertion: ASSERTION })))[1],
    ).toMatch(/not a command request/);

    // Only the supervisor hands a press over, after verifying the passkey itself.
    await expect(
      asRole(
        store.main,
        "arb_console",
        `INSERT INTO strategy_commands (request, strategy, command) VALUES ('${hex("c")}', '${strategy}', 'close')`,
      ),
    ).rejects.toThrow(/permission denied/);
  });

  test("shows what the strategy declared, and takes only a command it declared", async () => {
    const strategy = await live();
    expect((await console_.commands(strategy)).panel).toBeNull();
    expect(
      await refusal(
        console_.commandRequest({
          request: await buildCommandRequest(strategy, "leverage", "2", "杠杆 2 倍"),
          assertion: ASSERTION,
        }),
      ),
    ).toEqual([400, `${strategy} has no command leverage`]);

    await declare(strategy);
    const shown = await console_.commands(strategy);
    expect(shown.panel?.commands.map((c) => [c.command, c.current])).toEqual([
      ["leverage", "1 倍"],
    ]);
    const chosen = await press(strategy, "leverage", "2");
    // The defaults stay pressable whatever the strategy declared.
    await press(strategy, "pause");
    expect((await console_.commands(strategy)).requests.map((r) => [r.id, r.command])).toEqual([
      [expect.any(String), "pause"],
      [chosen.id, "leverage"],
    ]);
    // The console only reads what a warden publishes.
    await expect(
      asRole(
        store.main,
        "arb_console",
        `DELETE FROM strategy_panels WHERE strategy = '${strategy}'`,
      ),
    ).rejects.toThrow(/permission denied/);
  });

  test("records an undo once, without a signature, and shows the press as undone", async () => {
    const strategy = await live();
    const r = await press(strategy);
    await console_.undoRequest(r.id, "console:user-1");
    await console_.undoRequest(r.id, "console:user-2");
    expect(
      await items("SELECT request, undone_by FROM request_undos WHERE request = $1", [r.id]),
    ).toEqual([{ request: r.id, undone_by: "console:user-1" }]);
    expect((await console_.commands(strategy)).requests).toEqual([
      expect.objectContaining({ id: r.id, command: "close", undone: true }),
    ]);
    expect(await refusal(console_.undoRequest("not-an-id", "console:user-1"))).toEqual([
      400,
      "not a request id",
    ]);
  });

  test("lists the orders the signer holds after approval, and undoes only one it still holds", async () => {
    const strategy = id("Remote");
    const expires_at = new Date(Date.now() + 60_000).toISOString();
    const ts = new Date().toISOString();
    const held = await host.place(strategy, "req-00000011", { kind: "open" }, { expires_at });
    const placed = await host.place(strategy, "req-00000012", { kind: "open" }, { expires_at });
    const waiting = await host.place(strategy, "req-00000014", { kind: "open" }, { expires_at });
    await host.receipt(held, "accepted", { ts });
    await host.receipt(placed, "accepted", { ts });
    await host.receipt(placed, "sent", { ts });

    const mine = (list: { id: string }[]) =>
      list.map((h) => h.id).filter((x) => [held, placed, waiting].includes(x));
    const before = await console_.held();
    expect(mine(before.items)).toEqual([held]);
    expect(before.items.find((h) => h.id === held)).toEqual(
      expect.objectContaining({ approvedAt: ts, undone: false }),
    );
    expect(before.holdSecs).toBeGreaterThan(0);

    for (const other of [placed, waiting]) {
      expect(await refusal(console_.undoApproval(other, "console:user-1"))).toEqual([
        400,
        "this order is no longer in its hold",
      ]);
    }
    expect(await refusal(console_.undoApproval("not-an-id", "console:user-1"))).toEqual([
      400,
      "bad item id",
    ]);
    await console_.undoApproval(held, "console:user-1");
    await console_.undoApproval(held, "console:user-2");
    expect(
      await items("SELECT request, undone_by FROM request_undos WHERE request = ANY($1)", [
        [held, placed, waiting],
      ]),
    ).toEqual([{ request: held, undone_by: "console:user-1" }]);
    expect((await console_.held()).items.find((h) => h.id === held)?.undone).toBe(true);

    // Once the signer voids it, it leaves the list.
    await host.receipt(held, "voided", { ts, detail: "approval undone" });
    expect(mine((await console_.held()).items)).toEqual([]);
  });

  test("shows what the supervisor said became of a press, and the strategy's answer", async () => {
    const strategy = await live();
    const r = await press(strategy);
    expect((await console_.commands(strategy)).requests).toEqual([
      expect.objectContaining({ id: r.id, command: "close", outcomes: {}, reply: null }),
    ]);
    const insert =
      "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, $3, $4, $5)";
    await asAdmin(as(store.itemsAdmin, "item_supervisor"), insert, [
      r.id,
      strategy,
      "supervisor",
      "applied",
      null,
    ]);
    // As the supervisor hands it over and the strategy's warden answers it.
    await asAdmin(
      as(store.mainAdmin, "arb_supervisor"),
      "INSERT INTO strategy_commands (request, strategy, command) VALUES ($1, $2, 'close')",
      [r.id, strategy],
    );
    await asAdmin(
      as(store.mainAdmin, "arb_strategy"),
      "UPDATE strategy_commands SET taken_at = now(), reply = $2, answered_at = now() WHERE request = $1",
      [r.id, JSON.stringify({ text: "已请求平掉 1 个持仓，每笔平仓等你签名" })],
    );
    const [shown] = (await console_.commands(strategy)).requests;
    expect(shown.outcomes).toEqual({
      supervisor: { outcome: "applied", reason: null, at: expect.any(String) },
    });
    expect(shown.reply).toEqual({ text: "已请求平掉 1 个持仓，每笔平仓等你签名" });
    // The console only reads them.
    await expect(
      asAdmin(as(store.itemsAdmin, "item_console"), insert, [
        r.id,
        strategy,
        "supervisor",
        "undone",
        null,
      ]),
    ).rejects.toThrow(/permission denied/);
  });

  test("keeps the latest four presses, newest first", async () => {
    const strategy = await live();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await press(strategy)).id);
    expect((await console_.commands(strategy)).requests.map((r) => r.id)).toEqual(
      ids.slice(1).reverse(),
    );
  });
});

describe("the passkey page", () => {
  test("shows the approval passkey each verifier says it was deployed with, which it cannot change", async () => {
    expect(await console_.approvalPasskeys()).toEqual({ engine: null, signer: null });

    // As each one writes it when it starts: the supervisor before it has a passkey, the signer
    // with one.
    await asRole(
      store.mainAdmin,
      "arb_supervisor",
      "INSERT INTO approval_passkey (credential_id) VALUES (NULL)",
    );
    await asRole(
      store.itemsAdmin,
      "item_signer",
      "INSERT INTO signer_passkey (credential_id) VALUES ('cred-1')",
    );
    expect(await console_.approvalPasskeys()).toEqual({
      engine: { credentialId: null },
      signer: { credentialId: "cred-1" },
    });

    await asRole(
      store.mainAdmin,
      "arb_supervisor",
      "INSERT INTO approval_passkey (credential_id) VALUES ('cred-1') ON CONFLICT (one) DO UPDATE SET credential_id = EXCLUDED.credential_id",
    );
    expect((await console_.approvalPasskeys()).engine).toEqual({ credentialId: "cred-1" });

    const refused = /permission denied/;
    await expect(
      asRole(store.mainAdmin, "arb_console", "UPDATE approval_passkey SET credential_id = 'x'"),
    ).rejects.toThrow(refused);
    await expect(
      asRole(store.itemsAdmin, "item_console", "UPDATE signer_passkey SET credential_id = 'x'"),
    ).rejects.toThrow(refused);
  });
});

describe("the run board (#72)", () => {
  test("lists no strategy that only waits for review or is only drafted", async () => {
    await console_.submitBundle("agent-w", { bundle: BUNDLE });
    const asked = hosted({ id: id("Asked") });
    const { hash } = await console_.submitManifest("agent-w", { manifest: asked });
    await console_.requestEnable("agent-w", { strategy: asked.id, manifest: hash });
    const drafted = hosted({ id: id("Drafted") });
    await console_.submitManifest("agent-w", { manifest: drafted });

    const listed = (await console_.runBoard()).strategies;
    expect(listed.some((s) => s.id === asked.id)).toBe(false);
    expect(listed.some((s) => s.id === drafted.id)).toBe(false);
    // It waits for the human under what needs them instead.
    expect((await console_.enableRequests()).some((r) => r.strategy === asked.id)).toBe(true);
  });

  test("reads each live strategy's report, and the position an order waiting for approval moves", async () => {
    const strategy = id("Run");
    const m = remote({ id: strategy });
    await agentStrategy(store.mainAdmin, {
      id: strategy,
      agent: "agent-run",
      manifest: { hash: hashOf(m), body: m },
    });
    const report = {
      version: 1,
      summary: "持有 2 张空单",
      state: "持仓中",
      positions: [{ instrument: "BTC-USD-PERP", side: "short", size: { value: 2, kind: "count" } }],
    };
    // As its warden keeps them: the last good report, and a beat each minute.
    await main(
      "INSERT INTO strategy_reports (strategy, report, made_at, beat_at) " +
        "VALUES ($1, $2, '2026-12-09T11:50:00Z', '2026-12-09T11:59:00Z')",
      [strategy, JSON.stringify(report)],
    );
    const order = { instrument: "BTC-USD-PERP", side: "buy", size: "1", price: "100" };
    const open = await host.place(strategy, "o1", { kind: "open", order });
    const reprice = await host.place(strategy, "o2", {
      kind: "reprice",
      parent: open,
      price: "99",
    });
    const close = await host.place(strategy, "o3", { kind: "close", order });
    const yesterday = await host.place(strategy, "o4", { kind: "open", order });
    await host.receipt(open, "accepted", { ts: "2026-12-09T01:00:00Z" });
    await host.receipt(open, "filled", {
      ts: "2026-12-09T01:00:05Z",
      fill: { size: "1", avg_price: "100" },
    });
    await host.receipt(reprice, "accepted", { ts: "2026-12-09T02:00:00Z" });
    await host.receipt(close, "accepted", { ts: "2026-12-09T03:00:00Z" });
    await host.receipt(yesterday, "accepted", { ts: "2026-12-08T23:59:59Z" });

    const facts = await console_.runBoard(new Date("2026-12-09T12:00:00Z"));
    // Beside an order waiting for approval: the position it moves, as the strategy reported it.
    const waiting = await host.place(
      strategy,
      "o5",
      { kind: "close", order },
      { expires_at: new Date(Date.now() + 60_000).toISOString() },
    );
    expect(await console_.pendingContext(waiting)).toEqual({
      position: { before: "-2", after: "-1" },
    });
    expect(facts.strategies.find((s) => s.id === strategy)).toMatchObject({ beatSecs: 60 });
    expect(facts.reports.find((r) => r.strategy === strategy)).toEqual({
      strategy,
      report,
      madeAt: "2026-12-09T11:50:00.000Z",
      beatAt: "2026-12-09T11:59:00.000Z",
    });

    // One row per order, newest first, with its latest receipt; a reprice shows its parent's
    // order at its own price.
    const recent = await console_.recentOrders(strategy);
    expect(recent.map((r) => [r.kind, r.status, r.side, r.size, r.price])).toEqual([
      ["open", "accepted", "buy", "1", "100"],
      ["close", "accepted", "buy", "1", "100"],
      ["reprice", "accepted", "buy", "1", "99"],
      ["open", "filled", "buy", "1", "100"],
    ]);
    expect(recent[3]).toMatchObject({
      instrument: "BTC-USD-PERP",
      fill: { size: "1", avg_price: "100" },
    });
    expect((await refusal(console_.recentOrders("not a name")))[0]).toBe(404);
  });

  test("刷新 asks a strategy for a new report without a passkey, and writes nothing else", async () => {
    const strategy = id("Ask");
    const m = remote({ id: strategy });
    await agentStrategy(store.mainAdmin, {
      id: strategy,
      agent: "agent-ask",
      manifest: { hash: hashOf(m), body: m },
    });
    const asked = async () =>
      (
        await main("SELECT refresh_asked_at FROM strategy_reports WHERE strategy = $1", [strategy])
      )[0]?.refresh_asked_at as Date | undefined;
    expect(await asked()).toBeUndefined();
    await console_.askReport(strategy);
    const first = await asked();
    expect(first).toBeInstanceOf(Date);
    await console_.askReport(strategy);
    expect((await asked())!.getTime()).toBeGreaterThanOrEqual(first!.getTime());
    expect((await refusal(console_.askReport("not a name")))[0]).toBe(404);
    expect((await refusal(console_.askReport(id("Nobody"))))[0]).toBe(404);
    // The report is the strategy's own word: the console cannot write it.
    await expect(
      asRole(store.mainAdmin, "arb_console", "UPDATE strategy_reports SET report = '{}'"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("where a strategy trades, and the key library (2026-12-12)", () => {
  const HUMAN = "human-library";
  const LIBRARY = vector("library_key.json") as {
    private_keys_pkcs8: Record<"signer" | "supervisor", string>;
  };
  const spki = (pkcs8: string) =>
    createPublicKey(
      createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" }),
    )
      .export({ format: "der", type: "spki" })
      .toString("base64");
  const recipients = {
    signer: spki(LIBRARY.private_keys_pkcs8.signer),
    supervisor: spki(LIBRARY.private_keys_pkcs8.supervisor),
  };
  beforeAll(async () => {
    await main("INSERT INTO web.user (id, name, email) VALUES ($1, 'Human', 'lib@example.com')", [
      HUMAN,
    ]);
  });

  test("the human chooses where a strategy trades; an agent asking to enable it cannot", async () => {
    const m = hosted({ id: id("Env") }) as unknown as Manifest;
    await console_.submitBundle("agent-env", { bundle: BUNDLE });
    const { hash } = await console_.submitManifest("agent-env", { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);

    await console_.requestEnable("agent-env", { strategy: m.id, manifest: hash, env: "live" });
    const enable = await enableOf(m);
    await console_.register({ registration: enable, assertion: ASSERTION });
    const { env: _, ...body } = enable.body;
    const unnamed = { id: await itemHash(body), body };

    const asked = await main("SELECT * FROM enable_requests WHERE strategy = $1", [m.id]);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0])).not.toContain("live");
    const stored = await items("SELECT body FROM registrations WHERE strategy = $1", [m.id]);
    expect(stored.map((r) => r.body.env)).toEqual(["demo"]);
    expect(
      (await refusal(console_.register({ registration: unnamed, assertion: ASSERTION })))[1],
    ).toMatch(/^not a registration/);
  });

  test("offers only the keys their holders reported for the environment chosen", async () => {
    const m = hosted({ id: id("Env") }) as unknown as Manifest;
    const uid = String(448_900_000 + ++n);
    await reported("supervisor", hex("1"), uid, "demo");
    await reported("signer", hex("2"), uid, "demo");
    await reported("supervisor", hex("3"), uid, "live");

    const { keys } = await console_.library();
    const offered = (env: "demo" | "live") => {
      const c = enableChoice(m.id, env, keys);
      const ours = (k: { keyId: string }) => [hex("1"), hex("2"), hex("3")].includes(k.keyId);
      return {
        trade: c.trade.filter(ours).map((k) => k.keyId),
        read: c.read.filter(ours).map((k) => k.keyId),
      };
    };

    expect(offered("demo")).toEqual({ trade: [hex("2")], read: [hex("1")] });
    expect(offered("live")).toEqual({ trade: [], read: [hex("3")] });
    // OKX reported the trade key bound to no IP, which the library page shows (未绑 IP).
    expect(keys.find((k) => k.keyId === hex("2"))?.ipBound).toBe(false);
  });

  test("stores the enable with the two keys and their subaccount, for the holders to check again", async () => {
    const m = hosted({ id: id("Env") }) as unknown as Manifest;
    await console_.submitBundle("agent-env", { bundle: BUNDLE });
    await console_.submitManifest("agent-env", { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    const keys = await libraryPair("live");
    const enable = await buildEnable(m, ITEM_KEY, "live", keys);

    await console_.register({ registration: enable, assertion: ASSERTION });

    const [stored] = await items("SELECT body FROM registrations WHERE id = $1", [enable.id]);
    expect(stored.body).toMatchObject({
      env: "live",
      keys: { trade: keys.trade.keyId, read: keys.read.keyId },
      subaccount_uid: keys.trade.uid,
    });
  });

  test("adds a key as one request for its holder, sealed, with nothing of the key in the clear", async () => {
    const KEY = { apiKey: "fake-api-key-1", secret: "fake-secret-1", passphrase: "fake-pass-1" };
    const trade = await buildLibraryAdd("trade", KEY, recipients);
    const read = await buildLibraryAdd("read", { ...KEY, apiKey: "fake-api-key-2" }, recipients);

    await console_.addLibraryKey(HUMAN, { request: trade, assertion: ASSERTION, name: " 主交易 " });
    await console_.addLibraryKey(HUMAN, { request: read, assertion: ASSERTION, name: "主只读" });
    const rows = await items(
      "SELECT id, role, recipient, body, envelope FROM key_requests WHERE id = ANY($1) ORDER BY pos",
      [[trade.id, read.id]],
    );
    const { keys } = await console_.library();
    const listed = keys.filter((k) => [trade.body.key_id, read.body.key_id].includes(k.keyId));

    expect(rows.map((r) => [r.role, r.recipient, r.envelope.recipient])).toEqual([
      ["library", "signer", "signer"],
      ["library", "supervisor", "supervisor"],
    ]);
    for (const part of [...Object.values(KEY), "fake-api-key-2"])
      expect(JSON.stringify(rows)).not.toContain(part);
    expect(listed.map((k) => [k.name, k.holder, k.state])).toEqual([
      ["主交易", "signer", "pending"],
      ["主只读", "supervisor", "pending"],
    ]);
    expect(
      (
        await refusal(
          console_.addLibraryKey(HUMAN, {
            request: trade,
            assertion: ASSERTION,
            name: "长".repeat(65),
          }),
        )
      )[0],
    ).toBe(400);
    const swapped = { ...trade, body: { ...trade.body, recipient: "supervisor" } };
    expect(
      (
        await refusal(
          console_.addLibraryKey(HUMAN, { request: swapped, assertion: ASSERTION, name: "x" }),
        )
      )[0],
    ).toBe(400);
  });

  describe("the names on the key library page", () => {
    const KEY = { apiKey: "fake-api-key-n", secret: "fake-secret-n", passphrase: "fake-pass-n" };
    const shown = async (keyId: string) => {
      const k = (await console_.library()).keys.find((x) => x.keyId === keyId);
      return k === undefined ? undefined : keyName(k);
    };

    test("shows a key added without a name by a short id, then by its note at OKX", async () => {
      const read = await buildLibraryAdd("read", { ...KEY, apiKey: "fake-api-key-n1" }, recipients);
      const keyId = read.body.key_id;

      await console_.addLibraryKey(HUMAN, { request: read, assertion: ASSERTION, name: "  " });
      const before = await shown(keyId);
      await reported("supervisor", keyId, String(448_900_000 + ++n), "demo");

      expect(before).toBe(keyId.slice(0, 12));
      // The fake holder reports every key with the OKX note "note".
      expect(await shown(keyId)).toBe("note");
    });

    test("shows the name the human typed over the key's note at OKX", async () => {
      const trade = await buildLibraryAdd(
        "trade",
        { ...KEY, apiKey: "fake-api-key-n2" },
        recipients,
      );
      const keyId = trade.body.key_id;

      await console_.addLibraryKey(HUMAN, { request: trade, assertion: ASSERTION, name: "主交易" });
      await reported("signer", keyId, String(448_900_000 + ++n), "demo");

      expect(await shown(keyId)).toBe("主交易");
    });

    test("keeps a rename, asks no holder for it, and an empty rename falls back to the note", async () => {
      const keyId = sha256(`renamed ${++n}`);
      await reported("supervisor", keyId, String(448_900_000 + n), "demo");
      const asked = async () =>
        (await items("SELECT count(*)::int AS n FROM key_requests", []))[0].n as number;
      const requests = await asked();

      await console_.renameLibraryKey(HUMAN, { keyId, holder: "supervisor", name: " 备用只读 " });
      const renamed = await shown(keyId);
      await console_.renameLibraryKey(HUMAN, { keyId, holder: "supervisor", name: "" });

      expect(renamed).toBe("备用只读");
      expect(await shown(keyId)).toBe("note");
      expect(await asked()).toBe(requests);
      expect(
        (
          await refusal(
            console_.renameLibraryKey(HUMAN, { keyId: "x", holder: "signer", name: "a" }),
          )
        )[0],
      ).toBe(400);
    });

    test("titles a sub-account's keys by the name the human gave it, and by its uid without one", async () => {
      const keys = await libraryPair();
      const uid = keys.trade.uid ?? "";
      const title = async () => {
        const { keys: all, subaccounts } = await console_.library();
        return libraryGroups(all, subaccounts).find((g) => g.uid === uid)?.name ?? null;
      };

      const unnamed = await title();
      await console_.nameSubaccount(HUMAN, { uid, name: "期权卖方" });
      const named = await title();
      const names = await console_.subaccountNames();
      await console_.nameSubaccount(HUMAN, { uid, name: "" });

      expect(unnamed).toBeNull();
      expect(named).toBe("期权卖方");
      expect(subaccountTitle(uid, names)).toBe("期权卖方");
      expect(await title()).toBeNull();
      expect((await refusal(console_.nameSubaccount(HUMAN, { uid: "12ab", name: "x" })))[0]).toBe(
        400,
      );
    });
  });
});

describe("a data source (2026-12-17)", () => {
  const AGENT = "agent-source";
  const OUTCOME =
    "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, 'supervisor', $3, $4)";
  const said = (request: string, strategy: string, outcome: string, reason: string | null = null) =>
    asAdmin(as(store.itemsAdmin, "item_supervisor"), OUTCOME, [request, strategy, outcome, reason]);

  /** A source an agent submitted, with its code stored. */
  const submitted = async (over: Record<string, unknown> = {}) => {
    const raw = source({ id: id("Source"), ...over });
    await console_.submitBundle(AGENT, { bundle: BUNDLE });
    const { hash } = await console_.submitManifest(AGENT, { manifest: raw });
    return { raw, hash, manifest: readSourceManifest(raw)!, id: raw.id as string };
  };
  const send = (request: unknown) => console_.sourceEnable({ request, assertion: ASSERTION });
  /** As the supervisor records a source it released: live on that version, with no order key. */
  const live = (strategy: string, hash: string, request: string) =>
    main(
      "UPDATE strategies SET enabled = true, approved_hash = $2, approved_registration = $3 WHERE id = $1",
      [strategy, hash, request],
    );

  test("is submitted like a strategy, listed as a source, and never changes kind", async () => {
    const s = await submitted();
    expect(s.hash).toBe(hashOf(s.raw));
    expect(
      await main("SELECT kind, agent, item_public_key, enabled FROM strategies WHERE id = $1", [
        s.id,
      ]),
    ).toEqual([{ kind: "agent", agent: AGENT, item_public_key: null, enabled: false }]);
    const listed = (await console_.listStrategies()).find((x) => x.id === s.id);
    expect(listed).toMatchObject({ id: s.id, name: s.raw.title, source: true });
    expect(await console_.humanStrategy(s.id)).toMatchObject({ source: true });

    expect(await told(console_.submitManifest(AGENT, { manifest: hosted({ id: s.id }) }))).toBe(
      `${s.id} 是数据源，策略须另用一个 ID`,
    );
    const strategy = hosted({ id: id("Strategy") });
    await console_.submitManifest(AGENT, { manifest: strategy });
    expect(
      await told(console_.submitManifest(AGENT, { manifest: source({ id: strategy.id }) })),
    ).toBe(`${strategy.id} 是策略，数据源须另用一个 ID`);
    expect(
      (await refusal(console_.submitManifest(AGENT, { manifest: source({ run: {} }) })))[1],
    ).toMatch(/^not a manifest/);
  });

  test("is enabled by a passkey-signed source enable, stored for the supervisor and no one else", async () => {
    const s = await submitted();
    const enable = await buildSourceEnable(s.manifest, "demo", null);
    await send(enable);

    expect(
      await items("SELECT id, strategy, body, credential_id FROM source_enables WHERE id = $1", [
        enable.id,
      ]),
    ).toEqual([{ id: enable.id, strategy: s.id, body: enable.body, credential_id: "cred" }]);
    expect(await items("SELECT 1 FROM registrations WHERE strategy = $1", [s.id])).toEqual([]);
    // Storing it enables nothing: the supervisor verifies the passkey and holds it first.
    expect(await main("SELECT enabled FROM strategies WHERE id = $1", [s.id])).toEqual([
      { enabled: false },
    ]);
    expect(
      await asAdmin(
        as(store.itemsAdmin, "item_supervisor"),
        "SELECT id FROM source_enables WHERE id = $1",
        [enable.id],
      ),
    ).toEqual([{ id: enable.id }]);
    await expect(
      asAdmin(as(store.itemsAdmin, "item_signer"), "SELECT id FROM source_enables"),
    ).rejects.toThrow(/permission denied/);

    const forged = { ...enable, id: "ab".repeat(32) };
    expect((await refusal(send(forged)))[1]).toMatch(/^not a source enable/);
    expect((await refusal(send({ ...enable, body: { ...enable.body, keys: {} } })))[1]).toMatch(
      /^not a source enable/,
    );
  });

  test("is never enabled or taken off as a strategy, and a strategy never as a source", async () => {
    const s = await submitted();
    const keys = await libraryPair();
    const registration = await buildEnable(
      hosted({ id: s.id }) as unknown as Manifest,
      ITEM_KEY,
      "demo",
      keys,
    );
    expect(await told(console_.register({ registration, assertion: ASSERTION }))).toBe(
      `${s.id} 是数据源，不能按策略启用或下线`,
    );

    const strategy = hosted({ id: id("Strategy") });
    const { hash } = await console_.submitManifest(AGENT, { manifest: strategy });
    const asSource = await buildSourceEnable(
      { ...s.manifest, id: strategy.id as string },
      "demo",
      null,
    );
    const wrong = { ...asSource.body, manifest_hash: hash };
    expect(await told(send({ id: await itemHash(wrong), body: wrong }))).toBe(
      `${strategy.id} 不是数据源`,
    );
    expect(await items("SELECT 1 FROM source_enables WHERE strategy = $1", [strategy.id])).toEqual(
      [],
    );
  });

  test("takes a read-only key exactly when its manifest asks for one, and never a trade key", async () => {
    const bare = await submitted();
    const keyed = await submitted({ read_key: true });
    const pair = await libraryPair();
    const withKey = (m: typeof keyed.manifest, key: { keyId: string; uid: string | null }) =>
      buildSourceEnable({ ...m, read_key: true }, "demo", key).then(async (built) => {
        const body = { ...built.body, manifest_hash: hashOf(m as never) };
        return send({ id: await itemHash(body), body });
      });

    expect(await told(withKey(bare.manifest, pair.read))).toBe(
      "这个数据源不持有密钥，不能给它密钥",
    );
    const none = await buildSourceEnable(bare.manifest, "demo", null);
    const unkeyed = { ...none.body, strategy: keyed.id, manifest_hash: keyed.hash };
    expect(await told(send({ id: await itemHash(unkeyed), body: unkeyed }))).toBe(
      "这个数据源须选一把只读密钥",
    );
    // The signing machine's key is no read-only key, whoever names it.
    expect(await told(withKey(keyed.manifest, pair.trade))).toBe("只读密钥不在密钥库里");
    expect(await told(withKey(keyed.manifest, { ...pair.read, uid: "1" }))).toBe(
      "只读密钥不属于子账户 UID 1",
    );
    const liveKey = await libraryPair("live");
    expect(await told(withKey(keyed.manifest, liveKey.read))).toBe("只读密钥不属于所选的环境");
    await main("UPDATE library_status SET bound_strategy = 'Other-1' WHERE key_id = $1", [
      pair.read.keyId,
    ]);
    expect(await told(withKey(keyed.manifest, pair.read))).toBe("只读密钥正在给 Other-1 用");
    expect(await items("SELECT 1 FROM source_enables WHERE strategy = $1", [keyed.id])).toEqual([]);
  });

  test("may read a subaccount a strategy trades, and a strategy may trade one a source reads", async () => {
    // A live strategy trades on the subaccount: a source is given a second read-only key of it.
    const uid = String(448_900_000 + ++n);
    const trader = id("Trader");
    await agentStrategy(store.mainAdmin, { id: trader, agent: "agent-b", uid });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [trader]);
    const second = sha256(`second read ${uid}`);
    await reported("supervisor", second, uid, "demo");
    const s = await submitted({ read_key: true });
    const enable = await buildSourceEnable(s.manifest, "demo", { keyId: second, uid });
    await send(enable);
    expect(await items("SELECT body FROM source_enables WHERE id = $1", [enable.id])).toEqual([
      { body: expect.objectContaining({ read_key: second, subaccount_uid: uid }) },
    ]);

    // A live source reads a subaccount: a strategy is still enabled on it with its own two keys.
    const keys = await libraryPair();
    const other = sha256(`second read ${keys.read.uid}`);
    await reported("supervisor", other, keys.read.uid!, "demo");
    const reader = await submitted({ read_key: true });
    const readerEnable = await buildSourceEnable(reader.manifest, "demo", {
      keyId: other,
      uid: keys.read.uid,
    });
    await send(readerEnable);
    await live(reader.id, reader.hash, readerEnable.id);
    await main("UPDATE strategies SET subaccount_uid = $2 WHERE id = $1", [
      reader.id,
      keys.read.uid,
    ]);
    const m = hosted({ id: id("Strategy") }) as unknown as Manifest;
    await console_.submitManifest(AGENT, { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    const registration = await buildEnable(m, ITEM_KEY, "demo", keys);
    await console_.register({ registration, assertion: ASSERTION });
    expect(
      await items("SELECT 1 AS one FROM registrations WHERE id = $1", [registration.id]),
    ).toEqual([{ one: 1 }]);
  });

  test("only its newest version that no human rejected is enabled", async () => {
    const s = await submitted();
    const next = source({ id: s.id, run: { every_secs: 600 } });
    const { hash } = await console_.submitManifest(AGENT, { manifest: next });
    const old = await buildSourceEnable(s.manifest, "demo", null);
    expect(await refusal(send(old))).toEqual([
      403,
      "v1 was overtaken by v2: only the newest version may be enabled",
    ]);
    await console_.requestEnable(AGENT, { strategy: s.id, manifest: hash });
    await main(
      "INSERT INTO web.user (id, name, email) VALUES ('human-source', 'Human', 'src@example.com')",
    );
    await console_.rejectManifest("human-source", { manifest: hash, reason: "不需要" });
    const newest = await buildSourceEnable(readSourceManifest(next)!, "demo", null);
    expect(await refusal(send(newest))).toEqual([403, "a human rejected this version"]);
  });

  test("is taken off by the same request naming the running version, and no other", async () => {
    const s = await submitted();
    const enable = await buildSourceEnable(s.manifest, "demo", null);
    await send(enable);
    const early = await buildSourceDisable(s.manifest, s.hash);
    expect(await told(send(early))).toBe("写的描述不是正在运行的那一版");

    await said(enable.id, s.id, "applied");
    await live(s.id, s.hash, enable.id);
    const off = await buildSourceDisable(s.manifest, s.hash);
    await send(off);
    expect(
      await items("SELECT body->>'action' AS action FROM source_enables WHERE id = $1", [off.id]),
    ).toEqual([{ action: "disable" }]);
    expect((await console_.humanStrategy(s.id))?.registration).toMatchObject({
      action: "disable",
      manifest: s.hash,
      request: off.id,
      env: null,
    });

    const strategy = id("Live");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: "agent-a" });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [strategy]);
    const body = { ...off.body, strategy };
    expect(await told(send({ id: await itemHash(body), body }))).toBe(`${strategy} 不是数据源`);
  });

  test("can be taken off while its report lists positions, which a strategy cannot", async () => {
    const report = {
      version: 1,
      summary: "读到 2 张空单",
      state: "读数中",
      positions: [{ instrument: "BTC-USD-PERP", side: "short", size: { value: 2, kind: "count" } }],
    };
    const reports = (strategy: string) =>
      main("INSERT INTO strategy_reports (strategy, report, made_at) VALUES ($1, $2, now())", [
        strategy,
        JSON.stringify(report),
      ]);
    const s = await submitted();
    const enable = await buildSourceEnable(s.manifest, "demo", null);
    await send(enable);
    await said(enable.id, s.id, "applied");
    await live(s.id, s.hash, enable.id);
    await reports(s.id);
    const trader = id("Holder");
    await agentStrategy(store.mainAdmin, { id: trader, agent: "agent-a" });
    await reports(trader);
    expect((await console_.humanStrategy(s.id))?.holds).toBe(false);
    expect((await console_.humanStrategy(trader))?.holds).toBe(true);
  });

  test("shows what became of its enable as the supervisor said it: held, released, refused, undone, never taken", async () => {
    const s = await submitted({ read_key: true });
    const uid = String(448_900_000 + ++n);
    const key = sha256(`read ${uid}`);
    await reported("supervisor", key, uid, "demo");
    await console_.requestEnable(AGENT, { strategy: s.id, manifest: s.hash });
    const enable = await buildSourceEnable(s.manifest, "demo", { keyId: key, uid });
    await send(enable);
    const [{ submitted_at: at }] = await items(
      "SELECT submitted_at FROM source_enables WHERE id = $1",
      [enable.id],
    );
    const sent = new Date(at).getTime();
    const shown = async (now: number) =>
      (await console_.humanStrategy(s.id, new Date(now)))?.registration;
    const listed = async (now: number) =>
      (await console_.enableRequests(new Date(now))).find((r) => r.manifest === s.hash)?.approval;

    const held = await shown(sent + 2000);
    expect(held).toMatchObject({
      action: "enable",
      manifest: s.hash,
      env: "demo",
      keys: null,
      readKey: key,
      request: enable.id,
      decision: { status: "held", hold_ends: new Date(sent + 10_000).toISOString() },
    });
    expect((await listed(sent + 2000))?.decision).toEqual(held?.decision);
    // The hold this console estimates is over and the supervisor has not said: still waiting.
    expect((await shown(sent + 60_000))?.decision).toBeNull();
    // Its signature has expired and the supervisor never took it.
    expect((await shown(sent + 3_600_000))?.decision).toEqual({
      status: "refused",
      detail: "签名已过期，进程管理器没有受理",
    });

    await console_.undoRequest(enable.id, "console:user-1");
    expect((await shown(sent + 2000))?.decision).toEqual({ status: "undone" });

    const again = await buildSourceEnable(s.manifest, "demo", { keyId: key, uid });
    await send(again);
    await said(again.id, s.id, "refused", "只读密钥不属于这个子账户");
    expect((await shown(Date.now()))?.decision).toEqual({
      status: "refused",
      detail: "只读密钥不属于这个子账户",
    });

    const third = await buildSourceEnable(s.manifest, "demo", { keyId: key, uid });
    await send(third);
    await said(third.id, s.id, "applied");
    expect((await shown(Date.now()))?.decision).toEqual({ status: "applied" });
    expect((await listed(Date.now()))?.decision).toEqual({ status: "applied" });

    const fourth = await buildSourceEnable(s.manifest, "demo", { keyId: key, uid });
    await send(fourth);
    await said(fourth.id, s.id, "expired");
    expect((await shown(Date.now()))?.decision).toEqual({
      status: "refused",
      detail: "签名已过期，进程管理器没有受理",
    });
  });

  test("has only the commands it declared, places no order, and is marked on the run board", async () => {
    const s = await submitted();
    const enable = await buildSourceEnable(s.manifest, "demo", null);
    await send(enable);
    await live(s.id, s.hash, enable.id);

    expect((await console_.commands(s.id)).source).toBe(true);
    for (const command of ["pause", "resume", "close"]) {
      const r = await buildCommandRequest(s.id, command, null, "立刻平仓");
      expect(await told(console_.commandRequest({ request: r, assertion: ASSERTION }))).toBe(
        `${s.id} 没有命令 ${command}`,
      );
    }
    expect(await items("SELECT 1 FROM command_requests WHERE strategy = $1", [s.id])).toEqual([]);
    // Its orders page, reached by typing the address, is no page: the tab is not offered.
    expect(await told(console_.humanOrders(s.id))).toBe(`找不到 ${s.id}`);

    const board = await console_.runBoard();
    expect(board.strategies.find((r) => r.id === s.id)).toMatchObject({ source: true });

    const strategy = id("Live");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: "agent-a" });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [strategy]);
    expect((await console_.commands(strategy)).source).toBe(false);
    expect(await console_.humanOrders(strategy)).toEqual([]);
  });
});

describe("the dashboard (2026-12-17)", () => {
  const AGENT = "agent-dashboard";
  /** A report its warden accepted and kept, as the warden's role writes it. */
  const kept = (strategy: string, minutesAgo: number, value: number) =>
    asAdmin(
      as(store.mainAdmin, "arb_strategy"),
      "INSERT INTO strategy_report_history (strategy, made_at, report) VALUES ($1, now() - $2 * interval '1 minute', $3)",
      [
        strategy,
        minutesAgo,
        JSON.stringify({
          version: 1,
          summary: "领口报价",
          metrics: [{ name: "隐含波动率", value, kind: "percent" }],
          pnl: [{ name: "今日", value: value * 10, kind: "amount", unit: "USDT" }],
          details: [{ format: "plain", text: "不进趋势" }],
        }),
      ],
    );
  const liveSource = async (run: Record<string, number>) => {
    const raw = source({ id: id("Board"), run });
    await console_.submitBundle(AGENT, { bundle: BUNDLE });
    const { hash } = await console_.submitManifest(AGENT, { manifest: raw });
    await main("UPDATE strategies SET enabled = true, approved_hash = $2 WHERE id = $1", [
      raw.id,
      hash,
    ]);
    return raw.id as string;
  };

  test("reads every enabled strategy and source, how old a source lets its reading get, and its kept readings", async () => {
    const looked = await liveSource({ every_secs: 300, max_age_secs: 60 });
    const scheduled = await liveSource({ every_secs: 300 });
    const strategy = id("Live");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: "agent-a" });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [strategy]);
    const off = id("Off");
    await agentStrategy(store.mainAdmin, { id: off, agent: "agent-a" });
    await kept(looked, 600, 0.48);
    await kept(looked, 10, 0.52);
    // Older than the week a default card's trend covers.
    await kept(looked, 8 * 24 * 60, 0.1);
    await kept(strategy, 5, 0.3);

    const d = await console_.dashboard();
    const ids = d.strategies.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining([looked, scheduled, strategy]));
    expect(ids).not.toContain(off);
    expect(d.strategies.find((s) => s.id === looked)).toMatchObject({ source: true });
    expect(d.maxAge[looked]).toBe(60);
    expect(looked in d.maxAge && !(scheduled in d.maxAge) && !(strategy in d.maxAge)).toBe(true);

    const of = (s: string) => d.history.find((h) => h.strategy === s);
    expect(of(looked)).toMatchObject({ days: 7 });
    expect(of(looked)?.samples.map((x) => x.figures)).toEqual([
      [
        { name: "隐含波动率", value: 0.48, kind: "percent" },
        { name: "今日", value: 4.8, kind: "amount", unit: "USDT" },
      ],
      [
        { name: "隐含波动率", value: 0.52, kind: "percent" },
        { name: "今日", value: 5.2, kind: "amount", unit: "USDT" },
      ],
    ]);
    expect(of(strategy)?.samples).toHaveLength(1);
    expect(of(scheduled)?.samples).toEqual([]);
    expect(of(off)).toBeUndefined();
  });

  test("reads a long history as a bounded number of readings, the latest of each stretch", async () => {
    const busy = await liveSource({ every_secs: 60 });
    await main(
      "INSERT INTO strategy_report_history (strategy, made_at, report) " +
        "SELECT $1, now() - g * interval '5 minutes', jsonb_build_object('version', 1, 'summary', 's', " +
        "'metrics', jsonb_build_array(jsonb_build_object('name', 'n', 'value', g, 'kind', 'count'))) " +
        "FROM generate_series(0, 1999) g",
      [busy],
    );
    const samples = (await console_.dashboard()).history.find((h) => h.strategy === busy)!.samples;
    expect(samples.length).toBeGreaterThan(100);
    expect(samples.length).toBeLessThanOrEqual(121);
    const values = samples.map((x) => x.figures[0].value);
    expect(values).toEqual([...values].sort((a, b) => b - a));
    // The newest reading is always one of them.
    expect(values.at(-1)).toBe(0);
  });

  test("reads a history shorter than the trend's points whole, however close its readings", async () => {
    const young = await liveSource({ every_secs: 300 });
    await kept(young, 11, 0.41);
    await kept(young, 6, 0.42);
    await kept(young, 1, 0.43);
    const samples = (await console_.dashboard()).history.find((h) => h.strategy === young)!.samples;
    expect(samples.map((x) => x.figures[0].value)).toEqual([0.41, 0.42, 0.43]);
  });

  test("the console only reads the kept readings", async () => {
    const one = await liveSource({ every_secs: 300 });
    await expect(
      asRole(
        store.main,
        "arb_console",
        `INSERT INTO strategy_report_history (strategy, made_at, report) VALUES ('${one}', now(), '{}')`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRole(store.main, "arb_console", "DELETE FROM strategy_report_history"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("a dashboard card (2026-12-17)", () => {
  const AGENT = "agent-cards";
  const CARDS = vector("card.json") as { valid: { name: string; card: Record<string, any> }[] };
  const own = async () => {
    const strategy = id("Carded");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: AGENT });
    return strategy;
  };
  const card = (source: string, over: Record<string, unknown> = {}) => ({
    ...CARDS.valid[0].card,
    id: id("card"),
    source,
    ...over,
  });
  const onBoard = async () => {
    const { cards } = await console_.dashboard();
    return {
      shown: cards.shown.map((c) => c.card.id),
      proposed: cards.proposed.map((c) => c.card.id),
    };
  };

  test("is stored as proposed, drawn only once a human shows it, and gone once removed", async () => {
    const source = await own();
    const c = card(source, { view: { kind: "line", metric: "账户权益", days: 30 } });
    expect(await console_.submitCard(AGENT, { card: c })).toEqual({ id: c.id, status: "proposed" });
    expect(
      await main(
        "SELECT source, submitted_by, shown_at, removed_at FROM web.dashboard_card WHERE id = $1",
        [c.id],
      ),
    ).toEqual([{ source, submitted_by: AGENT, shown_at: null, removed_at: null }]);
    expect(await onBoard()).toMatchObject({ proposed: expect.arrayContaining([c.id]) });
    expect((await onBoard()).shown).not.toContain(c.id);

    await console_.showCard(c.id);
    const d = await console_.dashboard();
    expect(d.cards.shown.find((x) => x.card.id === c.id)).toMatchObject({
      card: c,
      sourceName: source,
      submittedBy: AGENT,
    });
    expect(d.cards.proposed.map((x) => x.card.id)).not.toContain(c.id);
    // A shown card's trend is read over its own days, though its source is not enabled.
    expect(d.history.find((h) => h.strategy === source)).toMatchObject({ days: 30, samples: [] });
    expect(await told(console_.showCard(c.id))).toBe("这张卡片不在待确认的卡片里");

    await console_.removeCard(c.id);
    expect(await onBoard()).toEqual({
      shown: expect.not.arrayContaining([c.id]),
      proposed: expect.not.arrayContaining([c.id]),
    });
    expect(await told(console_.removeCard(c.id))).toBe("这张卡片已不在看板上");
    expect(await told(console_.showCard(c.id))).toBe("这张卡片不在待确认的卡片里");
  });

  test("is taken only when it is a card over a strategy or source its agent owns", async () => {
    const source = await own();
    const theirs = id("Theirs");
    await agentStrategy(store.mainAdmin, { id: theirs, agent: "agent-other" });
    expect(await refusal(console_.submitCard(AGENT, { card: card(theirs) }))).toEqual([
      404,
      `not found: ${theirs}`,
    ]);
    expect(await refusal(console_.submitCard(AGENT, { card: card("Nobody-1") }))).toEqual([
      404,
      "not found: Nobody-1",
    ]);
    const [status, message] = await refusal(
      console_.submitCard(AGENT, { card: card(source, { view: { kind: "bar", metrics: ["a"] } }) }),
    );
    expect([status, message.startsWith("not a card: ")]).toEqual([400, true]);
    expect(
      (await refusal(console_.submitCard(AGENT, { card: { ...card(source), html: "<b>" } })))[0],
    ).toBe(400);
    expect(
      await main("SELECT 1 FROM web.dashboard_card WHERE source = ANY($1)", [[theirs, "Nobody-1"]]),
    ).toEqual([]);
  });

  test("its agent may propose an id again until a human shows it; no one else's, and no shown one", async () => {
    const source = await own();
    const first = card(source);
    await console_.submitCard(AGENT, { card: first });
    const second = { ...first, title: "改过的标题" };
    await console_.submitCard(AGENT, { card: second });
    expect(
      await main("SELECT card ->> 'title' AS title FROM web.dashboard_card WHERE id = $1", [
        first.id,
      ]),
    ).toEqual([{ title: "改过的标题" }]);

    const other = id("Others");
    await agentStrategy(store.mainAdmin, { id: other, agent: "agent-other" });
    const taken = `card id ${first.id} is taken: it is another agent's, or a human is showing it and only they can remove it`;
    expect(
      await refusal(console_.submitCard("agent-other", { card: { ...first, source: other } })),
    ).toEqual([403, taken]);

    await console_.showCard(first.id);
    expect(
      await refusal(console_.submitCard(AGENT, { card: { ...first, title: "又改" } })),
    ).toEqual([403, taken]);
    expect(
      (await console_.dashboard()).cards.shown.find((x) => x.card.id === first.id)?.card.title,
    ).toBe("改过的标题");

    // Removed by the human: the agent may propose it afresh, and it waits to be shown again.
    await console_.removeCard(first.id);
    await console_.submitCard(AGENT, { card: first });
    expect(await onBoard()).toMatchObject({ proposed: expect.arrayContaining([first.id]) });
  });

  test("an agent keeps a bounded number of cards until a human removes one", async () => {
    const tight = service({ ...LIMITS, maxCards: 2 });
    const agent = "agent-many-cards";
    const source = id("Many");
    await agentStrategy(store.mainAdmin, { id: source, agent });
    const [a, b, c] = [card(source), card(source), card(source)];
    await tight.submitCard(agent, { card: a });
    await tight.submitCard(agent, { card: b });
    expect(await refusal(tight.submitCard(agent, { card: c }))).toEqual([
      403,
      "this agent has 2 cards, the most it may; ask a human to remove one or raise AGENT_MAX_CARDS",
    ]);
    // Proposing one of its ids again is no new card.
    await tight.submitCard(agent, { card: { ...a, title: "换个标题" } });
    await tight.removeCard(b.id);
    await tight.submitCard(agent, { card: c });
  });

  test("the console's role cannot delete a card, and no engine role reads one", async () => {
    await expect(
      asRole(store.main, "arb_console", "DELETE FROM web.dashboard_card"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asAdmin(as(store.mainAdmin, "arb_strategy"), "SELECT 1 FROM web.dashboard_card"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("a human's dashboard layout (2026-12-17)", () => {
  const human = async () => {
    const user = id("human");
    await main('INSERT INTO web."user" (id, name, email) VALUES ($1, $1, $2)', [
      user,
      `${user}@example.test`,
    ]);
    return user;
  };
  const wide = [
    { key: "Collars-001", x: 6, y: 0, w: 6, h: 46 },
    { key: "card:collars-apr", x: 0, y: 0, w: 6, h: 30 },
  ];

  test("is kept for each breakpoint and read back as it was saved, the latest save standing", async () => {
    const user = await human();
    expect(await console_.dashboardLayout(user)).toEqual({});
    await console_.saveDashboardLayout(user, { breakpoint: "lg", items: wide });
    await console_.saveDashboardLayout(user, {
      breakpoint: "md",
      items: [{ key: "Collars-001", x: 3, y: 0, w: 3, h: 46 }],
    });
    expect(await console_.dashboardLayout(user)).toEqual({
      lg: wide,
      md: [{ key: "Collars-001", x: 3, y: 0, w: 3, h: 46 }],
    });
    const moved = [{ key: "Collars-001", x: 0, y: 0, w: 8, h: 46 }];
    await console_.saveDashboardLayout(user, { breakpoint: "lg", items: moved });
    expect((await console_.dashboardLayout(user)).lg).toEqual(moved);
    expect(
      await main("SELECT count(*)::int AS n FROM web.dashboard_layout WHERE user_id = $1", [user]),
    ).toEqual([{ n: 2 }]);
  });

  test("is one human's own: another's is untouched by a save or a reset", async () => {
    const [mine, theirs] = [await human(), await human()];
    await console_.saveDashboardLayout(mine, { breakpoint: "lg", items: wide });
    await console_.saveDashboardLayout(theirs, { breakpoint: "lg", items: [] });
    expect(await console_.dashboardLayout(theirs)).toEqual({ lg: [] });
    await console_.resetDashboardLayout(theirs);
    expect(await console_.dashboardLayout(theirs)).toEqual({});
    expect(await console_.dashboardLayout(mine)).toEqual({ lg: wide });
  });

  test("refuses what is no layout and keeps what was there", async () => {
    const user = await human();
    await console_.saveDashboardLayout(user, { breakpoint: "lg", items: wide });
    for (const payload of [
      { breakpoint: "sm", items: wide },
      { breakpoint: "lg", items: [{ ...wide[0], w: 13 }] },
      { breakpoint: "lg", items: [{ ...wide[0], html: "<b>" }] },
      { breakpoint: "lg", items: [wide[0], wide[0]] },
      {
        breakpoint: "lg",
        items: Array.from({ length: 201 }, (_, n) => ({ ...wide[0], key: `K${n}` })),
      },
      { breakpoint: "lg" },
      null,
    ])
      expect(await told(console_.saveDashboardLayout(user, payload))).toBe("布局的格式不对");
    expect(await console_.dashboardLayout(user)).toEqual({ lg: wide });
  });

  test("reads a row that is no layout as none, and goes with its human", async () => {
    const user = await human();
    await main(
      "INSERT INTO web.dashboard_layout (user_id, breakpoint, items) VALUES ($1, 'lg', $2)",
      [user, JSON.stringify([{ key: "A", x: 40, y: 0, w: 6, h: 10 }])],
    );
    expect(await console_.dashboardLayout(user)).toEqual({});
    await expect(
      main(
        "INSERT INTO web.dashboard_layout (user_id, breakpoint, items) VALUES ($1, 'sm', '[]')",
        [user],
      ),
    ).rejects.toThrow(/dashboard_layout_breakpoint/);
    await expect(
      main(
        "INSERT INTO web.dashboard_layout (user_id, breakpoint, items) VALUES ($1, 'md', '{}')",
        [user],
      ),
    ).rejects.toThrow(/dashboard_layout_items/);
    await main('DELETE FROM web."user" WHERE id = $1', [user]);
    expect(await main("SELECT 1 FROM web.dashboard_layout WHERE user_id = $1", [user])).toEqual([]);
  });

  test("no engine role reads a layout", async () => {
    await expect(
      asAdmin(as(store.mainAdmin, "arb_strategy"), "SELECT 1 FROM web.dashboard_layout"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("the console shutting down", () => {
  test("holds no connection to either database once it has closed them", async () => {
    // Every connection both pools can hold, so closing has some to end.
    await Promise.all(
      Array.from({ length: 5 }, () => mainPool().query("SELECT pg_sleep(0.05)")).concat(
        Array.from({ length: 5 }, () => itemStore().execute("SELECT pg_sleep(0.05)")),
      ),
    );
    const watcher = new pg.Client({ connectionString: store.mainAdmin });
    await watcher.connect();
    try {
      await closeDatabases();
      const { rows } = await watcher.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity " +
          "WHERE datname = ANY($1) AND pid <> pg_backend_pid()",
        [[new URL(store.mainAdmin).pathname.slice(1), new URL(store.itemsAdmin).pathname.slice(1)]],
      );
      // Dropping a database ends whatever is still connected to it, with an error to its client.
      expect(rows[0].n).toBe(0);
    } finally {
      await watcher.end();
    }
  });
});
