import {
  createMcpHandler,
  McpServer,
  preloadSchemas,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { canonical, hex, sha256, utf8 } from "@sunshine/shared/bytes";
import { initial } from "@sunshine/shared/machine";
import { readPackage } from "@sunshine/strategy/package";
import { typesOf } from "@sunshine/strategy/permissions";
import { MAX_TELLING, REQUEST_SECONDS, Telling } from "@sunshine/shared/requests";
import { z } from "zod";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { dbOf } from "./db.ts";
import { iso, Refusal, type Caller, type Env, type Role } from "./env.ts";
import { GUIDE } from "./guide.ts";
import { glanced, nudge } from "./line.ts";
import * as reads from "./reads.ts";
import { readRequest } from "./requests.ts";
import { requests, versions } from "./schema.ts";

const Files = z
  .record(z.string().max(60), z.string())
  .describe("File name to its whole text: strategy.ts, manifest.json and page.html");

export async function submit(
  env: Env,
  author: string,
  files: Record<string, string>,
  base: string,
  note: string,
) {
  const r = readPackage(files);
  if (!r.ok) throw new Refusal(400, r.problems.join("\n"));
  const { id } = r.manifest;
  const db = dbOf(env);
  const based = () =>
    db
      .select({ id: versions.id })
      .from(versions)
      .where(and(eq(versions.id, base), eq(versions.package, id)));
  if (base !== "" && (await based()).length === 0)
    throw new Refusal(400, `no version ${base} of ${id} to base this on`);
  // Two of one name could not be told apart where the owner approves and signs.
  const named = sql`trim(json_extract(json_extract(${versions.files}, '$."manifest.json"'), '$.name'))`;
  const [taken] = await db
    .select({ package: versions.package })
    .from(versions)
    .where(
      and(
        ne(versions.package, id),
        inArray(versions.state, ["submitted", "current", "retired"]),
        eq(named, r.manifest.name.trim()),
      ),
    )
    .limit(1);
  if (taken !== undefined)
    throw new Refusal(
      409,
      `the name ${r.manifest.name} is taken by ${taken.package}; choose another`,
    );
  // Written once for both: a package may be 384 KB, and a request has 10 ms.
  const whole = canonical(files);
  const hash = hex(await sha256(utf8(whole)));
  // Numbered where it is stored: two handed in at once are never one number.
  await db.run(
    sql`INSERT INTO ${versions} (id, package, type, n, hash, author, base, note, files, createdAt, state)
        SELECT ${id} || '@' || n, ${id}, 'strategy', n, ${hash}, ${author}, ${base}, ${note}, ${whole},
          ${iso()}, ${initial("packageVersion")}
        FROM (SELECT COALESCE(MAX(n), 0) + 1 n FROM ${versions} WHERE package = ${id}) WHERE true
        ON CONFLICT DO NOTHING`,
  );
  await nudge(env);
  const [v] = await db
    .select({ id: versions.id, state: versions.state })
    .from(versions)
    .where(and(eq(versions.package, id), eq(versions.hash, hash)));
  if (v === undefined)
    throw new Refusal(409, "another version was submitted at the same moment; send it again");
  return {
    version: v.id,
    state: v.state,
    next: "The owner reviews it on the console. Nothing runs before that.",
  };
}

/** Hands an agent's words to its strategy and waits a little for what became of them. */
async function tell(
  env: Env,
  from: string,
  target: string,
  action: string,
  message: Record<string, unknown>,
) {
  if (JSON.stringify(message).length > MAX_TELLING)
    throw new Refusal(400, "a message is at most 8000 characters");
  const id = crypto.randomUUID();
  const deadline = iso(Date.now() + REQUEST_SECONDS * 1000);
  const telling = Telling.parse({
    ...{ id, kind: "tell", target, from, action, message, expiresAt: deadline },
  });
  await dbOf(env)
    .insert(requests)
    .values({
      ...{ id, kind: "tell", target, request: JSON.stringify(telling) },
      ...{ state: initial("request"), deadline, createdAt: iso() },
    });
  await nudge(env);
  for (let i = 0; i < 12; i++) {
    await new Promise((done) => setTimeout(done, 1000));
    const r = await readRequest(env, id);
    if (r.state === "applied")
      return {
        heard: true,
        next: "Read read_logs and read_orders to see what the strategy made of it.",
      };
    if (r.state !== "waiting") throw new Refusal(409, r.answer || "the engine did not answer");
  }
  return {
    heard: false,
    next: "The engine has not answered yet. Look at the strategy before you say it again.",
  };
}

interface Tool<S extends z.ZodRawShape> {
  roles: Role[];
  title: string;
  text: string;
  input: S;
  run: (args: z.infer<z.ZodObject<S>>, env: Env, who: Caller) => Promise<unknown>;
}
const tool = <S extends z.ZodRawShape>(t: Tool<S>): Tool<S> => t;
const strategy = z.string().max(60).describe("A strategy's id, such as vol-watch");

/** How long the engine is given to say how strategies stand, once it was asked. An agent reads once
 * and does not come back in three seconds as a page does. */
const SAID_WITHIN_MS = 1200;
/** Has the engine say how these stand now, where it was not said lately. Whether to read again. */
async function fresh(
  env: Env,
  strategies: { id: string; state: string; updatedAt: string }[],
): Promise<boolean> {
  if (!(await glanced(env, strategies))) return false;
  await new Promise((done) => setTimeout(done, SAID_WITHIN_MS));
  return true;
}
async function strategyNow(env: Env, id: string): ReturnType<typeof reads.strategy> {
  const page = await reads.strategy(env, id);
  const asked = page.strategy !== null && (await fresh(env, [page.strategy]));
  return asked ? reads.strategy(env, id) : page;
}

export const TOOLS = {
  guide: tool({
    roles: ["agent"],
    title: "How to write a package",
    text: "Read this first: what a strategy package is, with a whole example.",
    input: {},
    run: async () => GUIDE,
  }),
  list_strategies: tool({
    roles: ["agent"],
    title: "List strategies",
    text: "Every strategy with its state, own state and parameters, and what waits for the owner.",
    input: {},
    run: async (_, env) => {
      const board = await reads.board(env);
      return (await fresh(env, board.strategies)) ? reads.board(env) : board;
    },
  }),
  read_strategy: tool({
    roles: ["agent"],
    title: "Read a strategy",
    text: "One strategy: its page, metrics, versions and history.",
    input: { strategy, days: z.int().min(1).max(90).default(7) },
    run: async (a, env) => ({
      ...(await strategyNow(env, a.strategy)),
      metrics: await reads.metrics(env, a.strategy, a.days),
    }),
  }),
  read_version: tool({
    roles: ["agent"],
    title: "Read a version",
    text: "The files of one version, and of the one it would replace, without their page.html, which page: true gives by itself.",
    input: {
      version: z.string().max(80).describe("Such as vol-watch@3"),
      page: z.boolean().default(false).describe("True for its page.html and nothing else"),
    },
    run: async (a, env) =>
      a.page
        ? ((await reads.versionHtml(env, a.version)).html ?? "It has none.")
        : reads.versionPage(env, a.version),
  }),
  read_orders: tool({
    roles: ["agent"],
    title: "Read orders",
    text: "The last 200 orders, of one strategy or of all.",
    input: { strategy: strategy.optional() },
    run: async (a, env) => reads.orders(env, a.strategy ?? null),
  }),
  read_logs: tool({
    roles: ["agent"],
    title: "Read logs",
    text: "The last 200 log lines of one strategy, errors included.",
    input: { strategy },
    run: async (a, env) => reads.logs(env, a.strategy),
  }),
  tellStrategy: tool({
    roles: ["agent"],
    title: "Tell a strategy",
    text: "Sends a strategy one of the actions its manifest has for an agent: its approved code gets it and decides, for instance whether to propose an order. The owner still signs every order.",
    input: {
      strategy,
      action: z.string().min(1).max(40).describe('An action of its manifest with from: "agent"'),
      message: z
        .record(z.string().max(80), z.json())
        .describe("What that strategy's code understands; read its strategy.ts"),
    },
    run: async (a, env, who) => tell(env, who.name, a.strategy, a.action, a.message),
  }),
  check_package: tool({
    roles: ["agent"],
    title: "Check a package",
    text: "Says everything wrong with a package without submitting it, and gives types.d.ts: the types that follow from its manifest, to compile your strategy.ts against.",
    input: { files: Files },
    run: async (a) => {
      const r = readPackage(a.files);
      return r.ok ? { ok: true, "types.d.ts": typesOf(r.manifest) } : r;
    },
  }),
  submit_package: tool({
    roles: ["agent"],
    title: "Submit a package",
    text: "Submits a new version for the owner to review. A submitted version never changes; send a change as a new one.",
    input: {
      files: Files,
      base: z
        .string()
        .max(80)
        .default("")
        .describe("The version this one is based on; empty for the first"),
      note: z
        .string()
        .min(4)
        .max(300)
        .regex(/\S.*\S.*\S.*\S/s, "say it in words")
        .describe(
          "One line on what changed and why, in Chinese: the owner reads it beside the draft",
        ),
    },
    run: async (a, env, who) => submit(env, who.name, a.files, a.base, a.note),
  }),
};

// Made once and not in every request.
const INPUTS: Record<string, z.ZodObject> = Object.fromEntries(
  Object.entries(TOOLS).map(([name, t]) => [name, z.object(t.input)]),
);

export async function mcp(request: Request, env: Env, who: Caller): Promise<Response> {
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "sunshine", version: "3.0.0" },
        {
          instructions:
            "You write strategies for Sunshine as packages. You read and submit; the owner approves, signs and commands. Call guide first.",
        },
      );
      for (const [name, t] of Object.entries(TOOLS) as [string, Tool<z.ZodRawShape>][]) {
        if (!t.roles.includes(who.role)) continue;
        server.registerTool(
          name,
          {
            title: t.title,
            description: t.text,
            inputSchema: INPUTS[name]!,
            annotations: {
              readOnlyHint: name !== "submit_package" && name !== "tellStrategy",
              destructiveHint: false,
              idempotentHint: name !== "tellStrategy",
            },
          },
          async (args: unknown): Promise<CallToolResult> => {
            try {
              const out = await t.run(args as never, env, who);
              return {
                content: [
                  { type: "text", text: typeof out === "string" ? out : JSON.stringify(out) },
                ],
              };
            } catch (e) {
              if (!(e instanceof Refusal)) throw e;
              return { content: [{ type: "text", text: e.message }], isError: true };
            }
          },
        );
      }
      return server;
    },
    { legacy: "stateless", onerror: (e) => console.error("mcp:", e.message) },
  );
  return handler.fetch(request);
}

// Otherwise the SDK builds its checks in the first request, at more CPU than the free plan allows
// one. Starting up has a second of its own.
preloadSchemas();
