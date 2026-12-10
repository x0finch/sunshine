// The console's two Hyperdrive configurations on Cloudflare: one per database, each with its
// query cache off (a cached read could show an approval or a receipt that has since changed).
// It touches only the two configurations named after the prefix, and prints no URL.
//
//   node ops/cloudflare/console.mjs stage <urls-file> [prefix]
//       stores the console's database URLs that `ops/db/migrate.sh` handed out (lines
//       "sunshine-console <secret> <role> <url>") in its configurations, creating them the
//       first time; prints the names of the URLs it stored
//   node ops/cloudflare/console.mjs put [prefix]
//       the same from MAIN_DATABASE_URL and ITEM_STORE_URL in the environment
//   node ops/cloudflare/console.mjs bind <built wrangler.json> [prefix]
//       writes the configurations' ids into the Worker's built config before a deploy
//   node ops/cloudflare/console.mjs delete [prefix]
//       deletes the two configurations, if they exist
//
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID come from the environment. The default
// prefix is sunshine-console.
import { readFileSync, writeFileSync } from "node:fs";

// The same override wrangler honours, for tests against a stand-in.
const API = process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";
// The binding in apps/web/wrangler.jsonc, the URL it stands for, and its configuration's name.
const DATABASES = [
  { binding: "MAIN_DB", secret: "MAIN_DATABASE_URL", suffix: "main" },
  { binding: "ITEM_STORE", secret: "ITEM_STORE_URL", suffix: "items" },
];

function need(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function call(method, path, body) {
  const response = await fetch(`${API}/accounts/${need("CLOUDFLARE_ACCOUNT_ID")}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${need("CLOUDFLARE_API_TOKEN")}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok || answer.success === false) {
    // Cloudflare's own words, which name no secret: the origin is never echoed back.
    const why = (answer.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`${method} ${path.replace(/[0-9a-f]{32}/g, "<id>")}: ${response.status} ${why}`);
  }
  return answer;
}

async function configs() {
  const all = [];
  for (let page = 1; ; page++) {
    const answer = await call("GET", `/hyperdrive/configs?page=${page}&per_page=50`);
    all.push(...(answer.result ?? []));
    const pages = answer.result_info?.total_pages ?? 1;
    if (page >= pages || (answer.result ?? []).length === 0) return all;
  }
}

function origin(url) {
  const u = new URL(url);
  return {
    scheme: u.protocol.replace(":", ""),
    host: u.hostname,
    port: Number(u.port || 5432),
    database: decodeURIComponent(u.pathname.slice(1)),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

async function store(name, url, existing) {
  const body = { name, origin: origin(url), caching: { disabled: true } };
  const found = existing.find((c) => c.name === name);
  if (found) await call("PATCH", `/hyperdrive/configs/${found.id}`, body);
  else await call("POST", "/hyperdrive/configs", body);
}

const [command, arg, given] = process.argv.slice(2);
const prefixArg = command === "put" || command === "delete" ? arg : given;
const prefix = prefixArg ?? "sunshine-console";
if (!/^[a-z0-9-]{1,48}$/.test(prefix)) throw new Error(`not a configuration prefix: ${prefix}`);
const nameOf = (d) => `${prefix}-${d.suffix}`;

if (command === "stage" || command === "put") {
  const urls = new Map();
  if (command === "stage") {
    for (const line of readFileSync(arg, "utf8").split("\n")) {
      const [app, secret, , url] = line.split(" ");
      if (app === "sunshine-console" && url) urls.set(secret, url);
    }
  } else {
    for (const d of DATABASES) urls.set(d.secret, need(d.secret));
  }
  const existing = await configs();
  const stored = [];
  for (const d of DATABASES) {
    const url = urls.get(d.secret);
    if (!url) continue;
    await store(nameOf(d), url, existing);
    stored.push(d.secret);
  }
  console.log(`sunshine-console: stored ${stored.join(" ") || "nothing"} in Hyperdrive`);
} else if (command === "bind") {
  const existing = await configs();
  const built = JSON.parse(readFileSync(arg, "utf8"));
  for (const d of DATABASES) {
    const found = existing.find((c) => c.name === nameOf(d));
    if (!found) {
      throw new Error(
        `no Hyperdrive configuration ${nameOf(d)}: the console's ${d.secret} was never stored (docs/v2-setup.md section 3)`,
      );
    }
    if (found.caching?.disabled !== true) {
      throw new Error(`${nameOf(d)} caches queries; turn its cache off first`);
    }
    const binding = built.hyperdrive.find((h) => h.binding === d.binding);
    binding.id = found.id;
    delete binding.localConnectionString;
  }
  writeFileSync(arg, JSON.stringify(built));
  console.log(`bound ${DATABASES.map(nameOf).join(" ")}`);
} else if (command === "delete") {
  const existing = await configs();
  for (const d of DATABASES) {
    const found = existing.find((c) => c.name === nameOf(d));
    if (found) await call("DELETE", `/hyperdrive/configs/${found.id}`);
  }
  console.log(`deleted ${DATABASES.map(nameOf).join(" ")} where they existed`);
} else {
  console.error("usage: console.mjs stage <urls-file> | put | bind <wrangler.json> | delete [prefix]");
  process.exit(2);
}
