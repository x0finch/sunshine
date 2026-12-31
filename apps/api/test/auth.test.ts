// Who somebody is, is Better Auth's to say: what was kept before it stands as it stood, and what it
// lets in and keeps out.
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import type { People } from "@sunshine/shared/views";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import {
  add,
  ask,
  carry,
  cookieOf,
  ENGINE,
  join,
  ORIGIN,
  post,
  request,
  setUp,
  start,
  tool,
  type Session,
  type Worker,
} from "./worker.ts";

const CODE = "the-code-a-human-typed-once-000000";
const json = async <T>(r: Promise<Response> | Response): Promise<T> =>
  (await (await r).json()) as T;
/** Signs in with a passkey, as a browser does: what it keeps of the question goes with the answer. */
async function signIn(w: Worker, key: SoftPasskey): Promise<Response> {
  const asked = await w.call("/api/session/challenge", post({}));
  const { challenge } = await json<{ challenge: string }>(asked);
  const answer = post(await key.assert(challenge));
  return w.call("/api/session", { ...answer, headers: { cookie: cookieOf(asked) } });
}

describe("what was kept before Better Auth", () => {
  let w: Worker;
  let owner: SoftPasskey;
  const AGENT = "an-agent-credential-from-before-00000000000";
  const GONE = "a-removed-agent-credential-000000000000000";
  const AT = "2026-11-01T08:00:00.123Z";
  beforeAll(async () => {
    owner = await SoftPasskey.create("sunshine.test", ORIGIN);
    w = await start(undefined, undefined, {
      // As the tables stood: a passkey's key in base64url beside its SPKI, a credential as its
      // SHA-256 in hexadecimal.
      "0011_auth.sql": async (db) => {
        const cose = toBase64Url(await owner.cose());
        const spki = await owner.spki();
        await db.batch([
          db
            .prepare(
              "INSERT INTO users (id, role, name, state, createdAt) VALUES ('owner', 'owner', '管理员', 'active', ?)",
            )
            .bind(AT),
          db
            .prepare(
              "INSERT INTO users (id, role, name, state, inviteHash, deadline, createdAt) VALUES ('v1', 'viewer', '林晓', 'invited', 'h', ?, ?)",
            )
            .bind("2099-01-01T00:00:00.000Z", AT),
          db
            .prepare("INSERT INTO passkeys VALUES (?, 'owner', ?, ?, ?)")
            .bind(owner.id, cose, spki, AT),
          db.prepare("INSERT INTO sessions VALUES ('old', 'owner', '2099-01-01T00:00:00.000Z')"),
          db
            .prepare("INSERT INTO agents VALUES ('a1', 'claude', 'active', ?, ?, ?)")
            .bind(await secretHash(AGENT), AT, AT),
          db
            .prepare("INSERT INTO agents VALUES ('a2', 'gone', 'removed', ?, ?, ?)")
            .bind(await secretHash(GONE), AT, AT),
        ]);
      },
    });
  }, 60_000);
  afterAll(() => w.mf.dispose());

  it("the owner signs in with the passkey there was, and it signs what it signed", async () => {
    const signedIn = await signIn(w, owner);
    expect(signedIn.status).toBe(200);
    const session: Session = { cookie: cookieOf(signedIn), key: owner };
    expect(await json(w.call("/api/me", { as: session }))).toMatchObject({ role: "owner" });
    // A request that takes the passkey's signature, checked against the key as it is kept now.
    const invited = await ask(w, session, request("invite", "新来的"));
    expect(await json(invited)).toMatchObject({ state: "applied" });
    // Known to the engine and the phone by what it was known by.
    const { owner: who, viewers } = await json<People>(w.call("/api/people", { as: session }));
    expect(who.keys).toEqual([{ id: owner.id, spki: await owner.spki() }]);
    expect(viewers[0]).toMatchObject({ id: "v1", name: "林晓", state: "invited", createdAt: AT });
  });

  it("an agent's credential opens what it opened, and a removed one nothing", async () => {
    expect((await tool(w, AGENT, "list_strategies")).error).toBe(false);
    expect((await w.call("/mcp", { ...post({}), as: GONE })).status).toBe(401);
    const kept = await w.db.prepare("SELECT id, referenceId FROM apikey ORDER BY id").all();
    expect(kept.results).toEqual([
      { id: "a1", referenceId: "a1" },
      { id: "engine", referenceId: "engine" },
    ]);
  });

  it("the sessions there were are over; what the Worker before this one reads is as it was", async () => {
    const old = { cookie: "__Host-session=old", key: owner };
    expect((await w.call("/api/board", { as: old })).status).toBe(401);
    // Should that Worker be put back, it finds its people, their passkeys and sessions, and its agents.
    const count = async (table: string) =>
      (await w.db.prepare(`SELECT count(*) n FROM ${table}`).first<number>("n"))!;
    expect([await count("users"), await count("passkeys"), await count("sessions")]).toEqual([
      2, 1, 1,
    ]);
    const hash = await w.db
      .prepare("SELECT credentialHash FROM agents WHERE id = 'a1'")
      .first<string>("credentialHash");
    expect(hash).toBe(await secretHash(AGENT));
  });

  it("an engine from before is heard with its credential in every call", async () => {
    const plain = {
      ...post({ after: 0, uploads: [] }),
      headers: { authorization: `Bearer ${ENGINE}` },
    };
    expect((await w.call("/engine/sync", plain)).status).toBe(200);
  });

  it("what the Worker before this one did since is carried over with the next release", async () => {
    const db = w.db as unknown as D1Database;
    const late = await SoftPasskey.create("sunshine.test", ORIGIN);
    const NEW = "an-agent-added-by-the-worker-before-0000000";
    // That Worker serves again: it lets a viewer in with a passkey, adds an agent, and removes one
    // it had, each as it writes them.
    await db.batch([
      db
        .prepare(
          "INSERT INTO users (id, role, name, state, createdAt) VALUES ('v2', 'viewer', '后来的', 'active', ?)",
        )
        .bind(AT),
      db
        .prepare("INSERT INTO passkeys VALUES (?, 'v2', ?, ?, ?)")
        .bind(late.id, toBase64Url(await late.cose()), await late.spki(), AT),
      db
        .prepare("INSERT INTO agents VALUES ('a3', 'later', 'added', ?, ?, ?)")
        .bind(await secretHash(NEW), "2099-01-01T00:00:00.000Z", AT),
      db
        .prepare("INSERT INTO agents VALUES ('a4', 'leaving', 'active', ?, ?, ?)")
        .bind(await secretHash(GONE + "4"), AT, AT),
    ]);
    await carry(db);
    expect((await tool(w, GONE + "4", "list_strategies")).error).toBe(false);
    await db.batch([
      db.prepare(
        "UPDATE agents SET state = 'removed', credentialHash = 'revoked:' || id WHERE id = 'a4'",
      ),
      db.prepare("UPDATE users SET state = 'removed' WHERE id = 'v2'"),
    ]);
    // Before it is carried over, a credential already opens nothing for an agent that stands no more.
    expect((await w.call("/mcp", { ...post({}), as: GONE + "4" })).status).toBe(401);
    const before = await signIn(w, late);
    expect(before.status).toBe(200);
    await carry(db);
    // Removed there, removed here: the session ends, and the passkey signs in no more.
    expect(
      (await w.call("/api/board", { as: { cookie: cookieOf(before), key: late } })).status,
    ).toBe(401);
    expect((await signIn(w, late)).status).toBe(401);
    expect((await tool(w, NEW, "list_strategies")).error).toBe(false);
    const keys = await w.db.prepare("SELECT id FROM apikey ORDER BY id").all();
    expect(keys.results.map((k) => k.id)).toEqual(["a1", "a3", "engine"]);
    // Carried again, nothing is another.
    const all = async () =>
      JSON.stringify(
        await w.db.batch([
          w.db.prepare("SELECT * FROM user ORDER BY id"),
          w.db.prepare("SELECT * FROM passkey ORDER BY id"),
          w.db.prepare("SELECT id, key, referenceId FROM apikey ORDER BY id"),
        ]),
      ).replace(/"meta":\{[^}]*\}/g, "");
    const once = await all();
    await carry(db);
    expect(await all()).toBe(once);
  });

  it("who is removed now is removed for the Worker before this one too", async () => {
    const session: Session = { cookie: cookieOf(await signIn(w, owner)), key: owner };
    await ask(w, session, request("removeAgent", "a1"));
    await ask(w, session, request("removeViewer", "v1"));
    expect((await w.call("/mcp", { ...post({}), as: AGENT })).status).toBe(401);
    const was = await w.db
      .prepare(
        "SELECT (SELECT credentialHash FROM agents WHERE id = 'a1') hash, (SELECT state FROM users WHERE id = 'v1') viewer",
      )
      .first();
    expect(was).toEqual({ hash: "revoked:a1", viewer: "removed" });
  });
});

