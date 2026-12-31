import { secretHash } from "@sunshine/shared/bytes";
import { LINE } from "@sunshine/shared/link";
import { Assertion } from "@sunshine/shared/requests";
import { and, eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import * as auth from "./auth.ts";
import * as keeping from "./kept.ts";
import { dbOf } from "./db.ts";
import { sync } from "./engine.ts";
import { iso, Refusal, type App, type Caller, type Env, type Role } from "./env.ts";
import { glanced, join, looked, watch } from "./line.ts";
import { mcp } from "./mcp.ts";
import * as phones from "./push.ts";
import * as reads from "./reads.ts";
import { readRequest, take } from "./requests.ts";
import { agents, passkey as keys, user } from "./schema.ts";
import { move, prune, sweep } from "./state.ts";
import { tell } from "./tell.ts";

type C = Context<App>;
/** A text that is JSON already, handed on as it is. */
const asJson = (c: C, text: string): Response =>
  c.body(text, 200, { "content-type": "application/json; charset=utf-8" });
/** A whole number from a query, or 0. */
const wholeOf = (given: string | undefined): number => {
  const n = Number(given ?? 0);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};
export interface Route {
  method: "get" | "post";
  path: string;
  roles: Role[];
  /** False where the route itself looks at what the caller shows, and nobody is asked who calls. */
  identifies?: false;
  run: (c: C) => Promise<Response>;
}

const ANYONE: Role[] = ["owner", "viewer", "agent", "engine", "anyone"];
const READERS: Role[] = ["owner", "viewer"];
const body = async (c: C): Promise<Record<string, unknown>> => {
  const v: unknown = await c.req.json().catch(() => null);
  if (typeof v !== "object" || v === null) throw new Refusal(400, "请求不是 JSON");
  return v as Record<string, unknown>;
};
/** Answers with what Better Auth has the browser keep: the session, or what a passkey was asked. */
const kept = (c: C, cookies: string[], answer: object = { ok: true }): Response => {
  for (const cookie of cookies) c.header("set-cookie", cookie, { append: true });
  return c.json(answer);
};

/** An owner who can sign in. One whose passkey was never stored is none: the setup is done again. */
const hasOwner = async (env: Env): Promise<boolean> => {
  const owner = await dbOf(env)
    .select({ id: user.id })
    .from(user)
    .innerJoin(keys, eq(keys.userId, user.id))
    .where(eq(user.role, "owner"))
    .limit(1);
  return owner.length > 0;
};
const OWNER = { id: "owner", name: "管理员", as: "owner" } as const;
const setupCode = async (c: C, code: unknown) => {
  if (await hasOwner(c.env)) throw new Refusal(409, "已经设置过了");
  if (typeof code !== "string" || (await secretHash(code)) !== c.env.SETUP_HASH)
    throw new Refusal(403, "设置码不对");
};
const invited = async (c: C, token: unknown) => {
  const db = dbOf(c.env);
  await sweep(db);
  const hash = await secretHash(String(token));
  const [u] = await db
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(and(eq(user.inviteHash, hash), eq(user.state, "invited")));
  if (u === undefined) throw new Refusal(404, "邀请不存在、用过了或者过期了");
  return u;
};
/** Every endpoint and who it serves. A route that names no role serves the owner only. */
export const ROUTES: Route[] = (
  [
    {
      method: "get",
      path: "/api/me",
      roles: ANYONE,
      run: async (c) => {
        const { role, name } = c.var.caller;
        return c.json({
          role,
          name,
          setup: !(await hasOwner(c.env)),
          rpId: c.env.RP_ID,
          origin: c.env.ORIGIN,
          now: iso(),
        });
      },
    },
    {
      method: "post",
      path: "/api/session/challenge",
      roles: ANYONE,
      run: async (c) => {
        const { challenge, cookies } = await auth.askSignIn(c.env, c.req.raw.headers);
        return kept(c, cookies, { challenge });
      },
    },
    {
      method: "post",
      path: "/api/session",
      roles: ANYONE,
      run: async (c) => {
        const a = Assertion.safeParse(await body(c));
        if (!a.success) throw new Refusal(400, "看不懂这个通行密钥的回应");
        const cookies = await auth.signIn(c.env, c.req.raw.headers, a.data);
        return kept(c, cookies);
      },
    },
    {
      method: "post",
      path: "/api/session/end",
      roles: ANYONE,
      run: async (c) => {
        const cookies = await auth.signOut(c.env, c.req.raw.headers);
        return kept(c, cookies);
      },
    },
    {
      method: "post",
      path: "/api/setup/options",
      roles: ANYONE,
      run: async (c) => {
        await setupCode(c, (await body(c)).code);
        const { options, cookies } = await auth.askPasskey(c.env, c.req.raw.headers, OWNER);
        return kept(c, cookies, options);
      },
    },
    {
      method: "post",
      path: "/api/setup",
      roles: ANYONE,
      run: async (c) => {
        const b = await body(c);
        await setupCode(c, b.code);
        const cookies = await auth.addPasskey(c.env, c.req.raw.headers, b.response, OWNER);
        return kept(c, cookies);
      },
    },
    {
      method: "post",
      path: "/api/invite/options",
      roles: ANYONE,
      run: async (c) => {
        const u = await invited(c, (await body(c)).token);
        const who = { id: u.id, name: u.name, as: "viewer" } as const;
        const { options, cookies } = await auth.askPasskey(c.env, c.req.raw.headers, who);
        return kept(c, cookies, options);
      },
    },
    {
      method: "post",
      path: "/api/invite",
      roles: ANYONE,
      run: async (c) => {
        const b = await body(c);
        const u = await invited(c, b.token);
        const who = { id: u.id, name: u.name, as: "viewer" } as const;
        const cookies = await auth.addPasskey(c.env, c.req.raw.headers, b.response, who);
        return kept(c, cookies);
      },
    },
    {
      method: "get",
      path: "/api/board",
      roles: READERS,
      run: async (c) => {
        const board = await reads.board(c.env);
        // The page says so once a minute while it is open, not with every read.
        if (c.req.query("fresh")) await glanced(c.env, board.strategies);
        return c.json(board);
      },
    },
    {
      method: "get",
      path: "/api/funds",
      roles: READERS,
      run: async (c) => {
        const offset = Number(c.req.query("offset") ?? 0);
        if (!Number.isInteger(offset) || Math.abs(offset) > 840)
          throw new Refusal(400, "看不懂这个时区");
        return c.json(await reads.funds(c.env, offset));
      },
    },
    {
      method: "get",
      path: "/api/orders",
      roles: READERS,
      run: async (c) => c.json(await reads.orders(c.env, c.req.query("strategy") ?? null)),
    },
    {
      method: "get",
      path: "/api/orders/:id",
      roles: READERS,
      run: async (c) => c.json(await reads.order(c.env, c.req.param("id")!)),
    },
    {
      method: "get",
      path: "/api/strategies/:id",
      roles: READERS,
      run: async (c) => {
        const id = c.req.param("id")!;
        const page = await reads.strategy(c.env, id);
        if (page.strategy) await looked(c.env, id, page.strategy.updatedAt);
        return c.json(page);
      },
    },
    {
      method: "get",
      path: "/api/strategies/:id/metrics",
      roles: READERS,
      run: async (c) =>
        c.json(
          await reads.metrics(
            c.env,
            c.req.param("id")!,
            Math.min(90, Math.max(1, Number(c.req.query("days")) || 30)),
          ),
        ),
    },
    {
      // Every value of a figure that is no number, of the last days, for the strategy's page: a
      // figure holds what its strategy chose. Kept a week.
      method: "get",
      path: "/api/strategies/:id/points",
      roles: READERS,
      run: async (c) => {
        const days = Math.min(7, Math.max(1, Number(c.req.query("days")) || 7));
        const since = new Date(Date.now() - days * 86_400_000).toISOString();
        const field = c.req.query("field") ?? "";
        const newestFirst = await keeping.points(
          c.env,
          c.req.param("id")!,
          field,
          since,
          "9999",
          300,
        );
        const course = newestFirst.reverse().map(([at, value]) => ({ at, value }));
        return c.json(course);
      },
    },
    {
      method: "get",
      path: "/api/versions",
      roles: READERS,
      run: async (c) => c.json(await reads.reviewed(c.env)),
    },
    {
      method: "get",
      path: "/api/versions/:id",
      roles: READERS,
      run: async (c) => c.json(await reads.versionPage(c.env, c.req.param("id")!)),
    },
    {
      method: "get",
      path: "/api/versions/:id/page",
      roles: READERS,
      run: async (c) => c.json(await reads.versionHtml(c.env, c.req.param("id")!)),
    },
    {
      method: "get",
      path: "/api/notices",
      roles: READERS,
      run: async (c) => c.json(await reads.notices(c.env, c.var.caller.role === "owner")),
    },
    {
      method: "get",
      path: "/api/logs/:id",
      run: async (c) => c.json(await reads.logs(c.env, c.req.param("id")!)),
    },
    {
      method: "get",
      path: "/api/keys",
      run: async (c) => c.json(await reads.keys(c.env)),
    },
    {
      method: "get",
      path: "/api/keys/:id/locked",
      run: async (c) => c.json(await reads.lockedKey(c.env, c.req.param("id")!)),
    },
    { method: "get", path: "/api/people", run: async (c) => c.json(await reads.people(c.env)) },
    {
      method: "post",
      path: "/api/requests",
      run: async (c) => c.json(await take(c.env, await body(c))),
    },
    {
      method: "get",
      path: "/api/requests/:id",
      run: async (c) => {
        await sweep(dbOf(c.env));
        return c.json(await readRequest(c.env, c.req.param("id")!));
      },
    },
    {
      method: "get",
      path: "/api/phones",
      run: async (c) => c.json(await phones.list(c.env)),
    },
    {
      method: "post",
      path: "/api/phones",
      run: async (c) => {
        await phones.turnOn(c.env, await body(c));
        return c.json({ ok: true });
      },
    },
    {
      method: "post",
      path: "/api/phones/off",
      run: async (c) => {
        await phones.turnOff(c.env, (await body(c)).phone);
        return c.json({ ok: true });
      },
    },
    {
      method: "get",
      path: LINE.path,
      roles: ["engine"],
      run: (c) => join(c.env, c.req.raw),
    },
    {
      method: "post",
      path: "/engine/sync",
      roles: ["engine"],
      run: async (c) =>
        c.json(await sync(c.env, await c.req.text(), (work) => c.executionCtx.waitUntil(work))),
    },
    // What the engine keeps here: it reads it back when it starts, and brings over once what an engine
    // before it kept on its own disk (kept.ts).
    {
      method: "post",
      path: "/engine/begin",
      roles: ["engine"],
      run: async (c) => {
        const begun = await keeping.begin(c.env);
        return c.json(begun);
      },
    },
    {
      method: "get",
      path: "/engine/things",
      roles: ["engine"],
      run: async (c) => {
        const after = c.req.query("after") ?? "";
        const page = await keeping.things(c.env, after);
        return asJson(c, page);
      },
    },
    {
      method: "get",
      path: "/engine/packages",
      roles: ["engine"],
      run: async (c) => {
        const after = wholeOf(c.req.query("after"));
        const page = await keeping.packages(c.env, after);
        return asJson(c, page);
      },
    },
    {
      method: "get",
      path: "/engine/points",
      roles: ["engine"],
      run: async (c) => {
        const q = (name: string) => c.req.query(name) ?? "";
        const most = wholeOf(q("most"));
        const until = q("until") || "9999";
        const found = await keeping.points(
          c.env,
          q("strategy"),
          q("name"),
          q("since"),
          until,
          most,
        );
        return c.json(found);
      },
    },
    {
      method: "post",
      path: "/engine/bring",
      roles: ["engine"],
      run: async (c) => {
        const text = await c.req.text();
        await keeping.bring(c.env, text);
        return c.json({});
      },
    },
    {
      method: "post",
      path: "/engine/brought",
      roles: ["engine"],
      run: async (c) => {
        const text = await c.req.text();
        await keeping.brought(c.env, text);
        return c.json({});
      },
    },
    {
      // The engine shows its credential and is given a session, which its other calls come with.
      method: "post",
      path: "/engine/session",
      roles: ANYONE,
      // The credential is looked up once, by what gives the session.
      identifies: false,
      run: async (c) => {
        const shown = bearerOf(c) ?? "";
        const token = await auth.engineSession(c.env, shown);
        if (token === null) throw new Refusal(403, "not the engine's credential");
        return c.json({ token });
      },
    },
    {
      method: "post",
      path: "/mcp",
      roles: ["agent"],
      run: (c) => mcp(c.req.raw, c.env, c.var.caller),
    },
  ] as (Omit<Route, "roles"> & { roles?: Role[] })[]
).map((r) => ({ ...r, roles: r.roles ?? ["owner"] }));

const bearerOf = (c: C): string | undefined =>
  /^Bearer (\S{20,200})$/.exec(c.req.header("authorization") ?? "")?.[1];

/** Who calls: by a session, which the console keeps as a cookie and the engine sends in the header,
 * or by an agent's credential. */
const NOBODY: Caller = { role: "anyone", id: "", name: "" };
/** Who calls. `fresh`: as the database has it now, for a call that changes something; a call that
 * only reads may go by what the browser holds of the session for a few minutes. */
async function whoIs(c: C, fresh: boolean): Promise<Caller> {
  const nobody = NOBODY;
  const { held, cookies } = await auth.holder(c.env, c.req.raw.headers, fresh);
  // What Better Auth has the browser keep of the session goes with whatever is answered; to a
  // browser, that is: who comes with a header and no cookie keeps none.
  const browser = bearerOf(c) === undefined || c.req.header("cookie") !== undefined;
  if (browser) for (const cookie of cookies) c.header("set-cookie", cookie, { append: true });
  if (held !== null) return held;
  const key = bearerOf(c);
  if (key === undefined) return nobody;
  const id = await auth.keyHolder(c.env, key);
  if (id === null) return nobody;
  // An engine of the release before this Worker's comes with its credential in every call, and is
  // heard, so that a signature and the emergency stop reach it while one release takes over from
  // another. Looking the credential up writes a row each time; this engine asks for a session.
  if (id === "engine") return { role: "engine", id, name: "engine" };
  const db = dbOf(c.env);
  const [a] = await db
    .select({ id: agents.id, name: agents.name, state: agents.state })
    .from(agents)
    .where(eq(agents.id, id));
  if (a?.state === "added") {
    await sweep(db);
    if ((await move(db, "agent", a.id, "FIRST_CALL")) !== "active") return nobody;
    return { role: "agent", id: a.id, name: a.name };
  }
  // A credential opens something only for an agent that stands, whatever is kept of the credential.
  return a?.state === "active" ? { role: "agent", id: a.id, name: a.name } : nobody;
}

export const app = new Hono<App>();
app.onError((e, c) => {
  if (e instanceof Refusal) return c.json({ error: e.message }, e.status);
  console.error(e);
  return c.json({ error: "服务出错了，请稍后再试" }, 500);
});
app.notFound((c) => c.json({ error: "没有这个地址" }, 404));
for (const r of ROUTES) {
  app[r.method](r.path, async (c) => {
    // What answers a line is handed on as it is.
    if (r.path !== LINE.path) c.header("cache-control", "no-store");
    // The engine's line is asked for with a GET and is no read: it stays open, and says the engine
    // is there.
    const fresh = r.method === "post" || r.path === LINE.path;
    const caller = r.identifies === false ? NOBODY : await whoIs(c, fresh);
    if (!r.roles.includes(caller.role))
      throw new Refusal(
        caller.role === "anyone" ? 401 : 403,
        caller.role === "anyone" ? "请先登录" : "你没有这个权限",
      );
    // A cookie is sent whichever page makes the call, so a write must come from one of ours. What
    // comes with a credential in its header and no cookie at all is no page's doing.
    const byCookie = bearerOf(c) === undefined || c.req.header("cookie") !== undefined;
    const person = caller.role === "owner" || caller.role === "viewer" || caller.role === "anyone";
    if (r.method === "post" && byCookie && person) {
      const from = c.req.header("origin");
      if (from !== c.env.ORIGIN) throw new Refusal(403, "请求来自别的网站");
    }
    c.set("caller", caller);
    return r.run(c);
  });
}

export default {
  fetch: app.fetch,
  // Every five minutes: what has a time is looked at when it is read too, and that the engine is gone
  // its line says by itself. What nobody reads any more is cleared once a day: finding it reads
  // hundreds of rows.
  async scheduled(event, env) {
    await watch(env);
    await sweep(dbOf(env));
    await tell(env);
    const at = new Date(event.scheduledTime);
    if (at.getUTCHours() === 3 && at.getUTCMinutes() < 5) await prune(dbOf(env));
  },
} satisfies ExportedHandler<Env>;
