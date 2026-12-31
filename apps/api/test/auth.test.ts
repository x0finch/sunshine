// Who somebody is, is Better Auth's to say: what was kept before it stands as it stood, and what it
// lets in and keeps out.
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import type { People } from "@sunshine/shared/views";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import {
  add,
  ask,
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
      "0010_auth.sql": async (db) => {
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
});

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
    // The credential itself is no session, and nobody else's credential is given one.
    const raw = "the-engine-credential-0000000000000";
    expect(raw).toBe(ENGINE);
    const plain = {
      ...post({ after: 0, uploads: [] }),
      headers: { authorization: `Bearer ${raw}` },
    };
    expect((await w.call("/engine/sync", plain)).status).toBe(401);
    const agent = await add(w, owner, "addAgent", "an agent");
    for (const other of [agent, "x".repeat(43)])
      expect((await w.call("/engine/session", { method: "POST", as: other })).status).toBe(403);
    // Nor is the owner's session, though it comes in the same header.
    const asOwner = decodeURIComponent(owner.cookie.split("session_token=")[1]!.split(";")[0]!);
    expect((await w.call("/engine/sync", { ...sync, as: asOwner })).status).toBe(403);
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
