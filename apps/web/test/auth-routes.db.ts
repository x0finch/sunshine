// The API key plugin keeps agent tokens; its own HTTP routes would let any signed-in browser
// mint or read one past the console's record of who did it. Every one of them is refused,
// here over HTTP with a real session, against the real web schema.
import { apiKey } from "@better-auth/api-key";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { API_KEY_PATHS, auth } from "@/lib/server/auth";
import { closeDatabases } from "@/lib/server/db";
import { freshDatabases, listen, useDatabases } from "./helpers/console.ts";

let store: Awaited<ReturnType<typeof freshDatabases>>;
let sql: pg.Client;
let served: { url: string; close: () => Promise<void> };
let cookie = "";

const ORIGIN = "http://console.test";

beforeAll(async () => {
  store = await freshDatabases();
  useDatabases(store);
  process.env.BETTER_AUTH_URL = ORIGIN;
  process.env.BETTER_AUTH_SECRET = "test-only-secret-test-only-secret-0123456789";
  process.env.ALLOWED_EMAILS = "me@example.com";
  sql = new pg.Client({ connectionString: store.mainAdmin });
  await sql.connect();
  served = await listen((request) => auth().handler(request));
  const signUp = await fetch(`${served.url}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      name: "Human",
      email: "me@example.com",
      password: "a-fake-password-for-tests",
    }),
  });
  expect(signUp.status).toBe(200);
  cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
});

afterAll(async () => {
  await served.close();
  await closeDatabases();
  await sql.end();
  await store.drop();
});

const ask = (path: string, method: "GET" | "POST") =>
  fetch(`${served.url}/api/auth${path}`, {
    method,
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    body:
      method === "POST"
        ? JSON.stringify({ name: "sneaked", keyId: "x", key: "sun_x", expiresIn: 86400 })
        : undefined,
  });

test("the session used here is a real one", async () => {
  const r = await ask("/get-session", "GET");
  expect(r.status).toBe(200);
  expect(((await r.json()) as { user: { email: string } }).user.email).toBe("me@example.com");
});

test("every route the plugin declares is on the list of shut paths", () => {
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
