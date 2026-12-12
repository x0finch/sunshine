// The signing machine. It opens no port: it reads the item store, talks to OKX and writes
// receipts. When its database or the item store fails it waits in process (runner.ts) and
// resumes from its own database; a missing setting ends the process at boot.
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { privateKeyFromSeedHex } from "./codec.ts";
import { configFromEnv, loadConfig } from "./config.ts";
import { intakeKeyFromBase64 } from "./intake.ts";
import { SignerCloses } from "./close-request.ts";
import { SignerLimits } from "./limits.ts";
import { SignerResumes } from "./resume.ts";
import { KeyBindings } from "./bindings.ts";
import { KeyIntake } from "./keys.ts";
import { LibraryIntake } from "./library.ts";
import { keyName } from "./ports.ts";
import { VenueBook } from "./okx.ts";
import { Runner } from "./runner.ts";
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
const alerts = bot ?? { alert: (message: string) => console.error(`ALERT ${message}`) };
// The signer's own database, reached only with its own role (docs/v2-setup.md).
const statePool = new pg.Pool({ connectionString: required("SIGNER_DB_URL"), max: 2 });
const db = new StateDb(drizzle(statePool));
// Trade keys come only through key intake, each checked with OKX before use.
const venues = new VenueBook(baseUrl ? { baseUrl } : {});
const masterKey = required("SIGNER_MASTER_KEY");
const intakeKey = intakeKeyFromBase64(required("SIGNER_INTAKE_KEY"));
const receiptKey = privateKeyFromSeedHex(required("SIGNER_RECEIPT_KEY_SEED"));

let signer: Signer | null = null;

/** A signer and its key intake, started from the databases: at boot and after each outage. */
async function open() {
  // Set only for the one-time import of a signer that ran on files before.
  const imported = await importLegacy(db, {
    state: process.env.SIGNER_STATE_PATH,
    vault: process.env.SIGNER_VAULT_PATH,
  });
  if (imported !== null) console.log(`signer state: ${imported}`);
  // Which library key fills each trade slot, by a human's passkey-signed binding.
  const b = new KeyBindings({
    store,
    db,
    masterKey,
    venues,
    passkey: config.passkey,
    egressIps: config.egressIps,
    liveManifest: (name) => s.manifest(name),
    envOf: (name) => s.registration(name)?.env ?? null,
    approved: () => db.approved(),
    registering: (name) => s.registering(name),
    ordersAtVenue: (name, slot) => s.ordersAtVenue(name, slot),
    record: (fields, also) => s.recordAll(fields, also),
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
    halted: () => s.halted,
  });
  await b.load();
  const k = new KeyIntake({
    store,
    vault: new DbVault(db, masterKey),
    venues,
    intakeKey,
    passkey: config.passkey,
    manifestOf: (name) => s.manifest(name),
    envOf: (name) => s.registration(name)?.env ?? null,
    // The signer loads its state only after the keys start: read the manifests directly.
    approved: () => db.approved(),
    registering: (name) => s.registering(name),
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
    record: (fields, also) => s.record(fields, also),
    halted: () => s.halted,
    everBound: (name, slot) => b.everBound(name, slot),
  });
  const s: Signer = new Signer({
    store,
    venue: venues,
    db,
    alerts,
    receiptKey,
    strategies: config.strategies,
    passkey: config.passkey,
    rules: config.rules,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
    heldElsewhere: (id) => k.holds(id) || r.holds(id) || c.holds(id) || t.holds(id) || b.holds(id),
    tradeKeyHeld: (subaccount, slot) => venues.has(keyName(subaccount, slot)),
    tradeKeyPending: (strategy, slot) =>
      k.pendingFor(strategy, slot) || b.pendingFor(strategy, slot),
    // Read at each close, after `c` below is made.
    closeRequests: {
      inEffect: (id, strategy) => c.inEffect(id, strategy),
      closing: (strategy) => c.closing(strategy),
    },
  });
  const r = new SignerResumes({
    store,
    signer: s,
    vault: new DbVault(db, masterKey),
    passkey: config.passkey,
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
  });
  // "One signature closes" (#72): a human's close request, verified and held here.
  const c = new SignerCloses({
    store,
    signer: s,
    vault: new DbVault(db, masterKey),
    passkey: config.passkey,
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
  });
  // Tunables (#72): a human's limit changes, lowerings at once and raises held here.
  const t = new SignerLimits({
    store,
    signer: s,
    vault: new DbVault(db, masterKey),
    passkey: config.passkey,
    alerts,
    now: () => new Date(),
    telegram: bot,
    holdMs: config.holdMs,
  });
  // The key library: adds and removes of trade keys; a key is used only once bound to a slot.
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
    bindings: b,
  });
  // The keys first, so an item that waited for its slot's key finds it in use.
  await k.start();
  await b.start();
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
      await k.tick();
      await l.tick();
      await b.tick();
      await r.tick();
      await c.tick();
      await t.tick();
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
