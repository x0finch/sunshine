// The signer and the outside world it meets, for behaviour tests: an item store the engine
// writes to, a venue, a clock and the human's passkey. Only the venue and the clock are fakes;
// the signer's own database is PostgreSQL (PGlite).
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { bodyHash, clientOrderId, seal } from "../../src/codec.ts";
import { manifestHash, type Manifest } from "../../src/contracts.ts";
import { shortCode } from "../../src/shortcode.ts";
import { Signer } from "../../src/signer.ts";
import type { SignerDeps } from "../../src/signer.ts";
import type { StateDb } from "../../src/state/db.ts";
import { Bot } from "../../src/telegram.ts";
import { BUTTONS } from "../../src/zh.ts";
import type { ItemBody, Order } from "../../src/types.ts";
import { FakeTelegram, FakeVenue, MemoryStore } from "./fakes.ts";
import { softPasskey } from "./passkey.ts";
import { freshStateDb } from "./state.ts";

export const INSTRUMENT = "BTC-USD-261218-92000-P";
export const strategyKey = generateKeyPairSync("ed25519").privateKey;
export const receiptKey = generateKeyPairSync("ed25519").privateKey;
export const passkey = softPasskey();

/**
 * SmaStrike-001's manifest on `sma`: its limits stay out of the way of the deploy rules
 * (BTC-USD- only, size 20, band 0.2) unless a test narrows them.
 */
export const MANIFEST: Manifest = Object.freeze({
  version: 1,
  type: "strategy_manifest",
  id: "SmaStrike-001",
  title: "Sell two-week BTC puts at the 30-day average",
  description: "Sells one put about 14 days out, struck at the 30-day moving average.",
  mode: "remote",
  subaccount: "sma",
  subaccount_uid: "448801",
  risk: { name: "risk.yaml", hash: "ab".repeat(32) },
  keys: [
    { slot: "main-trade", venue: "okx", permission: "trade" },
    { slot: "main-read", venue: "okx", permission: "read" },
  ],
  limits: {
    instruments: ["BTC-USD-"],
    max_size: "20",
    price_band: "0.2",
    max_orders_per_day: 1000,
    max_open_contracts: "100000",
    max_notional: "100000",
  },
  hosts: [],
  previous: null,
} as Manifest);

/** The chat and user the signer's bot is configured for. */
export const HUMAN = { chat: -100200, user: 4242 };

export const rawHex = (k: KeyObject) =>
  createPublicKey(k).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

export interface World {
  store: MemoryStore;
  venue: FakeVenue;
  db: StateDb;
  alerts: string[];
  clock: { now: Date };
  telegram: FakeTelegram;
  /** The bot of the latest signer process. */
  bot: Bot;
  /** A signer process on this world; call again to restart it. */
  signer(over?: Partial<SignerDeps>): Signer;
  submit(action: ItemBody["action"], over?: Partial<ItemBody>, key?: KeyObject): string;
  open(over?: Partial<Order>): string;
  approve(id: string): void;
  /**
   * A registration for SmaStrike-001 signed with the human's passkey; returns its id. An
   * enable carries MANIFEST, its `limits` narrowed by `over.limits`, naming the manifest last
   * enabled here as `previous` when it differs from it; a disable names that manifest.
   */
  register(action: "enable" | "disable", over?: Record<string, unknown>): string;
  /** Every receipt status for one item, in order. */
  statuses(id: string): string[];
  /** Waiting for approval, as an outsider sees it: its digest was sent and it has no receipt. */
  waiting(id: string): Promise<boolean>;
  /**
   * In its hold: only the `accepted` receipt, a confirmation with buttons not yet edited to an
   * outcome, and no venue call for it.
   */
  held(id: string): Promise<boolean>;
  /** Not looked at yet: no receipt, no message about it and no venue call. */
  untouched(id: string): Promise<boolean>;
  /** Presses a button on the latest message with buttons for `id`, and the bot polls. */
  tap(kind: "undo" | "now", id: string, from?: { chat: number; user: number }): Promise<void>;
}

export const order = (over: Partial<Order> = {}): Order => ({
  instrument: INSTRUMENT,
  side: "sell",
  size: "12",
  price: "0.0155",
  ...over,
});

