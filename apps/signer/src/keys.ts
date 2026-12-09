// The signer's share of key intake: verify a human's passkey over the request, open the trade
// key, check its permissions with OKX, store it under the master key and start using it.
import type { KeyObject } from "node:crypto";
import { manifestHash, type Manifest } from "./contracts.ts";
import {
  checkRequest,
  checkRequestV2,
  fingerprint,
  openEnvelope,
  type Envelope,
  type KeyRequestBody,
  type KeyRequestV2Body,
} from "./intake.ts";
import type { OkxVenue, VenueBook } from "./okx.ts";
import { tradeKeyRefusal } from "./okx.ts";
import { verifyApproval, type PasskeyConfig } from "./passkey.ts";
import { keyName, type Alerts, type KeyRequestStore, type StoredKeyRequest } from "./ports.ts";
import { errors, isKeyRequest, validator } from "./schema.ts";
import { shortCode } from "./shortcode.ts";
import { DEFAULT_HOLD_MS } from "./signer.ts";
import type { Bot, Tap } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import * as zh from "./zh.ts";

export interface KeyIntakeDeps {
  store: KeyRequestStore;
  vault: Vault;
  venues: VenueBook;
  intakeKey: KeyObject;
  passkey: PasskeyConfig;
  /** A registered strategy's subaccount; a key for one not yet live is kept by subaccount. */
  subaccountOf: (strategy: string) => string | undefined;
  /** The approved manifest of a strategy live by version 2: the only slots a v2 key may fill. */
  manifestOf?: (strategy: string) => Manifest | null;
  /**
   * Whether a registration of the strategy is stored but not yet applied (in its hold, or
   * behind one). A version 2 key request for it waits for that instead of being refused, so a
   * human may enter the keys right after approving the manifest.
   */
  registering?: (strategy: string) => Promise<boolean>;
  alerts: Alerts;
  now: () => Date;
  /** The signer's bot: the confirmation with the two buttons, edited to the outcome. */
  telegram?: Bot | null;
  /** The same hold as an approved item's (`approval_hold_seconds`). */
  holdMs?: number;
}

const isKeyRequestV2 = validator("key_request.v2");

/** A request names a version; anything else is read as version 1 and refused by its schema. */
const isV2 = (r: StoredKeyRequest) => (r.body as { version?: unknown } | null)?.version === 2;

export class KeyIntake {
  private readonly deps: KeyIntakeDeps;
  /**
   * Requests verified and in their hold, by id. In memory only: the request stays in the item
   * store until it is applied or undone, so a restart verifies it again and holds it in full.
   */
  private readonly held = new Map<string, number>();
  // Unsettled version 2 requests: id -> strategy/slot.
  private readonly pending = new Map<string, string>();

  constructor(deps: KeyIntakeDeps) {
    this.deps = deps;
  }

  /**
   * Re-check every stored key with OKX before trading with it again. A key is stored under its
   * key name: the subaccount (version 1) or subaccount and slot (version 2).
   */
  async start(): Promise<void> {
    const { vault, venues, alerts } = this.deps;
    for (const [name, fp] of Object.entries(await vault.fingerprints())) {
      const key = await vault.get(name);
      if (key === null) continue;
      const venue = venues.venueFor(key);
      const refusal = tradeKeyRefusal(await venue.accountConfig());
      if (refusal !== null) {
        alerts.alert(`trade key ${fp} for ${name} not enabled: ${refusal}`);
        continue;
      }
      venues.set(name, venue);
    }
  }

  /**
   * Whether a version 2 trade key for this strategy and slot was entered and is not settled
   * yet: waiting for its manifest's registration, or in its hold. Orders for the slot wait.
   */
  pendingFor(strategy: string, slot: string): boolean {
    return [...this.pending.values()].includes(`${strategy}/${slot}`);
  }

  async tick(): Promise<void> {
    const requests = await this.deps.store.keyRequests();
    this.pending.clear();
    for (const r of requests) {
      const strategy = (r.body as { strategy?: unknown } | null)?.strategy;
      if (isV2(r) && typeof strategy === "string") this.pending.set(r.id, `${strategy}/${r.role}`);
    }
    const taps = this.deps.telegram?.takeTaps((id) => this.held.has(id)) ?? [];
    for (const tap of taps) {
      const r = requests.find((x) => x.id === tap.id);
      if (r !== undefined && this.held.has(r.id)) await this.tap(r, tap);
    }
    const now = this.deps.now().getTime();
    for (const r of await this.deps.store.keyRequests()) {
      if (!this.held.has(r.id)) {
        if (await this.waitsForRegistration(r)) continue;
        // Verified first; nothing is opened, checked with the venue or stored during the hold.
        const refusal = await this.verify(r);
        if (refusal !== null) {
          await this.done(r, `refused: ${refusal}`);
          continue;
        }
        this.held.set(r.id, now + (this.deps.holdMs ?? DEFAULT_HOLD_MS));
        this.deps.telegram?.confirm(
          r.id,
          zh.keyConfirm(
            shortCode(r.id),
            r.body as KeyRequestBody,
            this.holdSeconds,
            isV2(r) ? r.role : undefined,
          ),
          zh.REQUEST_BUTTONS,
        );
      }
      if (now >= (this.held.get(r.id) ?? Infinity)) await this.apply(r);
    }
  }

  private async waitsForRegistration(r: StoredKeyRequest): Promise<boolean> {
    if (!isV2(r) || this.deps.registering === undefined) return false;
    const strategy = (r.body as { strategy?: unknown }).strategy;
    return typeof strategy === "string" && (await this.deps.registering(strategy));
  }

