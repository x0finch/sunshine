// Signing in to the console: only with a passkey, and a passkey only through a one-time link
// the workflow Enroll stored. Driven over HTTP against the console's own auth routes and a
// real main database, with a software authenticator in place of the person's phone.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { auth } from "@/lib/server/auth";
import { closeDatabases, itemStore, mainPool } from "@/lib/server/db";
import { ConsoleService, Refusal } from "@/lib/server/service";
import { PgConsoleTables } from "@/lib/server/tables";
import { LINK_INVALID } from "@/lib/server/enrollment";
import { SCHEMA_OWNER, as, freshDatabases, listen, useDatabases } from "./helpers/console.ts";
import { Browser as At } from "./helpers/browser.ts";

const ORIGIN = "http://console.test";
const ME = "me@example.com";
const run = promisify(execFile);

let store: Awaited<ReturnType<typeof freshDatabases>>;
let sql: pg.Client;
let served: { url: string; close: () => Promise<void> };
/** A browser of its own on the console's origin. */
class Browser extends At {
  constructor() {
    super(served.url, ORIGIN);
  }
}

const newToken = () => randomBytes(32).toString("hex");
const sha256 = (token: string) => createHash("sha256").update(token).digest("hex");

/** Runs the workflow Enroll's step as the console schema's owner, as the release does. */
function workflow(email: string, hash: string, allowed = process.env.ALLOWED_EMAILS ?? ME) {
  return run("node", ["src/lib/server/enroll-record.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      ENROLL_EMAIL: email,
      ENROLL_TOKEN_SHA256: hash,
      ALLOWED_EMAILS: allowed,
      CONSOLE_SCHEMA_OWNER_URL: as(store.mainAdmin, SCHEMA_OWNER),
    },
  }).then(
    (r) => ({ ok: true, out: r.stdout + r.stderr }),
    (e: { stdout?: string; stderr?: string }) => ({
      ok: false,
      out: `${e.stdout ?? ""}${e.stderr ?? ""}`,
    }),
  );
}

/** A link the workflow stored, and the token only the human holds. */
async function link(email = ME): Promise<string> {
  const token = newToken();
  const stored = await workflow(email, sha256(token));
  expect(stored.ok, stored.out).toBe(true);
  return token;
}

const passkeysOf = async (email: string) =>
  (
    await sql.query(
      'SELECT count(*)::int AS n FROM web.passkey p JOIN web."user" u ON u.id = p.user_id WHERE u.email = $1',
      [email],
    )
  ).rows[0].n as number;

