// The real Worker on workerd with a real D1, in memory. Only the passkey is software.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { secretHash } from "@sunshine/shared/bytes";
import type { RequestState } from "@sunshine/shared/views";
import {
  type OwnerRequest,
  type RequestKind,
  needsPasskey,
  SEALED,
} from "@sunshine/shared/requests";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { SoftPasskey } from "../../../packages/shared/test/passkey.ts";

export const ORIGIN = "https://console.sunshine.test";
const CODE = "the-code-a-human-typed-once-000000";
export const ENGINE = "the-engine-credential-0000000000000";
export const SETUP_HASH = await secretHash(CODE);
/** What Better Auth signs its cookies with here. */
export const BETTER_AUTH_SECRET = "a-secret-for-the-tests-0000000000000000";
/** Nobody listens there. */
export const TELEGRAM = {
  TELEGRAM_URL: "http://127.0.0.1:9",
  TELEGRAM_CHAT: "1",
  TELEGRAM_TOKEN: "bot-token",
};
export const PUSH_URL = "http://127.0.0.1:9";
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);

/** `before`: what is done to the database just before the migration of that name, as on one that was
 * in use when it came. */
export async function start(
  telegram = TELEGRAM.TELEGRAM_URL,
  apple = PUSH_URL,
  before: Record<string, (db: D1Database) => Promise<void>> = {},
) {
  const out = await build({
    entryPoints: [at("../src/worker.ts")],
    bundle: true,
    format: "esm",
    target: "es2024",
    write: false,
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    logLevel: "silent",
  });
  const text = (value: string) => ({ type: "text" as const, value });
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "api",
          compatibilityDate: "2026-12-01",
          manifest: {
            mainModule: "index.js",
            modules: { "index.js": { type: "esm", contents: out.outputFiles[0]!.text } },
          },
          exports: { Hub: { type: "durable-object", storage: "sqlite" } },
          env: {
            DB: { type: "d1" },
            HUB: { type: "durable-object", worker: "api", exportName: "Hub" },
            RP_ID: text("sunshine.test"),
            ORIGIN: text(ORIGIN),
            SETUP_HASH: text(SETUP_HASH),
            BETTER_AUTH_SECRET: text(BETTER_AUTH_SECRET),
            TELEGRAM_URL: text(telegram),
            TELEGRAM_CHAT: text(TELEGRAM.TELEGRAM_CHAT),
            TELEGRAM_TOKEN: text(TELEGRAM.TELEGRAM_TOKEN),
            PUSH_URL: text(apple),
          },
        },
      },
    ],
  });
  const db = await mf.getD1Database("DB");
  for (const f of readdirSync(at("../migrations")).sort()) {
    await before[f]?.(db as unknown as D1Database);
    for (const s of statements(`../migrations/${f}`)) await db.prepare(s).run();
  }
  // As the release does: what was kept before Better Auth is carried over, and once the Worker is
  // deployed it has taken over. `before["handover"]` is what the Worker of then still did meanwhile.
  await carry(db as unknown as D1Database);
  await before.handover?.(db as unknown as D1Database);
  await carry(db as unknown as D1Database);
  await db.prepare(HANDOVER).bind(Date.now()).run();
  // The engine's credential, as the release puts it there: its SHA-256 in base64url.
  const hashed = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(ENGINE)));
  await db
    .prepare(
      "INSERT INTO apikey (id, name, key, referenceId, createdAt, updatedAt) VALUES ('engine', 'engine', ?1, 'engine', ?2, ?2)",
    )
    .bind(hashed.toString("base64url"), Date.now())
    .run();
  const send = async (path: string, h: Headers, rest: RequestInit) =>
    (await mf.dispatchFetch(ORIGIN + path, {
      ...rest,
      headers: h,
    } as never)) as unknown as Response;
  /** The session the engine is given for its credential, asked for once. */
  let engine: Promise<string> | undefined;
  const asEngine = (): Promise<string> =>
    (engine ??= (async () => {
      const h = new Headers({ authorization: `Bearer ${ENGINE}` });
      const given = await send("/engine/session", h, { method: "POST" });
      return ((await given.json()) as { token: string }).token;
    })());
  const call = async (path: string, init: RequestInit & { as?: Session | string } = {}) => {
    const { as, headers, ...rest } = init;
    const h = new Headers(headers as Record<string, string>);
    // As the engine, a call comes with its session, which it has for its credential.
    const sent = as === ENGINE && path !== "/engine/session" ? await asEngine() : as;
    if (typeof sent === "string") h.set("authorization", `Bearer ${sent}`);
    else if (sent) h.set("cookie", sent.cookie);
    if (!h.has("origin") && typeof as !== "string") h.set("origin", ORIGIN);
    if (rest.body && !h.has("content-type")) h.set("content-type", "application/json");
    return send(path, h, rest);
  };
  return { mf, db, call, engine: asEngine };
}
export type Worker = Awaited<ReturnType<typeof start>>;
/** The statements of a file of SQL, one by one. */
const statements = (file: string): string[] =>
  readFileSync(at(file), "utf8")
    .replace(/^\s*--.*$/gm, "")
    .split(/;\s*\n(?=CREATE|INSERT|DELETE|ALTER|UPDATE|DROP|WITH|PRAGMA|\s*$)/)
    .filter((x) => x.trim());