/** The engine's credential once the scene of its session has replaced it. */
const OTHER = "another-engine-credential-0000000000000000";
describe("who is let in", () => {
  let w: Worker;
  let owner: Session;
  beforeAll(async () => {
    w = await start();
    owner = await setUp(w);
  }, 60_000);
  afterAll(() => w.mf.dispose());

  it("the engine is given a session for its credential alone, and is the engine with it", async () => {
    const given = await w.call("/engine/session", { method: "POST", as: ENGINE });
    expect(given.status).toBe(200);
    const { token } = await json<{ token: string }>(given);
    const sync = { ...post({ after: 0, uploads: [] }), as: token };
    expect((await w.call("/engine/sync", sync)).status).toBe(200);
    // Its session is the engine's and nobody else's.
    expect((await w.call("/api/board", { as: token })).status).toBe(403);
    // Nobody else's credential is given one.
    const agent = await add(w, owner, "addAgent", "an agent");
    for (const other of [agent, "x".repeat(43)])
      expect((await w.call("/engine/session", { method: "POST", as: other })).status).toBe(403);
    // Nor is the owner's session, though it comes in the same header.
    const asOwner = decodeURIComponent(owner.cookie.split("session_token=")[1]!.split(";")[0]!);
    expect((await w.call("/engine/sync", { ...sync, as: asOwner })).status).toBe(403);
  });

  it("the engine's session lasts a day however much it is used, and ends with its credential", async () => {
    const given = await w.call("/engine/session", { method: "POST", as: ENGINE });
    const { token } = await json<{ token: string }>(given);
    const [id] = token.split(".");
    const until = async () => {
      const kept = w.db.prepare("SELECT expiresAt FROM session WHERE token = ?").bind(id);
      return (await kept.first<number>("expiresAt"))!;
    };
    const DAY = 86_400_000;
    const first = await until();
    expect(Math.abs(first - Date.now() - DAY)).toBeLessThan(60_000);
    // Used, and used again once it is old enough to be prolonged where sessions are.
    const sync = { ...post({ after: 0, uploads: [] }), as: token };
    expect((await w.call("/engine/sync", sync)).status).toBe(200);
    await w.db
      .prepare("UPDATE session SET createdAt = ?1, updatedAt = ?1 WHERE token = ?2")
      .bind(Date.now() - 2 * DAY, id)
      .run();
    expect((await w.call("/engine/sync", sync)).status).toBe(200);
    expect(await until()).toBe(first);
    // What the database keeps of a session opens nothing: it lacks the signature.
    expect((await w.call("/engine/sync", { ...sync, as: id! })).status).toBe(401);
    const stored = await w.db
      .prepare("SELECT token FROM session WHERE userId = 'owner' LIMIT 1")
      .first<string>("token");
    const asStored = { headers: { authorization: `Bearer ${stored}` } };
    expect((await w.call("/api/board", asStored)).status).toBe(401);
    // Another credential, written as the release writes it: the session given for the one before is
    // over, and the engine with the new one is given another.
    const other = OTHER;
    const digest = await crypto.subtle.digest("SHA-256", Buffer.from(other));
    const hash = Buffer.from(digest).toString("base64url");
    await w.db.batch([
      w.db
        .prepare(
          "DELETE FROM session WHERE userId = 'engine' AND NOT EXISTS (SELECT 1 FROM apikey WHERE id = 'engine' AND key = ?)",
        )
        .bind(hash),
      w.db.prepare("UPDATE apikey SET key = ? WHERE id = 'engine'").bind(hash),
    ]);
    expect((await w.call("/engine/sync", sync)).status).toBe(401);
    expect((await w.call("/engine/session", { method: "POST", as: other })).status).toBe(200);
    expect((await w.call("/engine/session", { method: "POST", as: ENGINE })).status).toBe(403);
  });

  it("an invitation taken where the owner is signed in makes a viewer, and the owner no passkey", async () => {
    const token = await add(w, owner, "invite", "借手机的客人");
    const guest = await SoftPasskey.create("sunshine.test", ORIGIN);
    // On the owner's own phone: his session comes with both calls.
    const asked = await w.call("/api/invite/options", { ...post({ token }), as: owner });
    const { challenge } = await json<{ challenge: string }>(asked);
    const made = await w.call("/api/invite", {
      ...post({ token, response: await guest.register(challenge) }),
      headers: { cookie: `${owner.cookie}; ${cookieOf(asked)}` },
    });
    expect(made.status).toBe(200);
    const session: Session = { cookie: cookieOf(made), key: guest };
    const me = { role: "viewer", name: "借手机的客人" };
    expect(await json(w.call("/api/me", { as: session }))).toMatchObject(me);
    const again: Session = { cookie: cookieOf(await signIn(w, guest)), key: guest };
    expect(await json(w.call("/api/me", { as: again }))).toMatchObject(me);
    const { owner: who } = await json<People>(w.call("/api/people", { as: owner }));
    expect(who.keys.map((k) => k.id)).toEqual([owner.key.id]);
    // And what the guest's passkey signs is nobody's order to give.
    expect((await ask(w, session, request("addAgent", "不该有的"))).status).toBe(403);
  });

  it("what was asked of a passkey at the setup is no answer to an invitation", async () => {
    const fresh = await start();
    try {
      // Somebody with the setup code asks first, and waits.
      const early = await SoftPasskey.create("sunshine.test", ORIGIN);
      const asked = await fresh.call("/api/setup/options", post({ code: CODE }));
      const { challenge } = await json<{ challenge: string }>(asked);
      const real = await setUp(fresh);
      const token = await add(fresh, real, "invite", "客人");
      const answer = post({ token, response: await early.register(challenge) });
      const made = await fresh.call("/api/invite", {
        ...answer,
        headers: { cookie: cookieOf(asked) },
      });
      expect(made.status).toBe(403);
      const { owner: who, viewers } = await json<People>(fresh.call("/api/people", { as: real }));
      expect(who.keys.map((k) => k.id)).toEqual([real.key.id]);
      expect(viewers.map((v) => v.state)).toEqual(["invited"]);
      // Nor is it one to the setup, which is done.
      const again = post({ code: CODE, response: await early.register(challenge) });
      const second = await fresh.call("/api/setup", {
        ...again,
        headers: { cookie: cookieOf(asked) },
      });
      expect(second.status).toBe(409);
      // The invitation is still good for its guest.
      expect(await json(fresh.call("/api/me", { as: await join(fresh, token) }))).toMatchObject({
        role: "viewer",
      });
    } finally {
      await fresh.mf.dispose();
    }
  }, 60_000);

  it("a session ends thirty days after it began, however much it is used", async () => {
    const session: Session = { cookie: cookieOf(await signIn(w, owner.key)), key: owner.key };
    const id = decodeURIComponent(session.cookie.split("session_token=")[1]!).split(".")[0]!;
    const DAY = 86_400_000;
    const soon = Date.now() + DAY;
    await w.db
      .prepare("UPDATE session SET expiresAt = ?1, createdAt = ?2, updatedAt = ?2 WHERE token = ?3")
      .bind(soon, soon - 30 * DAY, id)
      .run();
    const used = await w.call("/api/board", { as: session });
    expect(used.status).toBe(200);
    const kept = w.db.prepare("SELECT expiresAt FROM session WHERE token = ?").bind(id);
    expect(await kept.first("expiresAt")).toBe(soon);
    await w.db
      .prepare("UPDATE session SET expiresAt = ? WHERE token = ?")
      .bind(Date.now() - 1, id)
      .run();
    expect((await w.call("/api/board", { as: session })).status).toBe(401);
  });

  it("the owner and the engine are not removed as one who looks on, and a long name is a name", async () => {
    for (const target of ["engine", "owner"]) {
      const asked = await ask(w, owner, request("removeViewer", target));
      expect(await json(asked)).toMatchObject({ state: "failed", answer: "没有这个访客" });
    }
    // The engine goes on: with the credential it has by now, it is given a session and is heard.
    const given = await w.call("/engine/session", { method: "POST", as: OTHER });
    const { token } = await json<{ token: string }>(given);
    const sync = { ...post({ after: 0, uploads: [] }), as: token };
    expect((await w.call("/engine/sync", sync)).status).toBe(200);
    expect(await json(w.call("/api/me", { as: owner }))).toMatchObject({ role: "owner" });
    // Eighty characters a request lets a name be; and "engine" is nobody's name yet.
    const long = await add(w, owner, "addAgent", "长".repeat(80));
    expect((await tool(w, long, "list_strategies")).error).toBe(false);
    await add(w, owner, "addAgent", "engine");
    // Of a credential only its hash is kept.
    const starts = await w.db.prepare("SELECT DISTINCT start FROM apikey").all();
    expect(starts.results).toEqual([{ start: null }]);
  });

  it("a write with the owner's cookie from another site is refused, whatever else comes with it", async () => {
    const elsewhere = { cookie: owner.cookie, origin: "https://elsewhere.example" };
    const off = (more: Record<string, string>) =>
      w.call("/api/phones/off", { ...post({ hash: "x" }), headers: { ...elsewhere, ...more } });
    expect((await off({})).status).toBe(403);
    expect((await off({ authorization: `Bearer ${"z".repeat(40)}` })).status).toBe(403);
  });

  it("who is removed signs in no more, though the passkey is still theirs", async () => {
    const guest = await join(w, await add(w, owner, "invite", "客人"));
    expect((await w.call("/api/board", { as: guest })).status).toBe(200);
    const { viewers } = await json<People>(w.call("/api/people", { as: owner }));
    await ask(w, owner, request("removeViewer", viewers.find((v) => v.name === "客人")!.id));
    expect((await w.call("/api/board", { as: guest })).status).toBe(401);
    const again = await signIn(w, guest.key);
    expect(again.status).toBe(401);
    expect(again.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
  });

  it("signed out, the session opens nothing", async () => {
    const signedIn = await signIn(w, owner.key);
    const session: Session = { cookie: cookieOf(signedIn), key: owner.key };
    expect((await w.call("/api/board", { as: session })).status).toBe(200);
    expect((await w.call("/api/session/end", { ...post({}), as: session })).status).toBe(200);
    expect((await w.call("/api/board", { as: session })).status).toBe(401);
  });

  it("an invitation makes one passkey, and none of Better Auth's own addresses is served", async () => {
    const token = await add(w, owner, "invite", "只来一次");
    await join(w, token);
    await expect(join(w, token)).rejects.toThrow("邀请");
    for (const path of ["/api/auth/get-session", "/api/auth/passkey/generate-register-options"])
      expect((await w.call(path)).status).toBe(404);
  });

  it("an owner whose passkey was never stored is none: the setup is done again", async () => {
    const fresh = await start();
    try {
      await fresh.db
        .prepare(
          "INSERT INTO user (id, role, name, email, state, createdAt, updatedAt) VALUES ('owner', 'owner', '管理员', 'owner@sunshine.invalid', 'active', 0, 0)",
        )
        .run();
      expect(await json(fresh.call("/api/me"))).toMatchObject({ setup: true });
      const made = await setUp(fresh);
      expect(await json(fresh.call("/api/me", { as: made }))).toMatchObject({ role: "owner" });
    } finally {
      await fresh.mf.dispose();
    }
  }, 60_000);
});
