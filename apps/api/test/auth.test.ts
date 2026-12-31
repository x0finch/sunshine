// Who somebody is, is Better Auth's to say: what was kept before it stands as it stood, and what it
// lets in and keeps out.
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import type { People } from "@sunshine/shared/views";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";
import {
  add,
  ask,
  releaseAgain,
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

describe("while the Worker before this one still serves, and once this one has taken over", () => {
  let w: Worker;
  let owner: SoftPasskey;
  let late: SoftPasskey;
  const KEPT = "an-agent-there-from-the-start-000000000000";
  const LEFT = "an-agent-removed-in-the-meantime-0000000000";
  const NEW = "an-agent-added-in-the-meantime-000000000000";
  const AT = "2026-11-01T08:00:00.123Z";
  const FAR = "2099-01-01T00:00:00.000Z";
  beforeAll(async () => {
    owner = await SoftPasskey.create("sunshine.test", ORIGIN);
    late = await SoftPasskey.create("sunshine.test", ORIGIN);
    const key = async (p: SoftPasskey) => [p.id, toBase64Url(await p.cose()), await p.spki()];
    w = await start(undefined, undefined, {
      "0011_auth.sql": async (db) => {
        await db.batch([
          db
            .prepare(
              "INSERT INTO users (id, role, name, state, createdAt) VALUES ('owner', 'owner', '管理员', 'active', ?)",
            )
            .bind(AT),
          db
            .prepare(
              "INSERT INTO users (id, role, name, state, createdAt) VALUES ('v1', 'viewer', '要走的', 'active', ?)",
            )
            .bind(AT),
          db
            .prepare("INSERT INTO passkeys VALUES (?, 'owner', ?, ?, ?)")
            .bind(...(await key(owner)), AT),
          db
            .prepare("INSERT INTO agents VALUES ('a1', 'kept', 'active', ?, ?, ?)")
            .bind(await secretHash(KEPT), AT, AT),
          db
            .prepare("INSERT INTO agents VALUES ('a2', 'leaving', 'active', ?, ?, ?)")
            .bind(await secretHash(LEFT), AT, AT),
        ]);
      },
      // The migrations are applied and everything was carried once; the deploy has not come yet, and
      // the Worker of then lets a viewer in, adds an agent, and removes a viewer and an agent.
      handover: async (db) => {
        await db.batch([
          db
            .prepare(
              "INSERT INTO users (id, role, name, state, createdAt) VALUES ('v2', 'viewer', '后来的', 'active', ?)",
            )
            .bind(AT),
          db
            .prepare("INSERT INTO passkeys VALUES (?, 'v2', ?, ?, ?)")
            .bind(...(await key(late)), AT),
          db
            .prepare("INSERT INTO agents VALUES ('a3', 'later', 'added', ?, ?, ?)")
            .bind(await secretHash(NEW), FAR, AT),
          db.prepare(
            "UPDATE agents SET state = 'removed', credentialHash = 'revoked:' || id WHERE id = 'a2'",
          ),
          db.prepare("UPDATE users SET state = 'removed' WHERE id = 'v1'"),
        ]);
      },
    });
  }, 60_000);
  afterAll(() => w.mf.dispose());
  const everything = async () => {
    const all = await w.db.batch([
      w.db.prepare("SELECT * FROM user ORDER BY id"),
      w.db.prepare("SELECT * FROM passkey ORDER BY id"),
      w.db.prepare("SELECT id, key, referenceId FROM apikey ORDER BY id"),
    ]);
    return JSON.stringify(all.map((found) => found.results));
  };

  it("what that Worker did before the deploy came with it", async () => {
    expect((await signIn(w, late)).status).toBe(200);
    expect((await tool(w, NEW, "list_strategies")).error).toBe(false);
    expect((await tool(w, KEPT, "list_strategies")).error).toBe(false);
    expect((await w.call("/mcp", { ...post({}), as: LEFT })).status).toBe(401);
    const people = await w.db.prepare("SELECT id, state FROM user ORDER BY id").all();
    expect(people.results).toEqual([
      { id: "engine", state: "active" },
      { id: "owner", state: "active" },
      { id: "v1", state: "removed" },
      { id: "v2", state: "active" },
    ]);
    const keys = await w.db.prepare("SELECT id FROM apikey ORDER BY id").all();
    expect(keys.results.map((k) => k.id)).toEqual(["a1", "a3", "engine"]);
  });

  it("a credential opens nothing for an agent that stands no more, whatever is kept of it", async () => {
    await w.db.prepare("UPDATE agents SET state = 'removed' WHERE id = 'a3'").run();
    expect((await w.call("/mcp", { ...post({}), as: NEW })).status).toBe(401);
    await w.db.prepare("UPDATE agents SET state = 'active' WHERE id = 'a3'").run();
  });

  it("once this Worker has taken over, nobody and no passkey is brought: a lost phone's stays gone", async () => {
    const before = await everything();
    await releaseAgain(w.db as unknown as D1Database);
    expect(await everything()).toBe(before);
    // The phone is lost. As the steps say: the owner's rows go, here and in the tables of before.
    await w.db.batch([
      w.db.prepare("DELETE FROM passkey WHERE userId = 'owner'"),
      w.db.prepare("DELETE FROM session WHERE userId = 'owner'"),
      w.db.prepare("DELETE FROM user WHERE id = 'owner'"),
    ]);
    // A release in between, and one after the setup: neither brings anything back, with the old
    // rows still there as with them gone.
    await releaseAgain(w.db as unknown as D1Database);
    expect((await signIn(w, owner)).status).toBe(401);
    const again = await setUp(w);
    await releaseAgain(w.db as unknown as D1Database);
    expect((await signIn(w, owner)).status).toBe(401);
    const { owner: who } = await json<People>(w.call("/api/people", { as: again }));
    expect(who.keys.map((k) => k.id)).toEqual([again.key.id]);
  });

  it("gone back to and come forward from: who that Worker removed is removed, and its new agent heard", async () => {
    const LATER = "an-agent-added-while-gone-back-000000000000";
    const session = { cookie: cookieOf(await signIn(w, late)), key: late };
    expect((await w.call("/api/board", { as: session })).status).toBe(200);
    // The Worker of then serves again for a while, and writes as it writes.
    await w.db.batch([
      w.db.prepare("UPDATE users SET state = 'removed' WHERE id = 'v2'"),
      w.db
        .prepare("INSERT INTO agents VALUES ('a5', 'while back', 'added', ?, ?, ?)")
        .bind(await secretHash(LATER), FAR, AT),
    ]);
    await releaseAgain(w.db as unknown as D1Database);
    expect((await w.call("/api/board", { as: session })).status).toBe(401);
    expect((await signIn(w, late)).status).toBe(401);
    expect((await tool(w, LATER, "list_strategies")).error).toBe(false);
  });
});

describe("a phone lost while the Worker of before serves", () => {
  const AT = "2026-11-01T08:00:00.123Z";
  const old = async (p: SoftPasskey) => [p.id, toBase64Url(await p.cose()), await p.spki()];
  /** That Worker's own steps: the owner's rows go from its tables, and he sets up again there. */
  const lostAndSetUpAgain = async (db: D1Database, next: SoftPasskey) => {
    await db.batch([
      db.prepare("DELETE FROM passkeys WHERE userId = 'owner'"),
      db.prepare("DELETE FROM sessions WHERE userId = 'owner'"),
      db.prepare("DELETE FROM users WHERE id = 'owner'"),
    ]);
    await db.batch([
      db
        .prepare(
          "INSERT INTO users (id, role, name, state, createdAt) VALUES ('owner', 'owner', '管理员', 'active', ?)",
        )
        .bind(AT),
      db
        .prepare("INSERT INTO passkeys VALUES (?, 'owner', ?, ?, ?)")
        .bind(...(await old(next)), AT),
    ]);
  };
  const before = (lost: SoftPasskey) => ({
    "0011_auth.sql": async (db: D1Database) => {
      await db.batch([
        db
          .prepare(
            "INSERT INTO users (id, role, name, state, createdAt) VALUES ('owner', 'owner', '管理员', 'active', ?)",
          )
          .bind(AT),
        db
          .prepare("INSERT INTO passkeys VALUES (?, 'owner', ?, ?, ?)")
          .bind(...(await old(lost)), AT),
      ]);
    },
  });

  it("before this Worker's first deploy came through: the lost passkey is not the owner's here", async () => {
    const lost = await SoftPasskey.create("sunshine.test", ORIGIN);
    const next = await SoftPasskey.create("sunshine.test", ORIGIN);
    // The first release carried everything and its deploy failed; the phone is lost; the next comes through.
    const w = await start(undefined, undefined, {
      ...before(lost),
      handover: (db) => lostAndSetUpAgain(db, next),
    });
    try {
      expect((await signIn(w, lost)).status).toBe(401);
      const session: Session = { cookie: cookieOf(await signIn(w, next)), key: next };
      const { owner: who } = await json<People>(w.call("/api/people", { as: session }));
      expect(who.keys.map((k) => k.id)).toEqual([next.id]);
    } finally {
      await w.mf.dispose();
    }
  }, 60_000);

  it("gone back to after this one took over: the lost passkey and its sessions end here, and the setup is done again", async () => {
    const lost = await SoftPasskey.create("sunshine.test", ORIGIN);
    const next = await SoftPasskey.create("sunshine.test", ORIGIN);
    const w = await start(undefined, undefined, before(lost));
    try {
      const db = w.db as unknown as D1Database;
      const open: Session = { cookie: cookieOf(await signIn(w, lost)), key: lost };
      expect((await w.call("/api/board", { as: open })).status).toBe(200);
      await lostAndSetUpAgain(db, next);
      await releaseAgain(db);
      expect((await w.call("/api/board", { as: open })).status).toBe(401);
      expect((await signIn(w, lost)).status).toBe(401);
      // No passkey is brought over any more, so the owner has none here, and sets up once more.
      expect((await signIn(w, next)).status).toBe(401);
      const again = await setUp(w);
      expect(await json(w.call("/api/me", { as: again }))).toMatchObject({ role: "owner" });
      // And a later release leaves the passkey he made here alone.
      await releaseAgain(db);
      expect(await json(w.call("/api/me", { as: again }))).toMatchObject({ role: "owner" });
    } finally {
      await w.mf.dispose();
    }
  }, 60_000);
});

describe("a failure on this side is one, whatever Better Auth makes of it", () => {
  let w: Worker;
  let owner: Session;
  let agent: string;
  beforeAll(async () => {
    w = await start();
    owner = await setUp(w);
    agent = await add(w, owner, "addAgent", "an agent");
  }, 60_000);
  afterAll(() => w.mf.dispose());
  /** The database refuses one kind of statement on one table, for as long as `work` takes. */
  async function failing(what: string, work: () => Promise<void>): Promise<void> {
    await w.db
      .prepare(`CREATE TRIGGER down BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'down'); END`)
      .run();
    try {
      await work();
    } finally {
      await w.db.prepare("DROP TRIGGER down").run();
    }
  }

  it("a credential that could not be looked up is not called a wrong one", async () => {
    await failing("UPDATE ON apikey", async () => {
      expect((await w.call("/mcp", { ...post({}), as: agent })).status).toBe(500);
      expect((await w.call("/engine/session", { method: "POST", as: ENGINE })).status).toBe(500);
    });
    expect((await tool(w, agent, "list_strategies")).error).toBe(false);
  });

  it("a sign-in that could not be stored is not called a wrong passkey, nor one that ran out", async () => {
    await failing("INSERT ON session", async () => {
      expect((await signIn(w, owner.key)).status).toBe(500);
    });
    expect((await signIn(w, owner.key)).status).toBe(200);
    // A passkey nobody knows is still a wrong one.
    const stranger = await SoftPasskey.create("sunshine.test", ORIGIN);
    expect((await signIn(w, stranger)).status).toBe(401);
  });

  it("is the call's own that it happened in, and not what a caller writes into an error", async () => {
    const guest = await join(w, await add(w, owner, "invite", "捣乱的"));
    const { viewers } = await json<People>(w.call("/api/people", { as: owner }));
    await ask(w, owner, request("removeViewer", viewers.find((v) => v.name === "捣乱的")!.id));
    // Removed, he answers with words of the database's in what the passkey signed, again and again,
    // while the owner and the engine call.
    const noise = async (): Promise<number> => {
      const asked = await w.call("/api/session/challenge", post({}));
      const { challenge } = await json<{ challenge: string }>(asked);
      const answer = post(await guest.key.assert(challenge, "D1_ERROR: SQLITE_ERROR"));
      const told = await w.call("/api/session", {
        ...answer,
        headers: { cookie: cookieOf(asked) },
      });
      return told.status;
    };
    const sync = { ...post({ after: 0, uploads: [] }), as: ENGINE };
    const loops = async <T>(n: number, times: number, one: () => Promise<T>): Promise<T[]> => {
      const each = Array.from({ length: n }, async () => {
        const out: T[] = [];
        for (let i = 0; i < times; i++) out.push(await one());
        return out;
      });
      return (await Promise.all(each)).flat();
    };
    const [his, mine, engines] = await Promise.all([
      loops(20, 6, noise),
      loops(4, 15, async () => (await w.call("/api/me", { as: owner })).status),
      loops(4, 15, async () => (await w.call("/engine/sync", sync)).status),
    ]);
    expect([...new Set(his)]).toEqual([401]);
    expect([...new Set(mine)]).toEqual([200]);
    expect([...new Set(engines)]).toEqual([200]);
    // And where the database does fail for one, as for an agent whose credential cannot be looked
    // up, it fails for that one: the owner, who calls meanwhile, is answered.
    await failing("UPDATE ON apikey", async () => {
      const [agents, owners] = await Promise.all([
        loops(12, 8, async () => (await w.call("/mcp", { ...post({}), as: agent })).status),
        loops(6, 16, async () => (await w.call("/api/me", { as: owner })).status),
      ]);
      expect([...new Set(agents)]).toEqual([500]);
      expect([...new Set(owners)]).toEqual([200]);
    });
  }, 60_000);

  it("a sign-out that could not be stored is not called done", async () => {
    const session: Session = { cookie: cookieOf(await signIn(w, owner.key)), key: owner.key };
    await failing("DELETE ON session", async () => {
      expect((await w.call("/api/session/end", { ...post({}), as: session })).status).toBe(500);
    });
    expect((await w.call("/api/board", { as: session })).status).toBe(200);
    expect((await w.call("/api/session/end", { ...post({}), as: session })).status).toBe(200);
    expect((await w.call("/api/board", { as: session })).status).toBe(401);
  });
});

describe("a release with another credential for the engine", () => {
  it("ends the sessions given for the one before, and one with the same ends none", async () => {
    const w = await start();
    try {
      const db = w.db as unknown as D1Database;
      const session = async (credential: string) => {
        const given = await w.call("/engine/session", { method: "POST", as: credential });
        return given.status === 200 ? (await json<{ token: string }>(given)).token : given.status;
      };
      const heard = async (token: string) =>
        (await w.call("/engine/sync", { ...post({ after: 0, uploads: [] }), as: token })).status;
      const first = (await session(ENGINE)) as string;
      await releaseAgain(db);
      expect(await heard(first)).toBe(200);
      const other = "another-engine-credential-0000000000000000";
      await releaseAgain(db, other);
      expect(await heard(first)).toBe(401);
      expect(await session(ENGINE)).toBe(403);
      const second = await session(other);
      expect(typeof second).toBe("string");
      expect(await heard(second as string)).toBe(200);
    } finally {
      await w.mf.dispose();
    }
  }, 60_000);
});

describe("the setup", () => {
  it("whose passkey is stored after another's takes it away again, and signs nobody in", async () => {
    const fresh = await start();
    try {
      // Another setup is answered at the same moment: its passkey lands just before this one's.
      await fresh.db
        .prepare(
          `CREATE TRIGGER rival BEFORE INSERT ON passkey WHEN NEW.userId = 'owner' AND NEW.id != 'rival'
           BEGIN INSERT INTO passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp)
             VALUES ('rival', 'k', 'owner', 'rival', 0, 'multiDevice', 1); END`,
        )
        .run();
      const key = await SoftPasskey.create("sunshine.test", ORIGIN);
      const asked = await fresh.call("/api/setup/options", post({ code: CODE }));
      const { challenge } = await json<{ challenge: string }>(asked);
      // Under another name than the passkey's own, which nothing of what it signed says.
      const response = { ...(await key.register(challenge)), id: "AAAA", rawId: "AAAA" };
      const answer = post({ code: CODE, response });
      const done = await fresh.call("/api/setup", {
        ...answer,
        headers: { cookie: cookieOf(asked) },
      });
      expect(done.status).toBe(409);
      expect(done.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c))).toBe(false);
      const kept = await fresh.db.prepare("SELECT credentialID id FROM passkey").all();
      expect(kept.results).toEqual([{ id: "rival" }]);
      expect(await fresh.db.prepare("SELECT count(*) n FROM session").first("n")).toBe(0);
    } finally {
      await fresh.mf.dispose();
    }
  }, 60_000);

  it("answered by several at the same moment, makes one passkey and signs one in", async () => {
    for (let round = 0; round < 3; round++) {
      const fresh = await start();
      try {
        const eight = await Promise.all(
          Array.from({ length: 8 }, async () => {
            const key = await SoftPasskey.create("sunshine.test", ORIGIN);
            const asked = await fresh.call("/api/setup/options", post({ code: CODE }));
            const { challenge } = await json<{ challenge: string }>(asked);
            const answer = post({ code: CODE, response: await key.register(challenge) });
            return { key, answer, headers: { cookie: cookieOf(asked) } };
          }),
        );
        const done = await Promise.all(
          eight.map(({ answer, headers }) => fresh.call("/api/setup", { ...answer, headers })),
        );
        const made = done.filter((r) => r.status === 200);
        expect(done.map((r) => r.status).sort((a, b) => a - b)).toEqual([
          200,
          ...Array<number>(7).fill(409),
        ]);
        const kept = await fresh.db.prepare("SELECT credentialID id FROM passkey").all();
        expect(kept.results).toHaveLength(1);
        const sessions = await fresh.db.prepare("SELECT count(*) n FROM session").first("n");
        expect(sessions).toBe(1);
        const winner = eight.find((e) => e.key.id === kept.results[0]!.id)!;
        const session = { cookie: cookieOf(made[0]!), key: winner.key };
        expect(await json(fresh.call("/api/me", { as: session }))).toMatchObject({ role: "owner" });
      } finally {
        await fresh.mf.dispose();
      }
    }
  }, 120_000);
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
    // Nobody else's credential is given one.
    const agent = await add(w, owner, "addAgent", "an agent");
    for (const other of [agent, "x".repeat(43)])
      expect((await w.call("/engine/session", { method: "POST", as: other })).status).toBe(403);
    // Nor is the owner's session, though it comes in the same header.
    const asOwner = decodeURIComponent(owner.cookie.split("session_token=")[1]!.split(";")[0]!);
    expect((await w.call("/engine/sync", { ...sync, as: asOwner })).status).toBe(403);
  });

  it("the engine's session lasts a day however much it is used, and is no token of the database's", async () => {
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
    // The engine goes on.
    const sync = { ...post({ after: 0, uploads: [] }), as: ENGINE };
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

  it("an invitation is for its guest whatever cookie comes with it, however it is written", async () => {
    const value = owner.cookie.split("session_token=")[1]!;
    const name = owner.cookie.split("=")[0]!;
    for (const forged of [
      `${name} =${value}`,
      ` ${name}=${value}`,
      `${name}=${value}; ${name} =${value}`,
    ]) {
      const token = await add(
        w,
        owner,
        "invite",
        `客人 ${forged.length} ${Math.random()}`.slice(0, 30),
      );
      const guest = await SoftPasskey.create("sunshine.test", ORIGIN);
      const asked = await w.call("/api/invite/options", {
        ...post({ token }),
        headers: { cookie: forged },
      });
      const { challenge } = await json<{ challenge: string }>(asked);
      const made = await w.call("/api/invite", {
        ...post({ token, response: await guest.register(challenge) }),
        headers: { cookie: `${forged}; ${cookieOf(asked)}` },
      });
      expect(made.status).toBe(200);
      const session: Session = { cookie: cookieOf(made), key: guest };
      expect(await json(w.call("/api/me", { as: session }))).toMatchObject({ role: "viewer" });
    }
    const { owner: who } = await json<People>(w.call("/api/people", { as: owner }));
    expect(who.keys.map((k) => k.id)).toEqual([owner.key.id]);
  });

  it("an answer Better Auth could not store spends no invitation", async () => {
    const token = await add(w, owner, "invite", "再试一次的");
    const guest = await SoftPasskey.create("sunshine.test", ORIGIN);
    const ask1 = await w.call("/api/invite/options", post({ token }));
    const first = await json<{ challenge: string }>(ask1);
    const made = await guest.register(first.challenge);
    // Its shape is wrong where Better Auth reads it only after it has let the guest in.
    const wrong = { ...made, response: { ...made.response, transports: "internal" } };
    const refused = await w.call("/api/invite", {
      ...post({ token, response: wrong }),
      headers: { cookie: cookieOf(ask1) },
    });
    expect(refused.status).toBe(400);
    // And a passkey somebody has already is nobody's new one.
    const ask2 = await w.call("/api/invite/options", post({ token }));
    const second = await json<{ challenge: string }>(ask2);
    const taken = await w.call("/api/invite", {
      ...post({ token, response: await owner.key.register(second.challenge) }),
      headers: { cookie: cookieOf(ask2) },
    });
    expect(taken.status).toBe(409);
    // The invitation is as good as it was.
    expect(await json(w.call("/api/me", { as: await join(w, token) }))).toMatchObject({
      role: "viewer",
      name: "再试一次的",
    });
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

  it("of who signs in, neither the address nor the browser is kept", async () => {
    const asked = await w.call("/api/session/challenge", post({}));
    const { challenge } = await json<{ challenge: string }>(asked);
    const from = {
      cookie: cookieOf(asked),
      "x-forwarded-for": "203.0.113.9",
      "user-agent": "ua-1",
    };
    const signedIn = await w.call("/api/session", {
      ...post(await owner.key.assert(challenge)),
      headers: from,
    });
    expect(signedIn.status).toBe(200);
    const kept = await w.db.prepare("SELECT DISTINCT ipAddress, userAgent FROM session").all();
    expect(kept.results).toEqual([{ ipAddress: null, userAgent: null }]);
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
