// The signing machine. It opens no port: it reads the item store, talks to OKX and writes
// receipts. Any error ends the process; Fly restarts it and it rebuilds from the receipt chain.
import pg from "pg";
import { privateKeyFromSeedHex } from "./codec.ts";
import { loadConfig } from "./config.ts";
import { LocalFile } from "./local.ts";
import { intakeKeyFromBase64 } from "./intake.ts";
import { KeyIntake } from "./keys.ts";
import { VenueBook } from "./okx.ts";
import { Signer } from "./signer.ts";
import { PgItemStore } from "./store/pg.ts";
import { FileVault } from "./vault.ts";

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
const alerts = { alert: (message: string) => console.error(`ALERT ${message}`) };
// Trade keys come only through key intake, each checked with OKX before use.
const venues = new VenueBook({ demo: config.env === "preview", ...(baseUrl ? { baseUrl } : {}) });
const intake = new KeyIntake({
  store,
  vault: new FileVault(required("SIGNER_VAULT_PATH"), required("SIGNER_MASTER_KEY")),
  venues,
  intakeKey: intakeKeyFromBase64(required("SIGNER_INTAKE_KEY")),
  passkey: config.passkey,
  subaccounts: new Map([...config.strategies].map(([name, s]) => [name, s.subaccount])),
  alerts,
  now: () => new Date(),
});
const signer = new Signer({
  store,
  venue: venues,
  local: new LocalFile(required("SIGNER_STATE_PATH")),
  alerts,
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

await intake.start();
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
      await intake.tick();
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
