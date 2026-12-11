// Signing in to the console, over HTTP against the real web schema, with a software passkey:
// the first visitor of a console nobody has set up registers its one passkey; after that only
// that passkey signs in, and no route adds, removes or renames one. The API key plugin's own
// routes stay shut too: they would let a signed-in browser mint an agent token past the
// console's record of who did it.
import { apiKey } from "@better-auth/api-key";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { API_KEY_PATHS, PASSKEY_SHUT_PATHS, auth, initialized } from "@/lib/server/auth";
import { closeDatabases } from "@/lib/server/db";
import { authenticator } from "./helpers/authenticator.ts";
import { freshDatabases, listen, useDatabases } from "./helpers/console.ts";

let store: Awaited<ReturnType<typeof freshDatabases>>;
let sql: pg.Client;
let served: { url: string; close: () => Promise<void> };

const ORIGIN = "http://console.test";
const human = authenticator("console.test", ORIGIN);
let humanCookie = "";

/** A browser: keeps the cookies the console sets. */
function browser() {
  const jar = new Map<string, string>();
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await fetch(`${served.url}/api/auth${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return r;
  };
  return {
    call,
    cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    async register(key: ReturnType<typeof authenticator>) {
      const options = await call("/passkey/generate-register-options");
      if (options.status !== 200) return options;
      const answer = key.register((await options.json()) as { challenge: string });
      return call("/passkey/verify-registration", {
        method: "POST",
        body: { response: answer, createSession: true },
      });
    },
    async signIn(key: ReturnType<typeof authenticator>) {
      const options = await call("/passkey/generate-authenticate-options");
      const answer = key.authenticate((await options.json()) as { challenge: string });
      return call("/passkey/verify-authentication", { method: "POST", body: { response: answer } });
    },
    async user() {
      const r = await call("/get-session");
      return ((await r.json()) as { user?: { email: string } } | null)?.user?.email ?? null;
    },
  };
}

const passkeys = async () =>
  (await sql.query("SELECT count(*)::int AS n FROM web.passkey")).rows[0].n as number;

beforeAll(async () => {
  store = await freshDatabases();
  useDatabases(store);
  process.env.BETTER_AUTH_URL = ORIGIN;
  process.env.BETTER_AUTH_SECRET = "test-only-secret-test-only-secret-0123456789";
  sql = new pg.Client({ connectionString: store.mainAdmin });
  await sql.connect();
  served = await listen((request) => auth().handler(request));
});

afterAll(async () => {
  await served.close();
  await closeDatabases();
  await sql.end();
  await store.drop();
});

describe("a console nobody has set up", () => {
  test("asks for a P-256 passkey, the only kind the engine and the signer can verify", async () => {
    const r = await browser().call("/passkey/generate-register-options");
    const options = (await r.json()) as { pubKeyCredParams: { alg: number }[] };
    expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-7]);
  });

  test("lets its first visitor register the one passkey, signed in at once", async () => {
    expect(await initialized()).toBe(false);
    // Someone else asks for registration options first, and answers only after the human.
    const late = browser();
    const lateOptions = await late.call("/passkey/generate-register-options");
    expect(lateOptions.status).toBe(200);

    const b = browser();
    expect((await b.register(human)).status).toBe(200);
    expect(await b.user()).toBe("owner@sunshine.invalid");
    expect(await initialized()).toBe(true);
    humanCookie = b.cookie();

    const answer = authenticator("console.test", ORIGIN).register(
      (await lateOptions.json()) as { challenge: string },
    );
    const lateVerify = await late.call("/passkey/verify-registration", {
      method: "POST",
      body: { response: answer, createSession: true },
    });
    expect(lateVerify.status).not.toBe(200);
    expect(await late.user()).toBe(null);
    expect(await passkeys()).toBe(1);
  });

  test("then registers no other passkey, signed in or not", async () => {
    const stranger = browser();
    expect((await stranger.register(authenticator("console.test", ORIGIN))).status).toBe(403);
    const signedIn = browser();
    expect((await signedIn.signIn(human)).status).toBe(200);
    expect((await signedIn.register(authenticator("console.test", ORIGIN))).status).not.toBe(200);
    expect(await passkeys()).toBe(1);
  });
});

describe("signing in", () => {
  test("works with the registered passkey only", async () => {
    const b = browser();
    expect((await b.signIn(human)).status).toBe(200);
    expect(await b.user()).toBe("owner@sunshine.invalid");

    const stranger = browser();
    expect((await stranger.signIn(authenticator("console.test", ORIGIN))).status).toBe(401);
    expect(await stranger.user()).toBe(null);
  });

  test("ends the session on sign-out, even for a copy of the old cookie", async () => {
    const b = browser();
    expect((await b.signIn(human)).status).toBe(200);
    const old = b.cookie();
    expect((await b.call("/sign-out", { method: "POST", body: {} })).status).toBe(200);
    expect(await b.user()).toBe(null);

    const replay = await fetch(`${served.url}/api/auth/get-session`, {
      headers: { origin: ORIGIN, cookie: old },
    });
    expect(await replay.json()).toBe(null);
  });

  test("has no email and password way in", async () => {
    const b = browser();
    const r = await b.call("/sign-up/email", {
      method: "POST",
      body: { name: "x", email: "me@example.com", password: "a-long-enough-password" },
    });
    expect(r.status).not.toBe(200);
    expect(await b.user()).toBe(null);
    expect((await sql.query("SELECT count(*)::int AS n FROM web.user")).rows[0].n).toBe(1);
  });
});

const ask = (path: string, method: "GET" | "POST") =>
  fetch(`${served.url}/api/auth${path}`, {
    method,
    headers: { cookie: humanCookie, origin: ORIGIN, "content-type": "application/json" },
    body:
      method === "POST"
        ? JSON.stringify({ name: "sneaked", keyId: "x", key: "sun_x", id: "x", expiresIn: 86400 })
        : undefined,
  });

test("every route the API key plugin declares is on the list of shut paths", () => {
  const declared = Object.values(apiKey().endpoints)
    .map((e) => (e as { path?: string }).path)
    .filter((p): p is string => typeof p === "string");
  // Five in the pinned version; verify and delete-all-expired are server-only, with no path.
  expect(declared.length).toBeGreaterThanOrEqual(5);
  for (const path of declared) expect(API_KEY_PATHS).toContain(path);
});

test.each(API_KEY_PATHS.flatMap((path) => [[path, "GET"] as const, [path, "POST"] as const]))(
  "a signed-in browser asking %s (%s) is refused",
  async (path, method) => {
    const r = await ask(path, method);
    expect(r.status).toBe(404);
    const rows = await sql.query("SELECT count(*)::int AS n FROM web.apikey");
    expect(rows.rows[0].n).toBe(0);
  },
);

test.each(PASSKEY_SHUT_PATHS.flatMap((path) => [[path, "GET"] as const, [path, "POST"] as const]))(
  "a signed-in browser asking %s (%s) is refused, and the passkey stays",
  async (path, method) => {
    expect((await ask(path, method)).status).toBe(404);
    expect(await passkeys()).toBe(1);
  },
);
