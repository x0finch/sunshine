// The signing machine. It opens no port: it reads the item store, talks to OKX and writes
// receipts. When its database or the item store fails it waits in process (runner.ts) and
// resumes from its own database; a missing setting ends the process at boot.
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { privateKeyFromSeedHex } from "./codec.ts";
import { configFromEnv, consoleUrl, loadConfig } from "./config.ts";
import { intakeKeyFromBase64 } from "./intake.ts";
import { SignerResumes } from "./resume.ts";
import { LibraryIntake } from "./library.ts";
import { VenueBook } from "./okx.ts";
import { Runner } from "./runner.ts";
import { Signer } from "./signer.ts";
import { StateDb } from "./state/db.ts";
import { Bot, httpsTransport } from "./telegram.ts";
import { TradeKeys } from "./trade-keys.ts";
import { PgItemStore } from "./store/pg.ts";
import { DbVault } from "./vault.ts";
import { started } from "./zh.ts";

const POLL_MS = 2000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// A config file only where one is mounted (the rehearsal); on Fly the environment alone.
const config = process.env.SIGNER_CONFIG
  ? loadConfig(process.env.SIGNER_CONFIG)
  : configFromEnv(process.env);
// Only for a local rehearsal against a fake venue: on Fly (FLY_APP_NAME set) the signer talks
// to OKX alone, for demo and live strategies alike.
const baseUrl = process.env.OKX_BASE_URL;
if (baseUrl && process.env.FLY_APP_NAME) throw new Error("OKX_BASE_URL is refused on Fly");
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
// The console's address, for the link in the pending-order message; without it, no link.
const consoleBase = consoleUrl(process.env.CONSOLE_URL);
if (consoleBase === null) {
  console.error("CONSOLE_URL is not set or not an http(s) URL: pending orders carry no link");
}
const alerts = bot ?? { alert: (message: string) => console.error(`ALERT ${message}`) };
// The signer's own database, reached only with its own role (docs/v2-setup.md).
const statePool = new pg.Pool({ connectionString: required("SIGNER_DB_URL"), max: 2 });
const db = new StateDb(drizzle(statePool));
// Trade keys come only from the key library, each checked with OKX before use.
const venues = new VenueBook(baseUrl ? { baseUrl } : {});
const masterKey = required("SIGNER_MASTER_KEY");
const intakeKey = intakeKeyFromBase64(required("SIGNER_INTAKE_KEY"));
const receiptKey = privateKeyFromSeedHex(required("SIGNER_RECEIPT_KEY_SEED"));

let signer: Signer | null = null;

/** A signer and its key library, started from the databases: at boot and after each outage. */
async function open() {
  // Which library key places each strategy's orders, by the enable that named it.
  const keys: TradeKeys = new TradeKeys({
    db,
    masterKey,
    venues,
    egressIps: config.egressIps,
    store,
    alerts,
    now: () => new Date(),
    uses: () => s.tradeKeyUses(),
    ordersAtVenue: (name) => s.ordersAtVenue(name),
  });
  const s: Signer = new Signer({
    store,
    venue: venues,
    db,
    alerts,
    receiptKey,
    passkey: config.passkey,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
    heldElsewhere: (id) => r.holds(id),
    keys,
    consoleUrl: consoleBase,
  });
  const r = new SignerResumes({
    store,
    signer: s,
    vault: new DbVault(db),
    passkey: config.passkey,
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
  });
  // The key library: adds and removes of trade keys; a key is used only once an enable names it.
  const l = new LibraryIntake({
    store,
    db,
    masterKey,
    venues,
    intakeKey,
    passkey: config.passkey,
    egressIps: config.egressIps,
    alerts,
    now: () => new Date(),
    telegram: bot,
    halted: () => s.halted,
    tradeKeys: keys,
  });
  // The keys first, so the signer's orders at the venue are queried with them as it resumes.
  await keys.start();
  await s.start();
  await l.start();
  signer = s;
  console.log(`signer started; halted=${s.halted ?? "no"}`);
  if (config.passkey === null) console.log("no passkey configured: every approval is refused");
  if (config.egressIps === null) {
    console.log(
      "no egress IPs configured (SIGNER_EGRESS_IPS): only trade keys bound to no IP are taken",
    );
  }
  // For the console's passkey page only; nothing reads it back.
  store
    .publishPasskey(config.passkey?.credentialId ?? null)
    .catch((e: unknown) => console.error(`the passkey could not be published: ${String(e)}`));
  return {
    tick: async () => {
      await l.tick();
      if (s.halted === null) await keys.tick();
      await r.tick();
      await s.tick();
    },
  };
}

// Its own database or the item store unreachable: the runner stops ticking, so nothing is
// placed, alerts once, retries with a growing pause, and alerts once more when it recovers.
const runner = new Runner({
  open,
  alerts,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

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
      await runner.run();
    } while (again);
    const current = signer;
    if (current === null) return;
    const day = new Date().toISOString().slice(0, 10);
    if (day !== lastHeadDay) {
      await current.writeChainHead();
      lastHeadDay = day;
    }
    // Reports healthy only while the chain matches; an outside monitor alerts on silence.
    if (heartbeat && current.halted === null) {
      await fetch(heartbeat, { signal: AbortSignal.timeout(5000) }).catch(() => {});
    }
  } catch (error) {
    // The chain head's write failed: the next run meets the same outage and the runner waits.
    console.error("signer run:", error);
  } finally {
    busy = false;
  }
}

bot?.send(started(config.holdMs / 1000, config.passkey !== null, config.egressIps !== null));
await run();
await store
  .listen(() => void run())
  .catch((error: unknown) => {
    // Polling below still picks everything up; LISTEN only makes it sooner.
    console.error(
      `item store LISTEN failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
setInterval(() => void run(), POLL_MS);

/** Button taps, read beside the ticks; a tap is acted on by the next tick, one at a time. */
async function listen(b: Bot): Promise<void> {
  for (;;) {
    try {
      if ((await b.poll()) > 0) void run();
    } catch (error) {
      console.error(
        `telegram poll failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}
if (bot !== null) void listen(bot);
