// The signer and the outside world it meets, for behaviour tests: an item store the engine
// writes to, a venue, a clock and the human's passkey. Only the venue and the clock are fakes;
// the signer's own database is PostgreSQL (PGlite).
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { seal } from "../../src/codec.ts";
import { Signer } from "../../src/signer.ts";
import type { SignerDeps } from "../../src/signer.ts";
import type { StateDb } from "../../src/state/db.ts";
import type { ItemBody, Order } from "../../src/types.ts";
import { FakeVenue, MemoryStore } from "./fakes.ts";
import { softPasskey } from "./passkey.ts";
import { freshStateDb } from "./state.ts";

export const INSTRUMENT = "BTC-USD-261218-92000-P";
export const strategyKey = generateKeyPairSync("ed25519").privateKey;
export const receiptKey = generateKeyPairSync("ed25519").privateKey;
export const passkey = softPasskey();

export interface World {
  store: MemoryStore;
  venue: FakeVenue;
  db: StateDb;
  alerts: string[];
  clock: { now: Date };
  /** A signer process on this world; call again to restart it. */
  signer(over?: Partial<SignerDeps>): Signer;
  submit(action: ItemBody["action"], over?: Partial<ItemBody>, key?: KeyObject): string;
  open(over?: Partial<Order>): string;
  approve(id: string): void;
  /** Every receipt status for one item, in order. */
  statuses(id: string): string[];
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
  const alerts: string[] = [];
  const clock = { now: new Date("2026-12-08T09:00:00Z") };
  let nonce = 0;
  const w: World = {
    store,
    venue,
    db: await freshStateDb(),
    alerts,
    clock,
    signer: (over = {}) =>
      new Signer({
        store,
        venue,
        db: w.db,
        alerts: { alert: (m) => alerts.push(m) },
        receiptKey,
        env: "preview",
        strategies: new Map([
          ["SmaStrike-001", { publicKey: createPublicKey(strategyKey), subaccount: "sma" }],
        ]),
        passkey: passkey.config,
        rules: { instruments: ["BTC-USD-"], maxSize: "20", priceBand: 0.2 },
        now: () => clock.now,
        ...over,
      }),
    submit: (action, over = {}, key = strategyKey) => {
      const body: ItemBody = {
        version: 1,
        type: "item",
        strategy: "SmaStrike-001",
        nonce: over.nonce ?? nonce,
        expires_at: "2026-12-08T09:30:00Z",
        env: "preview",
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
    statuses: (id) => store.statuses(id),
  };
  return w;
}
