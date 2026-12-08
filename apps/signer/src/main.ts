// The signing machine. It opens no port: it reads the item store, talks to OKX and writes
// receipts. Any error ends the process; Fly restarts it and it resumes from its own database.
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { privateKeyFromSeedHex } from "./codec.ts";
import { loadConfig } from "./config.ts";
import { intakeKeyFromBase64 } from "./intake.ts";
import { KeyIntake } from "./keys.ts";
import { VenueBook } from "./okx.ts";
import { Signer } from "./signer.ts";
import { StateDb } from "./state/db.ts";
import { Bot, httpsTransport } from "./telegram.ts";
import { importLegacy } from "./state/legacy.ts";
import { PgItemStore } from "./store/pg.ts";
import { DbVault } from "./vault.ts";
import { started } from "./zh.ts";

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
// The signer's own bot (#39 B7): token, chat and the one user whose taps count, set by a human.
const token = process.env.SIGNER_TELEGRAM_TOKEN;
const chatId = process.env.SIGNER_TELEGRAM_CHAT_ID;
const userId = process.env.SIGNER_TELEGRAM_USER_ID;
let bot: Bot | null = null;
if (token && chatId) {
  bot = new Bot({
    transport: httpsTransport(token),
    chatId,
    userId: userId || null,
    now: () => new Date(),
  });
  if (!userId) console.error("SIGNER_TELEGRAM_USER_ID is not set: no button tap counts");
} else {
  console.error(
    "Telegram is off (SIGNER_TELEGRAM_TOKEN or SIGNER_TELEGRAM_CHAT_ID not set): alerts go to standard error only",
  );
}
const alerts = bot ?? { alert: (message: string) => console.error(`ALERT ${message}`) };
// The signer's own database, reached only with its own role (docs/v2-setup.md).
const statePool = new pg.Pool({ connectionString: required("SIGNER_DB_URL"), max: 2 });
const db = new StateDb(drizzle(statePool));
// Set only for the one-time import of a signer that ran on files before.
const imported = await importLegacy(db, {
  state: process.env.SIGNER_STATE_PATH,
  vault: process.env.SIGNER_VAULT_PATH,
});
if (imported !== null) console.log(`signer state: ${imported}`);
// Trade keys come only through key intake, each checked with OKX before use.
const venues = new VenueBook({ demo: config.env === "preview", ...(baseUrl ? { baseUrl } : {}) });
const intake = new KeyIntake({
  store,
  vault: new DbVault(db, required("SIGNER_MASTER_KEY")),
  venues,
  intakeKey: intakeKeyFromBase64(required("SIGNER_INTAKE_KEY")),
  passkey: config.passkey,
  subaccountOf: (name) => signer.registration(name)?.subaccount,
  alerts,
  now: () => new Date(),
  telegram: bot,
  holdMs: config.holdMs,
});
const signer = new Signer({
  store,
  venue: venues,
  db,
  alerts,
  receiptKey: privateKeyFromSeedHex(required("SIGNER_RECEIPT_KEY_SEED")),
  env: config.env,
  strategies: config.strategies,
  passkey: config.passkey,
  rules: config.rules,
  now: () => new Date(),
  telegram: bot,
  holdMs: config.holdMs,
  heldElsewhere: (id) => intake.holds(id),
});

async function fail(error: unknown): Promise<never> {
  // Its own database or the item store unreachable included: nothing is placed without them.
  alerts.alert(`signer stopping: ${error instanceof Error ? error.message : String(error)}`);
  console.error("signer stopping:", error);
  // A moment for the alert to leave; never longer.
  await Promise.race([bot?.idle(), new Promise((resolve) => setTimeout(resolve, 3000))]);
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
bot?.send(started(config.env, config.holdMs / 1000));

/** Button taps, read beside the ticks; a tap is acted on by the next tick, one at a time. */
async function listen(b: Bot): Promise<void> {
  for (;;) {
    try {
      if ((await b.poll()) > 0) void run().catch(fail);
    } catch (error) {
      console.error(
        `telegram poll failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}
if (bot !== null) void listen(bot);
