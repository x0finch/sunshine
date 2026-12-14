// The console's service against a real main database and item store, through the console's
// own roles: the checks the engine's control API made before decision D12, now made by the
// console, and what the console's roles can and cannot do in either database. A strategy's
// host and the supervisor are the outside world and are played by writing their rows.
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
import { buildPauseRequest } from "@/lib/requests";
import { buildLimitChange } from "@/lib/limits";
import { buildEngineResume, buildSignerResume } from "@/lib/resume";
import { startFromTemplateAs } from "@/lib/server/template-start";
import { humanSubmitter, type TemplateForm } from "@/lib/template";
import { ConsoleService, Refusal, type Limits } from "@/lib/server/service";
import { PgConsoleTables } from "@/lib/server/tables";
import { BUNDLE, ITEM_KEY, hashOf, hosted, remote, sha256 } from "./helpers/agent-reads.ts";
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

const LIMITS: Limits = { maxStrategies: 20, maxStored: 500, maxWaiting: 4 };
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

const id = (prefix: string) => `${prefix}-${++n}`;
const hex = (c: string) => c.repeat(64);
const riskText = (name: string) =>
  readFileSync(new URL(`../../engine/config/${name}`, import.meta.url), "utf8");
const main = (text: string, values: unknown[] = []) => asAdmin(store.mainAdmin, text, values);
const items = (text: string, values: unknown[] = []) => asAdmin(store.itemsAdmin, text, values);
/** A statement as one role, refused or not. */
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
  // The supervisor publishes the release's risk files at start.
  for (const name of ["risk.yaml", "risk.pm_updown.yaml"]) {
    const text = riskText(name);
    await main("INSERT INTO risk_files (name, text, hash) VALUES ($1, $2, $3)", [
      name,
      text,
      sha256(text),
    ]);
  }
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
    const tight = service({ maxStrategies: 2, maxStored: 4, maxWaiting: 4 });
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
    expect((await console_.humanStrategy(m.id))?.state).toEqual({
      state: "enable_requested",
    });

    await console_.rejectManifest(HUMAN, { manifest: hash, reason: "reaches too many hosts" });

    // It waits no longer: the approvals list shows it below what waits, as rejected.
    expect((await console_.enableRequests()).filter((r) => r.manifest === hash)).toEqual([
      expect.objectContaining({ rejected: true }),
    ]);
    // Asked for no longer: a first version is a draft again (contracts/strategy_states.json).
    const human = await console_.humanStrategy(m.id);
    const agent = await console_.agentStrategy("agent-a", m.id);
    const listed = (await console_.agentStrategies("agent-a")).find((s) => s.id === m.id);
    for (const read of [human?.state, agent.state, listed?.state]) {
      expect(read).toEqual({ state: "draft" });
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
    expect((await console_.humanStrategy(m.id))?.state.state).toBe("enable_requested");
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
    const next = { ...m, title: "the second version" } as Manifest;
    const asked = await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: asked.hash });
    expect((await console_.humanStrategy(m.id))?.state.state).toBe("new_version");

    await console_.rejectManifest(HUMAN, { manifest: asked.hash });

    const read = await console_.agentStrategy("agent-a", m.id);
    expect(read.state).toEqual({ state: "running" });
    expect(read).toMatchObject({ running: true });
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
      "risk_files",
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
        "INSERT INTO risk_files (name, text, hash) VALUES ('risk.x.yaml', '', repeat('0', 64))",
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