/** What the release writes down once the new Worker is deployed. */
const HANDOVER = "INSERT OR IGNORE INTO handovers (id, at) VALUES ('better-auth', ?)";
/** Carries over what the tables of before Better Auth hold, as the release does until then. */
export async function carry(db: D1Database): Promise<void> {
  for (const s of statements("../carried/from-before-better-auth.sql")) await db.prepare(s).run();
}
export interface Session {
  cookie: string;
  key: SoftPasskey;
}
export const post = (value: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(value),
});
/** What an answer has the browser keep, as the browser sends it back. */
export const cookieOf = (r: Response): string =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ");
/** Asks for what a passkey is made with, then stores the one made: the second call comes with what
 * the first had the browser keep. */
async function register(w: Worker, path: string, body: object): Promise<Session> {
  const key = await SoftPasskey.create("sunshine.test", ORIGIN);
  const asked = await w.call(`${path}/options`, post(body));
  if (asked.status !== 200) throw new Error(await asked.text());
  const { challenge } = (await asked.json()) as { challenge: string };
  const response = await key.register(challenge);
  const r = await w.call(path, {
    ...post({ ...body, response }),
    headers: { cookie: cookieOf(asked) },
  });
  if (r.status !== 200) throw new Error(await r.text());
  return { cookie: cookieOf(r), key };
}

export const setUp = (w: Worker): Promise<Session> => register(w, "/api/setup", { code: CODE });
export const join = (w: Worker, token: string): Promise<Session> =>
  register(w, "/api/invite", { token });

export const request = (
  kind: RequestKind,
  target: string,
  more: object = {},
  seconds = 100,
): OwnerRequest =>
  ({
    id: crypto.randomUUID(),
    kind,
    target,
    expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    ...more,
  }) as OwnerRequest;

export async function ask(w: Worker, owner: Session, r: OwnerRequest): Promise<Response> {
  const assertion = needsPasskey(r.kind) ? await owner.key.sign(r) : null;
  const locked =
    r.kind === "addKey" && r.secret === "trade"
      ? { credential: "c", iv: "i", data: "locked" }
      : null;
  const sealed = SEALED.has(r.kind) ? { key: "k", iv: "i", data: "d" } : null;
  return w.call("/api/requests", {
    ...post({ request: r, assertion, sealed, locked }),
    as: owner,
  });
}
export async function add(
  w: Worker,
  owner: Session,
  kind: "addAgent" | "invite",
  name: string,
): Promise<string> {
  const r = (await (await ask(w, owner, request(kind, name))).json()) as RequestState;
  if (!r.secret) throw new Error(JSON.stringify(r));
  return r.secret;
}
export const sync = async (w: Worker, uploads: object[] = [], after = 0) =>
  (await (
    await w.call("/engine/sync", { ...post({ after, uploads }), as: ENGINE })
  ).json()) as import("@sunshine/shared/records").SyncAnswer;

export async function tool(
  w: Worker,
  credential: string,
  name: string,
  args: object = {},
): Promise<{ text: string; error: boolean }> {
  const r = await w.call("/mcp", {
    ...post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    as: credential,
    headers: {
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
  });
  const text = await r.text();
  if (r.status !== 200) return { text: `${r.status} ${text}`, error: true };
  const json = JSON.parse(
    text.startsWith("{")
      ? text
      : text
          .split("\n")
          .find((l) => l.startsWith("data: "))!
          .slice(6),
  ) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
  return json.result
    ? { text: json.result.content[0]!.text, error: json.result.isError === true }
    : { text: json.error!.message, error: true };
}
