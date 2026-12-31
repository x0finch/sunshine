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
export const ENGINE_HASH = await secretHash(ENGINE);
/** Nobody listens there. */
export const TELEGRAM = {
  TELEGRAM_URL: "http://127.0.0.1:9",
  TELEGRAM_CHAT: "1",
  TELEGRAM_TOKEN: "bot-token",
};
export const PUSH_URL = "http://127.0.0.1:9";
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);

export async function start(telegram = TELEGRAM.TELEGRAM_URL, apple = PUSH_URL) {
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
            ENGINE_HASH: text(ENGINE_HASH),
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
    const sql = readFileSync(at(`../migrations/${f}`), "utf8").replace(/^\s*--.*$/gm, "");
    for (const s of sql
      .split(/;\s*\n(?=CREATE|INSERT|DELETE|ALTER|UPDATE|\s*$)/)
      .filter((x) => x.trim()))
      await db.prepare(s).run();
  }
  const call = async (path: string, init: RequestInit & { as?: Session | string } = {}) => {
    const { as, headers, ...rest } = init;
    const h = new Headers(headers as Record<string, string>);
    if (typeof as === "string") h.set("authorization", `Bearer ${as}`);
    else if (as) h.set("cookie", as.cookie);
    if (!h.has("origin") && typeof as !== "string") h.set("origin", ORIGIN);
    if (rest.body && !h.has("content-type")) h.set("content-type", "application/json");
    return (await mf.dispatchFetch(ORIGIN + path, {
      ...rest,
      headers: h,
    } as never)) as unknown as Response;
  };
  return { mf, db, call };
}
export type Worker = Awaited<ReturnType<typeof start>>;
export interface Session {
  cookie: string;
  key: SoftPasskey;
}
export const post = (value: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(value),
});
const cookieOf = (r: Response) => r.headers.get("set-cookie")!.split(";")[0]!;

export async function setUp(w: Worker): Promise<Session> {
  const key = await SoftPasskey.create("sunshine.test", ORIGIN);
  const o = (await (await w.call("/api/setup/options", post({ code: CODE }))).json()) as {
    challenge: string;
  };
  const r = await w.call(
    "/api/setup",
    post({ code: CODE, response: await key.register(o.challenge) }),
  );
  if (r.status !== 200) throw new Error(await r.text());
  return { cookie: cookieOf(r), key };
}
export async function join(w: Worker, token: string): Promise<Session> {
  const key = await SoftPasskey.create("sunshine.test", ORIGIN);
  const o = (await (await w.call("/api/invite/options", post({ token }))).json()) as {
    challenge: string;
  };
  const r = await w.call("/api/invite", post({ token, response: await key.register(o.challenge) }));
  if (r.status !== 200) throw new Error(await r.text());
  return { cookie: cookieOf(r), key };
}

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