describe("a strategy's state, as the human and its agent read it", () => {
  /** Read the same from the human's console, the agent's strategy and the agent's list. */
  async function stateOf(s: ConsoleService, strategy: string) {
    const human = (await s.humanStrategy(strategy))?.state;
    expect((await s.agentStrategy("agent-a", strategy)).state).toEqual(human);
    const listed = (await s.agentStrategies("agent-a")).find((x) => x.id === strategy);
    expect(listed?.state).toEqual(human);
    return human;
  }
  // The supervisor applies a registration it verified: played by writing its row.
  // An enable it applied is recorded with the manifest; a disable keeps the one recorded.
  const supervisor = (
    strategy: string,
    enabled: boolean,
    approved: string,
    registration?: string,
  ) =>
    main(
      "UPDATE strategies SET enabled = $2, approved_hash = $3, " +
        "approved_registration = COALESCE($4, approved_registration) WHERE id = $1",
      [strategy, enabled, approved, registration ?? null],
    );
  async function submitted() {
    const m = hosted({ id: id("Agent") });
    await console_.submitBundle("agent-a", { bundle: BUNDLE });
    await console_.submitManifest("agent-a", { manifest: m });
    await main("UPDATE strategies SET item_public_key = $2 WHERE id = $1", [m.id, ITEM_KEY]);
    return m as unknown as Manifest;
  }

  test("follows a request, approval, its hold, a next version and taking it off", async () => {
    const s = service();
    const m = await submitted();
    const h = manifestHash(m);
    expect(await stateOf(s, m.id)).toEqual({ state: "draft" });

    await console_.requestEnable("agent-a", { strategy: m.id, manifest: h });
    expect(await stateOf(s, m.id)).toEqual({ state: "enable_requested" });

    // Signed, and not decided by the signer yet: still waiting for approval as far as anything shows.
    const signed = await enableOf(m);
    await console_.register({ registration: signed, assertion: ASSERTION });
    expect(await stateOf(s, m.id)).toEqual({ state: "enable_requested" });

    // The signer holds it; the supervisor may apply it meanwhile.
    const about = { strategy: m.id, registration: signed.id };
    await host.decision("held", about, { hold_ends: "2026-12-09T00:10:00Z" });
    await supervisor(m.id, true, h, signed.id);
    expect(await stateOf(s, m.id)).toEqual({
      state: "held",
      hold_ends: "2026-12-09T00:10:00Z",
    });
    expect(await s.humanStrategy(m.id)).toMatchObject({ running: true });

    // Applied: it runs.
    await host.decision("applied", about, { detail: `${m.id} is live` });
    expect(await stateOf(s, m.id)).toEqual({ state: "running" });

    const next = { ...m, title: "the next version" };
    await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: manifestHash(next) });
    expect(await stateOf(s, m.id)).toEqual({ state: "new_version" });

    await supervisor(m.id, false, h);
    // Taken off with the next version asked for: that request waits for approval.
    expect(await stateOf(s, m.id)).toEqual({ state: "enable_requested" });
    expect(await s.humanStrategy(m.id)).toMatchObject({ running: false });
  });

  test("a second version goes from new_version to held through the console, the first still running (#48 B7)", async () => {
    const s = service();
    const m = await submitted();
    const h = manifestHash(m);
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: h });
    const first = await enableOf(m);
    await console_.register({ registration: first, assertion: ASSERTION });
    await host.decision("applied", { strategy: m.id, registration: first.id });
    await supervisor(m.id, true, h, first.id);
    expect(await stateOf(s, m.id)).toEqual({ state: "running" });

    const next = { ...m, title: "the second version" } as Manifest;
    const hNext = manifestHash(next);
    await console_.submitManifest("agent-a", { manifest: next });
    await console_.requestEnable("agent-a", { strategy: m.id, manifest: hNext });
    expect(await stateOf(s, m.id)).toEqual({ state: "new_version" });

    // The human signs the second version on the console; the signer holds it.
    const second = await enableOf(next);
    await console_.register({ registration: second, assertion: ASSERTION });
    await host.decision(
      "held",
      { strategy: m.id, registration: second.id },
      {
        hold_ends: "2026-12-09T01:00:00Z",
      },
    );
    expect(await stateOf(s, m.id)).toEqual({
      state: "held",
      hold_ends: "2026-12-09T01:00:00Z",
    });
    // The first version keeps running through the hold, until the supervisor applies the second.
    expect(await s.humanStrategy(m.id)).toMatchObject({ running: true });
    await supervisor(m.id, true, hNext, second.id);
    expect(await s.humanStrategy(m.id)).toMatchObject({ running: true });
    await host.decision("undone", { strategy: m.id, registration: second.id });
    expect(await stateOf(s, m.id)).toEqual({ state: "taken_off" });
    expect(await s.humanStrategy(m.id)).toMatchObject({ running: false });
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

  test("taken off with nothing asked, refused with the signer's reason, undone in its hold", async () => {
    const s = service();
    const m = await submitted();
    const h = manifestHash(m);
    await supervisor(m.id, false, h);
    expect(await stateOf(s, m.id)).toEqual({ state: "taken_off" });

    const other = await submitted();
    await console_.requestEnable("agent-a", { strategy: other.id, manifest: manifestHash(other) });
    const signed = await enableOf(other);
    await console_.register({ registration: signed, assertion: ASSERTION });
    await host.decision(
      "refused",
      { strategy: other.id, registration: signed.id },
      {
        detail: "expired",
      },
    );
    expect(await stateOf(s, other.id)).toEqual({ state: "refused", reason: "expired" });

    // Undone in its hold after the supervisor applied it: taken off, though the row says enabled.
    const third = await submitted();
    const h3 = manifestHash(third);
    await console_.requestEnable("agent-a", { strategy: third.id, manifest: h3 });
    const undone = await enableOf(third);
    await console_.register({ registration: undone, assertion: ASSERTION });
    const about = { strategy: third.id, registration: undone.id };
    await host.decision("held", about, { hold_ends: "2026-12-09T00:40:00Z" });
    await supervisor(third.id, true, h3, undone.id);
    await host.decision("undone", about);
    expect(await stateOf(s, third.id)).toEqual({ state: "taken_off" });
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

describe("a human's resume, from the strategies page", () => {
  test("shows what the engine and the signer tightened, and writes a resume only for what it shows", async () => {
    const strategy = id("Halted");
    await main("INSERT INTO trading_state (strategy, state, reason) VALUES ($1, 'HALTED', $2)", [
      strategy,
      "daily reconciliation: venue short 2",
    ]);
    await items(
      "INSERT INTO signer_status (state, reason) VALUES ('tighten_only', 'local storage was lost')",
    );
    const shown = await console_.resumable();
    expect(shown.engine).toContainEqual({
      strategy,
      state: "HALTED",
      reason: "daily reconciliation: venue short 2",
    });
    expect(shown.signer).toEqual({ state: "tighten_only", reason: "local storage was lost" });

    // Signed for a state or reason other than the current one: nothing is written.
    const stale = await buildEngineResume(strategy, "HALTED", "an older reason");
    expect(await refusal(console_.resume({ resume: stale, assertion: ASSERTION }))).toEqual([
      400,
      "the state has changed since",
    ]);
    const reducing = await buildEngineResume(
      strategy,
      "REDUCING",
      "daily reconciliation: venue short 2",
    );
    expect((await refusal(console_.resume({ resume: reducing, assertion: ASSERTION })))[0]).toBe(
      400,
    );
    const forged = { ...(await buildSignerResume("local storage was lost")), id: "ab".repeat(32) };
    expect((await refusal(console_.resume({ resume: forged, assertion: ASSERTION })))[1]).toMatch(
      /not a resume/,
    );

    const engine = await buildEngineResume(
      strategy,
      "HALTED",
      "daily reconciliation: venue short 2",
    );
    const signer = await buildSignerResume("local storage was lost");
    await console_.resume({ resume: engine, assertion: ASSERTION });
    await console_.resume({ resume: signer, assertion: ASSERTION });
    expect(
      await items("SELECT id, target, credential_id FROM resumes WHERE id = ANY($1) ORDER BY pos", [
        [engine.id, signer.id],
      ]),
    ).toEqual([
      { id: engine.id, target: "engine", credential_id: "cred" },
      { id: signer.id, target: "signer", credential_id: "cred" },
    ]);
    // The console reads the trading state and never writes it.
    await expect(
      asRole(store.main, "arb_console", "UPDATE trading_state SET state = 'ACTIVE'"),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("pause, close and undo from the run page (#72)", () => {
  const live = async () => {
    const strategy = id("Live");
    await agentStrategy(store.mainAdmin, { id: strategy, agent: "agent-a" });
    await main("UPDATE strategies SET enabled = true WHERE id = $1", [strategy]);
    return strategy;
  };
  const close = async (strategy: string) => {
    const r = await buildPauseRequest(strategy, "close");
    await console_.pauseRequest({ request: r, assertion: ASSERTION });
    return r;
  };

  test("stores a signed close (立刻平仓) for a live strategy only, paused or not, and never writes the engine's rows", async () => {
    const strategy = await live();
    const first = await close(strategy);
    expect(
      await items("SELECT id, strategy, credential_id FROM pause_requests WHERE id = $1", [
        first.id,
      ]),
    ).toEqual([{ id: first.id, strategy, credential_id: "cred" }]);
    // A close is taken while opening is paused too: it is how a paused strategy closes.
    await asRole(
      store.mainAdmin,
      "arb_supervisor",
      `INSERT INTO strategy_pause (strategy) VALUES ('${strategy}')`,
    );
    await close(strategy);

    const off = id("Off");
    await agentStrategy(store.mainAdmin, { id: off, agent: "agent-a" });
    const notLive = await buildPauseRequest(off, "close");
    expect(
      await refusal(console_.pauseRequest({ request: notLive, assertion: ASSERTION })),
    ).toEqual([400, `${off} is not a live strategy`]);
    const forged = { ...(await buildPauseRequest(strategy, "close")), id: "ab".repeat(32) };
    expect(
      (await refusal(console_.pauseRequest({ request: forged, assertion: ASSERTION })))[1],
    ).toMatch(/not a pause request/);

    // Only the supervisor writes these, after verifying the passkey itself.
    for (const statement of [
      `INSERT INTO strategy_pause (strategy) VALUES ('${strategy}')`,
      `INSERT INTO strategy_close_requests (strategy, requested_by) VALUES ('${strategy}', 'console')`,
    ]) {
      await expect(asRole(store.main, "arb_console", statement)).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  test("offers pause or resume by the supervisor's row, and stores only the one that fits", async () => {
    const strategy = await live();
    expect((await console_.controls(strategy)).paused).toBe(false);
    const resume = await buildPauseRequest(strategy, "resume");
    expect(await refusal(console_.pauseRequest({ request: resume, assertion: ASSERTION }))).toEqual(
      [400, `${strategy} is not paused`],
    );
    const pause = await buildPauseRequest(strategy, "pause");
    await console_.pauseRequest({ request: pause, assertion: ASSERTION });

    // The supervisor carries it out after the hold.
    await asRole(
      store.mainAdmin,
      "arb_supervisor",
      `INSERT INTO strategy_pause (strategy) VALUES ('${strategy}')`,
    );
    const shown = await console_.controls(strategy);
    expect(shown.paused).toBe(true);
    expect(shown.requests).toEqual([
      expect.objectContaining({ id: pause.id, kind: "pause", undone: false }),
    ]);
    const again = await buildPauseRequest(strategy, "pause");
    expect(await refusal(console_.pauseRequest({ request: again, assertion: ASSERTION }))).toEqual([
      400,
      `${strategy} is paused already`,
    ]);
    await console_.pauseRequest({ request: resume, assertion: ASSERTION });
    expect((await console_.controls(strategy)).requests.map((r) => r.kind)).toEqual([
      "resume",
      "pause",
    ]);
  });

  test("records an undo once, without a signature, and shows the request as undone", async () => {
    const strategy = await live();
    const r = await close(strategy);
    await console_.undoRequest(r.id, "console:user-1");
    await console_.undoRequest(r.id, "console:user-2");
    expect(
      await items("SELECT request, undone_by FROM request_undos WHERE request = $1", [r.id]),
    ).toEqual([{ request: r.id, undone_by: "console:user-1" }]);
    expect((await console_.controls(strategy)).requests).toEqual([
      expect.objectContaining({ id: r.id, kind: "close", undone: true }),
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

  test("shows what the supervisor said became of a request", async () => {
    const strategy = await live();
    const r = await close(strategy);
    expect((await console_.controls(strategy)).requests).toEqual([
      expect.objectContaining({ id: r.id, kind: "close", outcomes: {} }),
    ]);
    const insert =
      "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, $3, $4, $5)";
    await asAdmin(as(store.itemsAdmin, "item_supervisor"), insert, [
      r.id,
      strategy,
      "supervisor",
      "refused",
      `${strategy} is not a running strategy`,
    ]);
    const [shown] = (await console_.controls(strategy)).requests;
    expect(shown.outcomes).toEqual({
      supervisor: {
        outcome: "refused",
        reason: `${strategy} is not a running strategy`,
        at: expect.any(String),
      },
    });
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

  test("lists the pauses, resumes and closes the supervisor carried out among the state changes", async () => {
    const strategy = await live();
    const closed = await close(strategy);
    const pause = await buildPauseRequest(strategy, "pause");
    await console_.pauseRequest({ request: pause, assertion: ASSERTION });
    const insert =
      "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, $3, $4, $5)";
    const say = (id: string, outcome: string) =>
      asAdmin(as(store.itemsAdmin, "item_supervisor"), insert, [
        id,
        strategy,
        "supervisor",
        outcome,
        null,
      ]);
    await say(pause.id, "applied");
    await say(closed.id, "applied");
    const history = await console_.runHistory(strategy, "1d");
    // Among the trading state's changes (the strategy's own, and those of '*').
    const acts = history.states.filter((c) => c.act !== null);
    expect(acts.map((c) => [c.act, c.reason])).toEqual([
      ["close", "通行密钥"],
      ["pause", "通行密钥"],
    ]);
  });

  test("keeps the latest four requests, newest first", async () => {
    const strategy = await live();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await close(strategy)).id);
    expect((await console_.controls(strategy)).requests.map((r) => r.id)).toEqual(
      ids.slice(1).reverse(),
    );
  });
});

describe("limits from the parameters page (#72, #77)", () => {
  const live = async (enabled = true) => {
    const strategy = id("Tuned");
    const body = { ...vector("manifest.json").valid[0].manifest, id: strategy };
    await agentStrategy(store.mainAdmin, {
      id: strategy,
      agent: "agent-a",
      manifest: { hash: manifestHash(body), body },
      enabled,
    });
    return strategy;
  };
  /** The supervisor's value in force, after its own check (only it writes strategy_limits). */
  const supervisorSets = (strategy: string, limit: string, value: string) =>
    asAdmin(
      as(store.mainAdmin, "arb_supervisor"),
      'INSERT INTO strategy_limits (strategy, "limit", value, request) VALUES ($1, $2, $3, $4) ' +
        'ON CONFLICT (strategy, "limit") DO UPDATE SET value = EXCLUDED.value',
      [strategy, limit, value, hex("f")],
    );

  test("shows each limit's cap from the release's risk file, and the value the supervisor keeps in force", async () => {
    const strategy = await live();
    const first = await console_.tunables(strategy);
    expect(first.live).toBe(true);
    expect(first.rows.map((r) => [r.limit, r.cap, r.inForce])).toEqual([
      ["max_leverage", "2", null],
      ["max_open_cycles_per_day", "1", null],
      ["max_orders_per_day", "40", null],
      ["max_sell_discount_to_mark", "0.2", null],
    ]);
    await supervisorSets(strategy, "max_leverage", "1.5");
    expect((await console_.tunables(strategy)).rows[0]).toEqual({
      limit: "max_leverage",
      cap: "2",
      inForce: "1.5",
      setAt: expect.any(String),
    });

    // A strategy that is not live has nothing to change.
    const off = await live(false);
    expect((await console_.tunables(off)).live).toBe(false);
  });

  test("stores a lowering unsigned, and anything else only with the passkey, never over the cap", async () => {
    const strategy = await live();
    const change = (limit: "max_leverage" | "max_orders_per_day", value: string) =>
      buildLimitChange(strategy, limit, value);

    // At its cap, anything below it lowers.
    const lower = await change("max_leverage", "1.5");
    await console_.limitChange({ request: lower, assertion: null });
    expect(
      await items("SELECT id, strategy, credential_id FROM limit_changes WHERE id = $1", [
        lower.id,
      ]),
    ).toEqual([{ id: lower.id, strategy, credential_id: null }]);
    await supervisorSets(strategy, "max_leverage", "1.5");

    // An unsigned change that does not lower is refused here, as the supervisor would.
    for (const [value, message] of [
      ["1.5", "max_leverage is 1.5 in force already"],
      ["2", "a raise needs the passkey: max_leverage is 1.5 in force"],
    ]) {
      const r = await change("max_leverage", value);
      expect(await refusal(console_.limitChange({ request: r, assertion: null }))).toEqual([
        400,
        message,
      ]);
    }
    const raise = await change("max_leverage", "2");
    await console_.limitChange({ request: raise, assertion: ASSERTION });
    expect(
      await items("SELECT credential_id FROM limit_changes WHERE id = $1", [raise.id]),
    ).toEqual([{ credential_id: "cred" }]);

    const over = await change("max_leverage", "2.5");
    expect(await refusal(console_.limitChange({ request: over, assertion: ASSERTION }))).toEqual([
      400,
      "max_leverage is over its cap 2",
    ]);
    const fraction = await change("max_orders_per_day", "1.5");
    expect(
      (await refusal(console_.limitChange({ request: fraction, assertion: ASSERTION })))[1],
    ).toMatch(/not a limit change/);
    const forged = { ...(await change("max_leverage", "1")), id: "ab".repeat(32) };
    expect((await refusal(console_.limitChange({ request: forged, assertion: null })))[1]).toMatch(
      /not a limit change/,
    );
    const off = await live(false);
    const notLive = await buildLimitChange(off, "max_leverage", "1");
    expect(await refusal(console_.limitChange({ request: notLive, assertion: ASSERTION }))).toEqual(
      [400, `${off} is not a live strategy`],
    );
  });

  test("shows the latest changes with their undo and what the supervisor said, and only reads its rows", async () => {
    const strategy = await live();
    const lower = await buildLimitChange(strategy, "max_orders_per_day", "20");
    await console_.limitChange({ request: lower, assertion: null });
    const raise = await buildLimitChange(strategy, "max_orders_per_day", "30");
    await console_.limitChange({ request: raise, assertion: ASSERTION });
    await console_.undoRequest(raise.id, "console:user-1");
    await asAdmin(
      as(store.itemsAdmin, "item_supervisor"),
      "INSERT INTO request_outcomes (request, strategy, writer, outcome, reason) VALUES ($1, $2, 'supervisor', 'applied', NULL)",
      [lower.id, strategy],
    );
    expect((await console_.tunables(strategy)).changes).toEqual([
      expect.objectContaining({
        id: raise.id,
        kind: "limit",
        limit: "max_orders_per_day",
        value: "30",
        signed: true,
        undone: true,
        outcomes: {},
      }),
      expect.objectContaining({
        id: lower.id,
        kind: "limit",
        value: "20",
        signed: false,
        undone: false,
        outcomes: { supervisor: { outcome: "applied", reason: null, at: expect.any(String) } },
      }),
    ]);

    // The console appends changes; it never changes one, nor the values in force.
    for (const statement of [
      `UPDATE limit_changes SET body = body WHERE strategy = '${strategy}'`,
      `DELETE FROM limit_changes WHERE strategy = '${strategy}'`,
    ]) {
      await expect(asRole(store.itemsAdmin, "item_console", statement)).rejects.toThrow(
        /permission denied|append-only/,
      );
    }
    for (const statement of [
      `UPDATE strategy_limits SET value = '1' WHERE strategy = '${strategy}'`,
      `INSERT INTO strategy_limits (strategy, "limit", value, request) VALUES ('${strategy}', 'max_leverage', '1', '${hex("f")}')`,
    ]) {
      await expect(asRole(store.mainAdmin, "arb_console", statement)).rejects.toThrow(
        /permission denied/,
      );
    }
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

  test("reads each live strategy's account, its limits in force and the opens the signer accepted today", async () => {
    const strategy = id("Run");
    const m = remote({ id: strategy });
    await agentStrategy(store.mainAdmin, {
      id: strategy,
      agent: "agent-run",
      manifest: { hash: hashOf(m), body: m },
    });
    await main(
      "INSERT INTO strategy_accounts (strategy, ts, equity, margin_ratio, positions) " +
        "VALUES ($1, '2026-12-09T11:59:00Z', 1000.5, 0.12, $2)",
      [strategy, JSON.stringify([{ instrument: "BTC-USD-PERP", contracts: "-2" }])],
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
    // An open and a reprice of it; not the close, not yesterday's open.
    expect(facts.ordersToday[strategy]).toBe(2);
    // Beside an order waiting for approval: the position it moves, as the host reported it,
    // and the opens today against the cap.
    const waiting = await host.place(
      strategy,
      "o5",
      { kind: "close", order },
      { expires_at: new Date(Date.now() + 60_000).toISOString() },
    );
    expect(await console_.pendingContext(waiting, new Date("2026-12-09T12:00:00Z"))).toEqual({
      position: { before: "-2", after: "-1" },
      today: { used: 2, cap: 40 },
    });
    expect(facts.strategies.find((s) => s.id === strategy)).toMatchObject({
      limits: { maxOrdersPerDay: 40 },
      publishSecs: 60,
    });
    // A limit a human lowered on the parameter page counts against the value in force.
    await asAdmin(
      as(store.mainAdmin, "arb_supervisor"),
      'INSERT INTO strategy_limits (strategy, "limit", value, request) VALUES ($1, $2, $3, $4)',
      [strategy, "max_orders_per_day", "3", hex("f")],
    );
    expect(
      (await console_.runBoard(new Date("2026-12-09T12:00:00Z"))).strategies.find(
        (s) => s.id === strategy,
      ),
    ).toMatchObject({ limits: { maxOrdersPerDay: 3 } });
    expect(facts.accounts.find((a) => a.strategy === strategy)).toEqual({
      strategy,
      ts: "2026-12-09T11:59:00.000Z",
      equity: "1000.5",
      marginRatio: "0.12",
      positions: [{ instrument: "BTC-USD-PERP", contracts: "-2" }],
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

  test("reads how a strategy's equity and trading state changed (phase 2)", async () => {
    const strategy = id("Hist");
    const m = remote({ id: strategy });
    await agentStrategy(store.mainAdmin, {
      id: strategy,
      agent: "agent-hist",
      manifest: { hash: hashOf(m), body: m },
    });
    // As the risk monitor writes them: a sample a minute, a record of each tightening.
    for (const [ts, equity] of [
      ["2026-06-14T23:00:00Z", "1.0"],
      ["2026-06-15T06:59:00Z", "1.1"],
      ["2026-06-15T07:00:00Z", "1.2"],
      ["2026-06-15T07:30:00Z", "1.3"],
      ["2026-06-15T11:00:00Z", "1.25"],
    ]) {
      await main(
        "INSERT INTO equity_snapshots (strategy, ts, equity, margin_ratio) VALUES ($1, $2, $3, 0.1)",
        [strategy, ts, equity],
      );
    }
    // As the writers of `trading_state` change it: the risk monitor tightens, the same state is
    // written again (no change), the operator halts every strategy and lets them go, a passkey
    // resumes this one. The trigger records each change.
    const set = (who: string, state: string, reason: string, at: string) =>
      main(
        "INSERT INTO trading_state (strategy, state, reason, updated_at) VALUES ($1, $2, $3, $4) " +
          "ON CONFLICT (strategy) DO UPDATE SET state = EXCLUDED.state, " +
          "reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at",
        [who, state, reason, at],
      );
    await set(strategy, "REDUCING", "loss", "2026-06-15T08:00:00Z");
    await set(strategy, "HALTED", "margin", "2026-06-15T09:00:00Z");
    await set(strategy, "HALTED", "margin", "2026-06-15T09:10:00Z");
    await set("*", "HALTED", "operator: halt", "2026-06-15T09:20:00Z");
    await set("*", "ACTIVE", "", "2026-06-15T09:40:00Z");
    await set(strategy, "ACTIVE", "resumed", "2026-06-15T10:00:00Z");

    const now = new Date("2026-06-15T12:00:00Z");
    const history = await console_.runHistory(strategy, "1d", now);
    // The last sample of each five minutes, since a day before.
    expect(history.range).toBe("1d");
    expect(history.curve.map((p) => p.equity)).toEqual([1.0, 1.1, 1.2, 1.3, 1.25]);
    // Midnight in Vancouver (UTC-7 in June) was 07:00 UTC.
    expect(history.opening).toBe("1.2");
    // Every change newest first, those of '*' marked; the repeated write is not a change.
    // Sorted by time: '*' rows other tests wrote at today's time come first, so only this
    // day's are compared.
    const ours = history.states.filter((c) => c.ts.startsWith("2026-06-15"));
    expect(ours.map((c) => [c.state, c.reason, c.all, c.ts])).toEqual([
      ["ACTIVE", "resumed", false, "2026-06-15T10:00:00.000Z"],
      ["ACTIVE", "", true, "2026-06-15T09:40:00.000Z"],
      ["HALTED", "operator: halt", true, "2026-06-15T09:20:00.000Z"],
      ["HALTED", "margin", false, "2026-06-15T09:00:00.000Z"],
      ["REDUCING", "loss", false, "2026-06-15T08:00:00.000Z"],
    ]);
    expect(history.states.filter((c) => !c.all)).toHaveLength(3);
    expect(history.states.every((c) => c.act === null)).toBe(true);
    // An hour a point over the week; an unknown range reads as a week.
    const week = await console_.runHistory(strategy, "1y", now);
    expect(week.range).toBe("7d");
    expect(week.curve.map((p) => p.equity)).toEqual([1.0, 1.1, 1.3, 1.25]);
    expect((await refusal(console_.runHistory("not a name", "1d", now)))[0]).toBe(404);

    const facts = await console_.runBoard(now);
    expect(facts.opening[strategy]).toBe("1.2");
    const trend = (f: typeof facts) =>
      f.trend.filter((p) => p.strategy === strategy).map((p) => p.equity);
    expect(trend(facts)).toEqual(["1.0", "1.1", "1.3", "1.25"]);

    // The week's trend is read at most once in five minutes, not on each 15 s refresh.
    await main(
      "INSERT INTO equity_snapshots (strategy, ts, equity, margin_ratio) VALUES ($1, $2, '1.4', 0.1)",
      [strategy, "2026-06-15T11:59:00Z"],
    );
    expect(trend(await console_.runBoard(new Date("2026-06-15T12:04:00Z")))).toEqual([
      "1.0",
      "1.1",
      "1.3",
      "1.25",
    ]);
    expect(trend(await console_.runBoard(new Date("2026-06-15T12:05:00Z")))).toEqual([
      "1.0",
      "1.1",
      "1.3",
      "1.4",
    ]);

    // A host's first samples show at once: a kept read that lacks a host which has reported
    // since is read again, so an empty first read is never what the board shows.
    const fresh = id("Fresh");
    const fm = remote({ id: fresh });
    await agentStrategy(store.mainAdmin, {
      id: fresh,
      agent: "agent-fresh",
      manifest: { hash: hashOf(fm), body: fm },
    });
    await main(
      "INSERT INTO strategy_accounts (strategy, ts, equity, margin_ratio, positions) " +
        "VALUES ($1, '2026-06-15T12:06:00Z', 2.0, 0.1, '[]')",
      [fresh],
    );
    await main(
      "INSERT INTO equity_snapshots (strategy, ts, equity, margin_ratio) VALUES ($1, $2, '2.0', 0.1)",
      [fresh, "2026-06-15T12:06:00Z"],
    );
    const later = await console_.runBoard(new Date("2026-06-15T12:07:00Z"));
    expect(later.opening[fresh]).toBe("2.0");
    expect(later.trend.filter((p) => p.strategy === fresh).map((p) => p.equity)).toEqual(["2.0"]);
  });

  test("the console reads the history and never writes it", async () => {
    for (const table of ["equity_snapshots", "trading_state_history"]) {
      await asRole(store.mainAdmin, "arb_console", `SELECT count(*) FROM ${table}`);
      await expect(
        asRole(store.mainAdmin, "arb_console", `DELETE FROM ${table}`),
      ).rejects.toThrow();
    }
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
