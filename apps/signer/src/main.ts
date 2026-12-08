// The signing machine. It opens no port: it reads the item store, talks to OKX and writes
// receipts. Any error ends the process; Fly restarts it and it rebuilds from the receipt chain.
import pg from "pg";
import { privateKeyFromSeedHex } from "./codec.ts";
import { loadConfig } from "./config.ts";
import { LocalFile } from "./local.ts";
import { OkxVenue } from "./okx.ts";
import { Signer } from "./signer.ts";
import { PgItemStore } from "./store/pg.ts";

const POLL_MS = 2000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const config = loadConfig(required("SIGNER_CONFIG"));
// Only for a local rehearsal against a fake venue; a release signer talks to OKX alone.
const baseUrl = process.env.OKX_BASE_URL;
if (baseUrl && config.env === "release") throw new Error("OKX_BASE_URL is refused in release");
const heartbeat = process.env.SIGNER_HEARTBEAT_URL;
// The direct (non-pooled) address: LISTEN does not pass through a transaction pooler.
const pool = new pg.Pool({ connectionString: required("ITEM_STORE_URL"), max: 3 });
const store = new PgItemStore(pool);
const signer = new Signer({
  store,
  venue: new OkxVenue(
    {
      apiKey: required("OKX_TRADE_API_KEY"),
      secret: required("OKX_TRADE_SECRET"),
      passphrase: required("OKX_TRADE_PASSPHRASE"),
    },
    { demo: config.env === "preview", ...(baseUrl ? { baseUrl } : {}) },
  ),
  local: new LocalFile(required("SIGNER_STATE_PATH")),
  alerts: {
    alert: (message) => console.error(`ALERT ${message}`),
  },
  receiptKey: privateKeyFromSeedHex(required("SIGNER_RECEIPT_KEY_SEED")),
  env: config.env,
  strategies: config.strategies,
  passkey: config.passkey,
  rules: config.rules,
  now: () => new Date(),
});

function fail(error: unknown): never {
  console.error("signer stopping:", error);
  process.exit(1);
}

await signer.start();
let busy = false;
let again = false;
let lastHeadDay = "";
async function run(): Promise<void> {
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  try {
    do {
      again = false;
      await signer.tick();
    } while (again);
    const day = new Date().toISOString().slice(0, 10);
    if (day !== lastHeadDay) {
      await signer.writeChainHead();
      lastHeadDay = day;
    }
    // Reports healthy only while the chain matches; an outside monitor alerts on silence.
    if (heartbeat && signer.halted === null) {
      await fetch(heartbeat, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  } finally {
    busy = false;
  }
}
await store.listen(() => void run().catch(fail));
setInterval(() => void run().catch(fail), POLL_MS);
console.log(`signer started (${config.env}); halted=${signer.halted ?? "no"}`);