export async function world(): Promise<World> {
  const store = new MemoryStore();
  const venue = new FakeVenue();
  venue.marks.set(INSTRUMENT, "0.016");
  venue.sizes.set(INSTRUMENT, "0.01");
  const alerts: string[] = [];
  const clock = { now: new Date("2026-12-08T09:00:00Z") };
  const telegram = new FakeTelegram();
  const newBot = () =>
    new Bot({
      transport: telegram.transport,
      chatId: String(HUMAN.chat),
      userId: String(HUMAN.user),
      now: () => clock.now,
      log: () => {},
    });
  let nonce = 0;
  let registrations = 0;
  let enabled: Manifest | null = null;
  const w: World = {
    store,
    venue,
    db: await freshStateDb(),
    alerts,
    clock,
    telegram,
    bot: newBot(),
    signer: (over = {}) => {
      w.bot = newBot();
      return new Signer({
        store,
        venue,
        db: w.db,
        alerts: { alert: (m) => alerts.push(m) },
        receiptKey,
        strategies: new Map([
          [
            "SmaStrike-001",
            {
              publicKey: createPublicKey(strategyKey),
              subaccount: "sma",
              slots: ["main-trade"],
              env: "demo",
            },
          ],
        ]),
        passkey: passkey.config,
        rules: { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 },
        now: () => clock.now,
        // The hold has its own tests (hold.test.ts); elsewhere an approved item goes out in the
        // tick that approves it.
        holdMs: 0,
        telegram: w.bot,
        ...over,
      });
    },
    submit: (action, over = {}, key = strategyKey) => {
      const n = over.nonce ?? nonce;
      const body: ItemBody = {
        version: 2,
        type: "item",
        strategy: "SmaStrike-001",
        slot: "main-trade",
        request_id: `item-${String(n).padStart(4, "0")}`,
        nonce: n,
        expires_at: "2026-12-08T09:30:00Z",
        env: "demo",
        subaccount: "sma",
        action,
        ...over,
      };
      nonce = body.nonce + 1;
      const sealed = seal(body, key);
      store.addItem(sealed);
      return sealed.id;
    },
    open: (over = {}) => w.submit({ kind: "open", order: order(over) }),
    approve: (id) => store.addApproval(id, passkey.approve(id)),
    register: (action, over = {}) => {
      registrations += 1;
      const { limits, ...rest } = over as { limits?: Partial<Manifest["limits"]> };
      let carried: Record<string, unknown>;
      if (action === "enable") {
        let manifest: Manifest = { ...MANIFEST, limits: { ...MANIFEST.limits, ...limits } };
        const same = (m: Manifest | null) =>
          m !== null && JSON.stringify(m.limits) === JSON.stringify(manifest.limits);
        if (same(enabled)) manifest = enabled as Manifest;
        else if (enabled !== null) manifest = { ...manifest, previous: manifestHash(enabled) };
        enabled = manifest;
        carried = { env: "demo", item_public_key: rawHex(strategyKey), manifest };
      } else {
        carried = { manifest_hash: manifestHash(enabled ?? MANIFEST) };
      }
      over = rest;
      const body = {
        version: 2,
        type: "strategy_registration",
        action,
        strategy: "SmaStrike-001",
        ...carried,
        nonce: registrations.toString(16).padStart(32, "0"),
        expires_at: new Date(clock.now.getTime() + 10 * 60_000)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z"),
        ...over,
      };
      const id = bodyHash(body);
      store.addRegistration(id, body, passkey.approve(id));
      return id;
    },
    statuses: (id) => store.statuses(id),
    waiting: async (id) => {
      await w.bot.idle();
      const digest = new RegExp(`^#\\d+ ${shortCode(id)}\\n待批准`);
      return store.statuses(id).length === 0 && telegram.sent().some((t) => digest.test(t));
    },
    held: async (id) => {
      await w.bot.idle();
      const first = new RegExp(`^#\\d+ ${shortCode(id)}\\n`);
      const sends = telegram.calls.filter((c) => c.method === "sendMessage");
      const confirmations = sends
        .map((c, i) => ({ c, messageId: i + 1 }))
        .filter(
          ({ c }) => c.params.reply_markup !== undefined && first.test(String(c.params.text)),
        );
      const last = confirmations.at(-1);
      const edited = telegram.edits().some((e) => e.messageId === last?.messageId);
      const venue = w.venue.calls.some((c) => c.includes(clientOrderId(id)));
      return (
        JSON.stringify(store.statuses(id)) === JSON.stringify(["accepted"]) &&
        last !== undefined &&
        !edited &&
        !venue
      );
    },
    untouched: async (id) => {
      await w.bot.idle();
      const code = shortCode(id);
      return (
        store.statuses(id).length === 0 &&
        !telegram.calls.some((c) => String(c.params.text).includes(code)) &&
        !w.venue.calls.some((c) => c.includes(clientOrderId(id)))
      );
    },
    tap: async (kind, id, from = HUMAN) => {
      // The button on the latest message for this id, as the bot made it; a hand-made one for
      // an id the bot gave no buttons (an item still waiting, for one).
      const label = kind === "undo" ? BUTTONS.undo : BUTTONS.now;
      const made = `${kind === "undo" ? "u" : "p"}:${Buffer.from(id, "hex").toString("base64url")}`;
      const shown = telegram.calls
        .filter((c) => c.method === "sendMessage")
        .flatMap((_, i) => telegram.buttons(i + 1))
        .filter((b) => b.text === label && b.callback_data === made);
      telegram.press(shown.at(-1)?.callback_data ?? made, from);
      await w.bot.poll();
    },
  };
  return w;
}
