// A console for one test file: a fresh web schema, a fake engine standing in for the control
// API, and the MCP endpoint served over HTTP the way srvx serves it in production.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { serve } from "srvx";

let made = 0;

/** A fresh, migrated web database; the caller drops it with the returned function. */
export async function freshWebDb(): Promise<{ url: string; drop: () => Promise<void> }> {
  const admin = process.env.WEB_TEST_URL;
  if (!admin) throw new Error("WEB_TEST_URL is not set");
  const name = `web_test_${process.pid}_${Date.now()}_${made++}`;
  const root = new pg.Client({ connectionString: admin });
  await root.connect();
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
  await migrate(drizzle(pool), {
    migrationsFolder: new URL("../../drizzle", import.meta.url).pathname,
    migrationsSchema: "web_migrations",
  });
  await pool.end();
  return {
    url: url.toString(),
    drop: async () => {
      const c = new pg.Client({ connectionString: admin });
      await c.connect();
      await c.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export interface Received {
  method: string;
  path: string;
  agent: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

type Answer = { status: number; body?: unknown };

/**
 * The engine's control API as the console sees it. It records every request and answers
 * from `routes` ("METHOD /path" to an answer or a function of the request); anything else
 * is 404, as on the engine.
 */
export class FakeEngine {
  readonly received: Received[] = [];
  routes: { [key: string]: Answer | ((r: Received) => Answer) } = {};
  private server: Server | undefined;
  url = "";

  readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  async start(): Promise<void> {
    this.server = createServer(
      (req, res) =>
        void this.answer(req).then(({ status, body }) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(body === undefined ? "" : JSON.stringify(body));
        }),
    );
    await new Promise<void>((done) => this.server?.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private async answer(req: IncomingMessage): Promise<Answer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const r: Received = {
      method: req.method ?? "",
      path: req.url ?? "",
      agent: req.headers["x-agent-id"] as string | undefined,
      authorization: req.headers.authorization,
      body: text === "" ? undefined : JSON.parse(text),
    };
    this.received.push(r);
    if (r.authorization !== `Bearer ${this.token}`)
      return { status: 401, body: { error: "unauthorized" } };
    const route = this.routes[`${r.method} ${r.path}`];
    if (route === undefined) return { status: 404, body: { error: "no such path" } };
    return typeof route === "function" ? route(r) : route;
  }

  stop(): Promise<void> {
    return new Promise((done) => this.server?.close(() => done()) ?? done());
  }
}

/** Serves a fetch handler on a free local port. */
export async function listen(
  handler: (request: Request) => Promise<Response>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = serve({ fetch: handler, port: 0, hostname: "127.0.0.1", silent: true });
  await server.ready();
  return { url: (server.url ?? "").replace(/\/$/, ""), close: () => server.close(true) };
}
