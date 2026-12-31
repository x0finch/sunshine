import { secretHash } from "@sunshine/shared/bytes";
import { LINE } from "@sunshine/shared/link";
import { Assertion } from "@sunshine/shared/requests";
import { and, eq, gt } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { dbOf } from "./db.ts";
import { sync } from "./engine.ts";
import { iso, Refusal, type App, type Caller, type Env, type Role } from "./env.ts";
import { glanced, join, looked, watch } from "./line.ts";
import { mcp } from "./mcp.ts";
import * as passkeys from "./passkeys.ts";
import * as phones from "./push.ts";
import * as reads from "./reads.ts";
import { readRequest, take } from "./requests.ts";
import { agents, passkeys as keys, sessions, users } from "./schema.ts";
import { move, prune, sweep } from "./state.ts";
import { tell } from "./tell.ts";

type C = Context<App>;
export interface Route {
  method: "get" | "post";
  path: string;
  roles: Role[];
  run: (c: C) => Promise<Response>;
}

const ANYONE: Role[] = ["owner", "viewer", "agent", "engine", "anyone"];
const READERS: Role[] = ["owner", "viewer"];
const body = async (c: C): Promise<Record<string, unknown>> => {
  const v: unknown = await c.req.json().catch(() => null);
  if (typeof v !== "object" || v === null) throw new Refusal(400, "请求不是 JSON");
  return v as Record<string, unknown>;
};
const cookieName = (env: Env) => (env.ORIGIN.startsWith("https:") ? "__Host-session" : "session");
const setSession = (c: C, secret: string) =>
  setCookie(c, cookieName(c.env), secret, {
    httpOnly: true,
    secure: c.env.ORIGIN.startsWith("https:"),
    sameSite: "Strict",
    path: "/",
    maxAge: passkeys.SESSION_SECONDS,
  });

const hasOwner = async (env: Env): Promise<boolean> => {
  const owner = await dbOf(env).select({ id: users.id }).from(users).where(eq(users.role, "owner"));
  return owner.length > 0;
};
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
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(and(eq(users.inviteHash, hash), eq(users.state, "invited")));
  if (u === undefined) throw new Refusal(404, "邀请不存在、用过了或者过期了");
  return u;
};
type Registration = Parameters<typeof passkeys.readRegistration>[2];
const addKey = (env: Env, user: string, k: Awaited<ReturnType<typeof passkeys.readRegistration>>) =>
  dbOf(env)
    .insert(keys)
    .values({ id: k.id, userId: user, publicKey: k.publicKey, spki: k.spki, createdAt: iso() });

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
      run: async (c) => c.json({ challenge: await passkeys.newChallenge(c.env, "sign-in") }),
    },
    {
      method: "post",
      path: "/api/session",
      roles: ANYONE,
      run: async (c) => {
        const a = Assertion.safeParse(await body(c));
        if (!a.success) throw new Refusal(400, "看不懂这个通行密钥的回应");
        setSession(c, await passkeys.signIn(c.env, a.data));
        return c.json({ ok: true });
      },
    },
    {
      method: "post",
      path: "/api/session/end",
      roles: ANYONE,
      run: async (c) => {
        const s = getCookie(c, cookieName(c.env));
        if (s)
          await dbOf(c.env)
            .delete(sessions)
            .where(eq(sessions.hash, await secretHash(s)));
        deleteCookie(c, cookieName(c.env), {
          path: "/",
          secure: c.env.ORIGIN.startsWith("https:"),
        });
        return c.json({ ok: true });
      },
    },
    {
      method: "post",
      path: "/api/setup/options",
      roles: ANYONE,
      run: async (c) => {
        await setupCode(c, (await body(c)).code);
        return c.json(await passkeys.registrationOptions(c.env, "setup", "管理员", "owner"));
      },
    },
    {
      method: "post",
      path: "/api/setup",
      roles: ANYONE,
      run: async (c) => {
        const b = await body(c);
        await setupCode(c, b.code);
        const key = await passkeys.readRegistration(c.env, "setup", b.response as Registration);
        const owner = { id: "owner", role: "owner", name: "管理员", state: "active" } as const;
        await dbOf(c.env).batch([
          dbOf(c.env)
            .insert(users)
            .values({ ...owner, createdAt: iso() }),
          addKey(c.env, "owner", key),
        ]);
        setSession(c, await passkeys.startSession(c.env, "owner"));
        return c.json({ ok: true });
      },
    },
    {
      method: "post",
      path: "/api/invite/options",
      roles: ANYONE,
      run: async (c) => {
        const u = await invited(c, (await body(c)).token);
        return c.json(await passkeys.registrationOptions(c.env, `invite:${u.id}`, u.name, u.id));
      },
    },
    {
      method: "post",
      path: "/api/invite",
      roles: ANYONE,
      run: async (c) => {
        const b = await body(c);
        const u = await invited(c, b.token);
        const key = await passkeys.readRegistration(
          c.env,
          `invite:${u.id}`,
          b.response as Registration,
        );
        if ((await move(dbOf(c.env), "viewer", u.id, "PASSKEY_ADDED")) === null)
          throw new Refusal(409, "邀请用过了");
        await addKey(c.env, u.id, key);
        setSession(c, await passkeys.startSession(c.env, u.id));
        return c.json({ ok: true });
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
    {
      method: "post",
      path: "/mcp",
      roles: ["agent"],
      run: (c) => mcp(c.req.raw, c.env, c.var.caller),
    },
  ] as (Omit<Route, "roles"> & { roles?: Role[] })[]
).map((r) => ({ ...r, roles: r.roles ?? ["owner"] }));

async function whoIs(c: C): Promise<Caller> {
  const nobody: Caller = { role: "anyone", id: "", name: "" };
  const bearer = /^Bearer (\S{20,200})$/.exec(c.req.header("authorization") ?? "")?.[1];
  if (bearer !== undefined) {
    const hash = await secretHash(bearer);
    if (hash === c.env.ENGINE_HASH) return { role: "engine", id: "engine", name: "engine" };
    const db = dbOf(c.env);
    const [a] = await db
      .select({ id: agents.id, name: agents.name, state: agents.state })
      .from(agents)
      .where(eq(agents.credentialHash, hash));
    if (a?.state === "added") {
      await sweep(db);
      if ((await move(db, "agent", a.id, "FIRST_CALL")) !== "active") return nobody;
    }
    return a === undefined ? nobody : { role: "agent", id: a.id, name: a.name };
  }
  const session = getCookie(c, cookieName(c.env));
  if (session === undefined) return nobody;
  const [u] = await dbOf(c.env)
    .select({ id: users.id, name: users.name, role: users.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.hash, await secretHash(session)),
        gt(sessions.expiresAt, iso()),
        eq(users.state, "active"),
      ),
    );
  return u ?? nobody;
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
    const caller = await whoIs(c);
    if (!r.roles.includes(caller.role))
      throw new Refusal(
        caller.role === "anyone" ? 401 : 403,
        caller.role === "anyone" ? "请先登录" : "你没有这个权限",
      );
    // A cookie is sent whichever page makes the call, so a write must come from one of ours.
    if (
      r.method === "post" &&
      (caller.role === "owner" || caller.role === "viewer" || caller.role === "anyone")
    ) {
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
