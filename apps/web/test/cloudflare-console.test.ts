// The script Release uses to give the console its two Hyperdrive configurations, run as the
// workflow runs it, against a stand-in for Cloudflare's API that records every call.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

const run = promisify(execFile);
const SCRIPT = new URL("../../../ops/cloudflare/console.mjs", import.meta.url).pathname;
const ACCOUNT = "a".repeat(32);

interface Config {
  id: string;
  name: string;
  origin: Record<string, unknown>;
  caching: { disabled?: boolean };
}
let configs: Config[];
let calls: string[];
let server: Server;
let base: string;
let made = 0;

beforeEach(async () => {
  // Someone else's configuration in the same account, which the script must leave alone.
  configs = [{ id: "f".repeat(32), name: "billing-db", origin: {}, caching: {} }];
  calls = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push(`${req.method} ${req.url}`);
      const reply = (result: unknown) =>
        res.end(
          JSON.stringify({ success: true, errors: [], result, result_info: { total_pages: 1 } }),
        );
      if (req.headers.authorization !== "Bearer test-token") {
        res.statusCode = 403;
        return res.end(
          JSON.stringify({ success: false, errors: [{ code: 10000, message: "bad token" }] }),
        );
      }
      const id = req.url!.split("/hyperdrive/configs/")[1]?.split("?")[0];
      if (req.method === "GET") return reply(configs);
      if (req.method === "POST") {
        const c = { id: (++made).toString(16).padStart(32, "0"), ...JSON.parse(body) } as Config;
        configs.push(c);
        return reply(c);
      }
      const at = configs.findIndex((c) => c.id === id);
      if (req.method === "PATCH") {
        configs[at] = { ...configs[at], ...JSON.parse(body) };
        return reply(configs[at]);
      }
      if (req.method === "DELETE") {
        configs.splice(at, 1);
        return reply(null);
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}/client/v4`;
});

afterEach(() => new Promise<void>((done) => server.close(() => done())));

function script(args: string[], env: Record<string, string> = {}) {
  return run("node", [SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH,
      CLOUDFLARE_API_BASE_URL: base,
      CLOUDFLARE_API_TOKEN: "test-token",
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      ...env,
    },
  });
}

const urlsFile = (lines: string[]) => {
  const f = join(mkdtempSync(join(tmpdir(), "cf-")), "urls.txt");
  writeFileSync(f, lines.join("\n"));
  return f;
};

const MAIN = "postgresql://arb_console:s3cret-main@db.example.com:5432/main";
const ITEMS = "postgresql://item_console:s3cret-items@db.example.com:5432/items";

test("stores the console's URLs in two configurations with the query cache off, and prints no URL", async () => {
  const urls = urlsFile([
    "sunshine-engine DATABASE_URL arb_strategy postgresql://arb_strategy:other@db/main",
    `sunshine-console MAIN_DATABASE_URL arb_console ${MAIN}`,
    `sunshine-console ITEM_STORE_URL item_console ${ITEMS}`,
  ]);

  const out = await script(["stage", urls]);

  const mine = configs.filter((c) => c.name.startsWith("sunshine-console-"));
  expect(mine.map((c) => c.name).sort()).toEqual([
    "sunshine-console-items",
    "sunshine-console-main",
  ]);
  expect(mine.every((c) => c.caching.disabled === true)).toBe(true);
  expect(mine.find((c) => c.name.endsWith("main"))!.origin).toMatchObject({
    host: "db.example.com",
    port: 5432,
    database: "main",
    user: "arb_console",
    password: "s3cret-main",
  });
  expect(out.stdout + out.stderr).not.toMatch(/s3cret|other@/);
  expect(out.stdout).toContain("stored MAIN_DATABASE_URL ITEM_STORE_URL");
});

test("a second release replaces the origin and turns a cache someone turned on back off", async () => {
  await script(["stage", urlsFile([`sunshine-console MAIN_DATABASE_URL arb_console ${MAIN}`])]);
  configs.find((c) => c.name === "sunshine-console-main")!.caching = { disabled: false };
  const newer = MAIN.replace("s3cret-main", "rotated");

  await script(["stage", urlsFile([`sunshine-console MAIN_DATABASE_URL arb_console ${newer}`])]);

  const main = configs.filter((c) => c.name === "sunshine-console-main");
  expect(main).toHaveLength(1);
  expect(main[0].origin.password).toBe("rotated");
  expect(main[0].caching.disabled).toBe(true);
});

test("puts the configurations' ids into the built Worker config, and refuses one that caches", async () => {
  await script(["put"], { MAIN_DATABASE_URL: MAIN, ITEM_STORE_URL: ITEMS });
  const built = join(mkdtempSync(join(tmpdir(), "cf-")), "wrangler.json");
  const config = {
    hyperdrive: [
      {
        binding: "MAIN_DB",
        id: "0".repeat(31) + "1",
        localConnectionString: "postgresql://x:y@localhost:1/z",
      },
      {
        binding: "ITEM_STORE",
        id: "0".repeat(31) + "2",
        localConnectionString: "postgresql://x:y@localhost:1/z",
      },
    ],
  };
  writeFileSync(built, JSON.stringify(config));

  await script(["bind", built]);
  const bound = JSON.parse(readFileSync(built, "utf8")) as typeof config;
  const idOf = (name: string) => configs.find((c) => c.name === name)!.id;
  expect(bound.hyperdrive).toEqual([
    { binding: "MAIN_DB", id: idOf("sunshine-console-main") },
    { binding: "ITEM_STORE", id: idOf("sunshine-console-items") },
  ]);

  configs.find((c) => c.name === "sunshine-console-items")!.caching = { disabled: false };
  writeFileSync(built, JSON.stringify(config));
  await expect(script(["bind", built])).rejects.toThrow(/caches queries/);
});

test("refuses to deploy a console whose URLs were never stored", async () => {
  const built = join(mkdtempSync(join(tmpdir(), "cf-")), "wrangler.json");
  writeFileSync(
    built,
    JSON.stringify({ hyperdrive: [{ binding: "MAIN_DB" }, { binding: "ITEM_STORE" }] }),
  );
  await expect(script(["bind", built])).rejects.toThrow(/was never stored/);
});

test("deletes only its own two configurations, under the prefix it is given", async () => {
  await script(["put"], { MAIN_DATABASE_URL: MAIN, ITEM_STORE_URL: ITEMS });
  await script(["put", "sunshine-console-cputest"], {
    MAIN_DATABASE_URL: MAIN,
    ITEM_STORE_URL: ITEMS,
  });

  await script(["delete", "sunshine-console-cputest"]);

  expect(configs.map((c) => c.name).sort()).toEqual([
    "billing-db",
    "sunshine-console-items",
    "sunshine-console-main",
  ]);
  expect(calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(2);
  expect(calls.some((c) => c.includes("f".repeat(32)))).toBe(false);
});