  /** Whether a request with this id is in its hold here; its taps belong to key intake. */
  holds(id: string): boolean {
    return this.held.has(id);
  }

  private get holdSeconds(): number {
    return (this.deps.holdMs ?? DEFAULT_HOLD_MS) / 1000;
  }

  private async tap(r: StoredKeyRequest, tap: Tap): Promise<void> {
    const bot = this.deps.telegram;
    if (tap.kind === "now") {
      bot?.answer(tap.callbackId, zh.TAP.applying);
      await this.apply(r);
      return;
    }
    // Undone for good: marked used, so the same request can never be applied later.
    await this.deps.vault.markUsed(r.id, (r.body as KeyRequestBody).expires_at);
    bot?.answer(tap.callbackId, zh.TAP.undone);
    await this.done(r, "undone in Telegram", zh.requestOutcome(shortCode(r.id), "undone"));
  }

  private async apply(r: StoredKeyRequest): Promise<void> {
    const result = await this.handle(r);
    const code = shortCode(r.id);
    await this.done(
      r,
      result.message,
      result.ok
        ? zh.requestOutcome(code, "applied", result.message)
        : zh.requestOutcome(code, "refused", result.message),
    );
    // A key the venue check refuses is an alert as well as the edit.
    if (!result.ok && this.deps.telegram != null) {
      this.deps.alerts.alert(`key request ${r.id.slice(0, 12)}: ${result.message}`);
    }
  }

  /** Handled either way: a refused request is not retried, the human submits a new one. */
  private async done(r: StoredKeyRequest, outcome: string, settled?: string): Promise<void> {
    this.held.delete(r.id);
    this.pending.delete(r.id);
    await this.deps.store.deleteKeyRequest(r.pos);
    const bot = this.deps.telegram;
    if (bot != null && settled !== undefined && bot.confirmed(r.id)) bot.settle(r.id, settled);
    else this.deps.alerts.alert(`key request ${r.id.slice(0, 12)}: ${outcome}`);
  }

  /** Every check that needs no decryption and no venue: why the request is refused, or null. */
  private async verify(r: StoredKeyRequest): Promise<string | null> {
    const { vault, passkey, subaccountOf, now } = this.deps;
    if (isV2(r)) {
      const refusal = this.verifyV2(r);
      if (refusal !== null) return refusal;
      if (await vault.used(r.id)) return "request already used";
      if (!(await verifyApproval(r.id, r.assertion, passkey))) return "passkey did not verify";
      return null;
    }
    if (r.role !== "trade") return "not a trade key";
    const record = { id: r.id, body: r.body, envelopes: { trade: r.envelope } };
    if (!isKeyRequest(record)) return errors(isKeyRequest);
    const body = r.body as KeyRequestBody;
    const registered = subaccountOf(body.strategy);
    if (registered !== undefined && registered !== body.subaccount) {
      return `${body.subaccount} is not ${body.strategy}'s registered subaccount`;
    }
    const check = checkRequest(r.id, body, "trade", r.envelope as Envelope, now());
    if (!check.ok) return check.reason;
    if (await vault.used(r.id)) return "request already used";
    if (!(await verifyApproval(r.id, r.assertion, passkey))) return "passkey did not verify";
    return null;
  }

  /**
   * A version 2 request carries one slot per row (`role`): it must be a trade slot of the
   * manifest that is live here, named by that manifest's hash, in its subaccount.
   */
  private verifyV2(r: StoredKeyRequest): string | null {
    const record = { id: r.id, body: r.body, envelopes: { [r.role]: r.envelope } };
    if (!isKeyRequestV2(record)) return errors(isKeyRequestV2);
    const body = r.body as KeyRequestV2Body;
    const manifest = this.deps.manifestOf?.(body.strategy) ?? null;
    if (manifest === null) return `${body.strategy} has no approved manifest here`;
    if (manifestHash(manifest) !== body.manifest) {
      return "names a manifest that is not the approved one";
    }
    if (body.subaccount !== manifest.subaccount) {
      return `${body.subaccount} is not the manifest's subaccount ${manifest.subaccount}`;
    }
    const slot = manifest.keys.find((k) => k.slot === r.role);
    if (slot === undefined) return `slot ${r.role} is not in the approved manifest`;
    if (slot.permission !== "trade") return `slot ${r.role} is not a trade slot`;
    const check = checkRequestV2(r.id, body, slot, r.envelope as Envelope, this.deps.now());
    return check.ok ? null : check.reason;
  }

  /** Checks again, then opens the key, asks the venue and stores it, exactly as before the hold. */
  private async handle(r: StoredKeyRequest): Promise<{ ok: boolean; message: string }> {
    const refusal = await this.verify(r);
    if (refusal !== null) return { ok: false, message: `refused: ${refusal}` };
    const { vault, venues } = this.deps;
    const body = r.body as KeyRequestBody | KeyRequestV2Body;
    const name = isV2(r) ? keyName(body.subaccount, r.role) : body.subaccount;
    let key;
    try {
      key = openEnvelope(r.envelope as Envelope, this.deps.intakeKey, "signer");
    } catch {
      return { ok: false, message: "refused: envelope did not open" };
    }
    const fp = fingerprint(key.apiKey);
    const venue: OkxVenue = venues.venueFor(key);
    const venueRefusal = tradeKeyRefusal(await venue.accountConfig());
    if (venueRefusal !== null)
      return { ok: false, message: `trade key ${fp} refused: ${venueRefusal}` };
    await vault.put(name, key, r.id, body.expires_at);
    venues.set(name, venue);
    return { ok: true, message: `trade key ${fp} stored and enabled for ${name}` };
  }
}
