// The signer's share of key intake: verify a human's passkey over the request, open the trade
// key, check its permissions with OKX, store it under the master key and start using it.
import type { KeyObject } from "node:crypto";
import {
  checkRequest,
  fingerprint,
  openEnvelope,
  type Envelope,
  type KeyRequestBody,
} from "./intake.ts";
import type { OkxVenue, VenueBook } from "./okx.ts";
import { tradeKeyRefusal } from "./okx.ts";
import { verifyApproval, type PasskeyConfig } from "./passkey.ts";
import type { Alerts, KeyRequestStore, StoredKeyRequest } from "./ports.ts";
import { errors, isKeyRequest } from "./schema.ts";
import type { Vault } from "./vault.ts";

export interface KeyIntakeDeps {
  store: KeyRequestStore;
  vault: Vault;
  venues: VenueBook;
  intakeKey: KeyObject;
  passkey: PasskeyConfig;
  /** A registered strategy's subaccount; a key for one not yet live is kept by subaccount. */
  subaccountOf: (strategy: string) => string | undefined;
  alerts: Alerts;
  now: () => Date;
}

export class KeyIntake {
  private readonly deps: KeyIntakeDeps;

  constructor(deps: KeyIntakeDeps) {
    this.deps = deps;
  }

  /** Re-check every stored key with OKX before trading with it again. */
  async start(): Promise<void> {
    const { vault, venues, alerts } = this.deps;
    for (const [subaccount, fp] of Object.entries(await vault.fingerprints())) {
      const key = await vault.get(subaccount);
      if (key === null) continue;
      const venue = venues.venueFor(key);
      const refusal = tradeKeyRefusal(await venue.accountConfig());
      if (refusal !== null) {
        alerts.alert(`trade key ${fp} for ${subaccount} not enabled: ${refusal}`);
        continue;
      }
      venues.set(subaccount, venue);
    }
  }

  async tick(): Promise<void> {
    for (const r of await this.deps.store.keyRequests()) {
      const outcome = await this.handle(r);
      // Handled either way: a refused request is not retried, the human submits a new one.
      await this.deps.store.deleteKeyRequest(r.pos);
      this.deps.alerts.alert(`key request ${r.id.slice(0, 12)}: ${outcome}`);
    }
  }

  private async handle(r: StoredKeyRequest): Promise<string> {
    const { vault, venues, passkey, subaccountOf, now } = this.deps;
    if (r.role !== "trade") return "refused: not a trade key";
    const record = { id: r.id, body: r.body, envelopes: { trade: r.envelope } };
    if (!isKeyRequest(record)) return `refused: ${errors(isKeyRequest)}`;
    const body = r.body as KeyRequestBody;
    const envelope = r.envelope as Envelope;
    const registered = subaccountOf(body.strategy);
    if (registered !== undefined && registered !== body.subaccount) {
      return `refused: ${body.subaccount} is not ${body.strategy}'s registered subaccount`;
    }
    const check = checkRequest(r.id, body, "trade", envelope, now());
    if (!check.ok) return `refused: ${check.reason}`;
    if (await vault.used(r.id)) return "refused: request already used";
    if (!(await verifyApproval(r.id, r.assertion, passkey)))
      return "refused: passkey did not verify";
    let key;
    try {
      key = openEnvelope(envelope, this.deps.intakeKey, "signer");
    } catch {
      return "refused: envelope did not open";
    }
    const fp = fingerprint(key.apiKey);
    const venue: OkxVenue = venues.venueFor(key);
    const refusal = tradeKeyRefusal(await venue.accountConfig());
    if (refusal !== null) return `trade key ${fp} refused: ${refusal}`;
    await vault.put(body.subaccount, key, r.id, body.expires_at);
    venues.set(body.subaccount, venue);
    return `trade key ${fp} stored and enabled for ${body.subaccount}`;
  }
}