beforeAll(async () => {
  store = await freshDatabases();
  useDatabases(store);
  process.env.BETTER_AUTH_URL = ORIGIN;
  process.env.BETTER_AUTH_SECRET = "test-only-secret-test-only-secret-0123456789";
  process.env.ALLOWED_EMAILS = `${ME},other@example.com`;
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

describe("someone without a passkey", () => {
  test("cannot get in: there is no password to sign up or sign in with, and no session", async () => {
    const browser = new Browser();
    const signUp = await browser.ask("/sign-up/email", {
      method: "POST",
      body: { email: ME, password: "a-long-enough-password", name: ME },
    });
    const signIn = await browser.ask("/sign-in/email", {
      method: "POST",
      body: { email: ME, password: "a-long-enough-password" },
    });
    expect(signUp.status).toBeGreaterThanOrEqual(400);
    expect(signIn.status).toBeGreaterThanOrEqual(400);
    expect(await browser.session()).toBeNull();
    const users = await sql.query('SELECT count(*)::int AS n FROM web."user"');
    expect(users.rows[0].n).toBe(0);
  });

  test("cannot sign in with a passkey the console never registered", async () => {
    const browser = new Browser();
    // A passkey for this site, made outside the console.
    browser.phone.register({ challenge: "x", rp: {}, user: { id: "someone" } });
    const r = await browser.signIn();
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await browser.session()).toBeNull();
  });
});

describe("a one-time link", () => {
  test("registers a passkey for its email, signs the person in, and the passkey signs in again later", async () => {
    const browser = new Browser();
    const enrolled = await browser.enroll(await link());
    expect(enrolled.status).toBe(200);
    expect(await browser.session()).toBe(ME);

    await browser.signOut();
    expect(await browser.session()).toBeNull();
    const again = await browser.signIn();
    expect(again.status).toBe(200);
    expect(await browser.session()).toBe(ME);
  });

  test("works once: a second use registers nothing and signs no one in", async () => {
    const token = await link();
    const first = new Browser();
    const second = new Browser();
    expect((await first.enroll(token)).status).toBe(200);
    const before = await passkeysOf(ME);

    const reused = await second.enroll(token);

    expect(reused.status).toBe(403);
    expect((reused.json as { message: string }).message).toBe(LINK_INVALID);
    expect(await second.session()).toBeNull();
    expect(await passkeysOf(ME)).toBe(before);
  });

  test("used by two browsers at once registers one passkey", async () => {
    const token = await link("other@example.com");
    const a = new Browser();
    const b = new Browser();
    // Both open the link before either finishes; only one redemption can succeed.
    const [oa, ob] = await Promise.all([
      a.ask(`/passkey/generate-register-options?context=${token}`),
      b.ask(`/passkey/generate-register-options?context=${token}`),
    ]);
    const finish = (x: Browser, o: { json: unknown }) =>
      x.ask("/passkey/verify-registration", {
        method: "POST",
        body: { response: x.phone.register(o.json as never), createSession: true },
      });
    const results = await Promise.all([finish(a, oa), finish(b, ob)]);

    expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([200, 403]);
    expect(await passkeysOf("other@example.com")).toBe(1);
  });

  test("is refused once it has expired", async () => {
    const token = await link();
    await sql.query(
      "UPDATE web.enrollments SET expires_at = now() - interval '1 second' WHERE hash = $1",
      [sha256(token)],
    );
    const browser = new Browser();
    const r = await browser.enroll(token);
    expect(r.status).toBe(403);
    expect((r.json as { message: string }).message).toBe(LINK_INVALID);
    expect(await browser.session()).toBeNull();
  });

  test("is refused for an email no longer on the allow list", async () => {
    const token = await link("other@example.com");
    const saved = process.env.ALLOWED_EMAILS;
    process.env.ALLOWED_EMAILS = ME;
    try {
      const browser = new Browser();
      const r = await browser.enroll(token);
      expect(r.status).toBe(403);
      expect(await browser.session()).toBeNull();
    } finally {
      process.env.ALLOWED_EMAILS = saved;
    }
  });

  test("a hash from the workflow redeems only with its token", async () => {
    const token = await link();
    const guessed = newToken();
    const wrong = new Browser();
    const r = await wrong.enroll(guessed);
    expect(r.status).toBe(403);
    expect(await wrong.session()).toBeNull();
    // The hash itself, as it appears in the workflow's inputs, is no token either.
    const fromLog = new Browser();
    expect((await fromLog.enroll(sha256(token))).status).toBe(403);

    const right = new Browser();
    expect((await right.enroll(token)).status).toBe(200);
    expect(await right.session()).toBe(ME);
  });

  test("is needed even by someone signed in: a session alone adds no passkey", async () => {
    const browser = new Browser();
    expect((await browser.enroll(await link())).status).toBe(200);
    const before = await passkeysOf(ME);

    const options = await browser.ask("/passkey/generate-register-options");
    const r =
      options.status === 200
        ? await browser.ask("/passkey/verify-registration", {
            method: "POST",
            body: { response: browser.phone.register(options.json as never) },
          })
        : options;

    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await passkeysOf(ME)).toBe(before);
  });

  test("for another email adds no passkey to the person signed in", async () => {
    const browser = new Browser();
    expect((await browser.enroll(await link())).status).toBe(200);
    const theirs = await link("other@example.com");
    const before = { me: await passkeysOf(ME), other: await passkeysOf("other@example.com") };

    const r = await browser.enroll(theirs);

    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await passkeysOf(ME)).toBe(before.me);
    expect(await passkeysOf("other@example.com")).toBe(before.other);
  });
});

describe("the workflow Enroll", () => {
  test("refuses an email outside ALLOWED_EMAILS, and stores nothing", async () => {
    const hash = sha256(newToken());
    const r = await workflow("stranger@example.com", hash);
    expect(r.ok).toBe(false);
    expect(r.out).toContain("not in ALLOWED_EMAILS");
    const rows = await sql.query("SELECT 1 FROM web.enrollments WHERE hash = $1", [hash]);
    expect(rows.rowCount).toBe(0);
  });

  test("refuses anything but 64 hexadecimal characters, and a hash it stored before", async () => {
    const short = await workflow(ME, "abc");
    const notHex = await workflow(ME, "z".repeat(64));
    const hash = sha256(newToken());
    const once = await workflow(ME, hash);
    const twice = await workflow(ME, hash);
    expect([short.ok, notHex.ok, once.ok, twice.ok]).toEqual([false, false, true, false]);
  });

  test("stores a link that expires 30 minutes later", async () => {
    const hash = sha256(newToken());
    await workflow(ME, hash);
    const { rows } = await sql.query(
      "SELECT extract(epoch FROM expires_at - created_at)::int AS s FROM web.enrollments WHERE hash = $1",
      [hash],
    );
    expect(rows[0].s).toBe(30 * 60);
  });

  test("is the only way to make a link: the console's role cannot write one", async () => {
    const consoleRole = new pg.Client({ connectionString: store.main });
    await consoleRole.connect();
    try {
      const write = await consoleRole
        .query("INSERT INTO web.enrollments (hash, email, expires_at) VALUES ($1, $2, now())", [
          sha256(newToken()),
          ME,
        ])
        .then(
          () => "written",
          (e: Error) => e.message,
        );
      const extend = await consoleRole
        .query("UPDATE web.enrollments SET expires_at = now() + interval '1 day'")
        .then(
          () => "extended",
          (e: Error) => e.message,
        );
      expect(write).toMatch(/permission denied/);
      expect(extend).toMatch(/permission denied/);
    } finally {
      await consoleRole.end();
    }
  });
});

describe("the approval passkey stays apart from the sign-in one", () => {
  test("an approval signed with the sign-in passkey is refused, saying which passkey to pick", async () => {
    const browser = new Browser();
    expect((await browser.enroll(await link())).status).toBe(200);
    const console_ = new ConsoleService(
      new PgConsoleTables(mainPool(), itemStore()),
      { maxStrategies: 20, maxStored: 500, maxWaiting: 4 },
      async () => {},
    );
    // The browser offers every passkey of the site; here the person picked the sign-in one.
    const signed = browser.phone.authenticate({ challenge: "ab".repeat(32) }) as {
      id: string;
      response: { authenticatorData: string; clientDataJSON: string; signature: string };
    };
    const assertion = (credentialId: string) => ({
      credentialId,
      authenticatorData: signed.response.authenticatorData,
      clientDataJson: signed.response.clientDataJSON,
      signature: signed.response.signature,
    });
    const tried = (credentialId: string) =>
      console_.approve({ item: "ab".repeat(32), assertion: assertion(credentialId) }).then(
        () => null,
        (e: unknown) => e,
      );

    const refused = await tried(signed.id);
    expect(refused).toBeInstanceOf(Refusal);
    expect((refused as Refusal).message).toBe(
      "这是登录用的通行密钥，不能用来批准；请选用名为 approver 的通行密钥",
    );
    // Any other passkey passes this check and meets the next one: nothing waits under that id.
    expect(((await tried("another-credential")) as Refusal).status).toBe(404);
  });
});
