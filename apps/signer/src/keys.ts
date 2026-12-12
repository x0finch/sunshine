// The signer's share of key intake: verify a human's passkey over the request, open the trade
// key, check its permissions with OKX, store it under the master key and start using it.
import type { KeyObject } from "node:crypto";
import { setup, transition } from "xstate";
import type { SnapshotFrom } from "xstate";
import { manifestHash, type Manifest } from "./contracts.ts";
import {
  checkRequestV2,
  fingerprint,
  openEnvelope,
  type Envelope,
  type KeyRequestV2Body,
} from "./intake.ts";
import type { OkxVenue, VenueBook } from "./okx.ts";
import { tradeKeyRefusal } from "./okx.ts";
import { verifyApproval, type PasskeyConfig } from "./passkey.ts";
import {
  isBindingRequest,
  isLibraryRequest,
  keyName,
  type Alerts,
  type KeyRequestStore,
  type StoredKeyRequest,
} from "./ports.ts";
import { HOLD, HoldClock, holding, tapped, type HoldEvent } from "./hold.ts";
import type { Change, VaultPut } from "./state/db.ts";
import type { DecisionFields, DecisionStatus, Env } from "./types.ts";
import { errors, validator } from "./schema.ts";
import { shortCode } from "./shortcode.ts";
import { DEFAULT_HOLD_MS } from "./signer.ts";
import type { Bot } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import * as zh from "./zh.ts";

export interface KeyIntakeDeps {
  store: KeyRequestStore;
  vault: Vault;
  venues: VenueBook;
  intakeKey: KeyObject;
  passkey: PasskeyConfig | null;
  /** The approved manifest of a strategy live by version 2: the only slots a v2 key may fill. */
  manifestOf?: (strategy: string) => Manifest | null;
  /** The environment a strategy is enabled for, or null when it is not live. */
  envOf?: (strategy: string) => Env | null;
  /**
   * The manifest last approved for each strategy, live or taken off, read before the signer
   * starts: at start a stored key is held to its strategy's `subaccount_uid` again.
   */
  approved?: () => Promise<Record<string, Manifest>>;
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
  /**
   * The signer's receipt chain: each decision's receipt, committed with what it records (the
   * stored key, the used mark). Without it, as in tests of intake alone, nothing is recorded.
   */
  record?: (fields: DecisionFields, also: Change) => Promise<void>;
  /** Why the signer acts on nothing, or null: then no key is decided either. */
  halted?: () => string | null;
  /**
   * Whether a strategy's slot was ever bound to a key of the key library (bindings.ts). Such a
   * slot never takes or uses a key of this version again: its binding replaced it.
   */
  everBound?: (strategy: string, slot: string) => boolean;
}

const isKeyRequestV2 = validator("key_request.v2");

export type KeyEvent =
  /** Its strategy's registration is stored and not applied yet: it waits instead of failing. */
  | { type: "WAIT_FOR_REGISTRATION" }
  /** That registration was applied, undone or refused: the request is verified now. */
  | { type: "REGISTRATION_SETTLED" }
  | { type: "VERIFIED" }
  | { type: "REFUSED"; reason: string }
  | HoldEvent
  /** Opened, checked with the venue and stored, or refused on the way. */
  | { type: "APPLIED"; message: string }
  | { type: "APPLY_FAILED"; message: string };

/** What the human reads of a key request: the message with the buttons and its edits. */
export type KeyNotice = "confirm" | "applied" | "undone" | "refused";

/**
 * One trade-key request at the signer. Pure, like the order machine: the runtime performs the
 * named effects. Nothing is opened, checked with the venue or stored before `applying`.
 */
export const keyMachine = setup({
  types: {
    events: {} as KeyEvent,
  },
  actions: {
    apply: () => {},
    markUsed: () => {},
    // The decision's receipt, in the same transaction as what it records.
    receipt: (_, _params: { status: DecisionStatus; detail?: string }) => {},
    alert: (_, _params: { message: string }) => {},
    notify: (_, _params: { kind: KeyNotice; detail?: string }) => {},
  },
}).createMachine({
  id: "key",
  initial: "received",
  states: {
    received: {
      on: {
        WAIT_FOR_REGISTRATION: "waitingForRegistration",
        VERIFIED: {
          target: "holding",
          actions: { type: "receipt", params: { status: "held" } },
        },
        REFUSED: {
          target: "refused",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "refused", detail: event.reason }),
            },
            {
              type: "notify",
              params: ({ event }) => ({ kind: "refused", detail: `refused: ${event.reason}` }),
            },
          ],
        },
      },
    },
    waitingForRegistration: {
      on: { REGISTRATION_SETTLED: "received" },
    },
    holding: holding({
      RELEASE: "applying",
      // Undone for good: marked used, so the same request can never be applied later.
      UNDO: {
        target: "undone",
        actions: [
          "markUsed",
          { type: "receipt", params: { status: "undone" } },
          { type: "notify", params: { kind: "undone" } },
        ],
      },
      EXPIRE: {
        target: "refused",
        actions: [
          { type: "receipt", params: { status: "refused", detail: "expired" } },
          { type: "notify", params: { kind: "refused", detail: "refused: expired" } },
          { type: "alert", params: { message: "refused: expired" } },
        ],
      },
    }),
    applying: {
      entry: "apply",
      on: {
        APPLIED: {
          target: "applied",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "applied", detail: event.message }),
            },
            {
              type: "notify",
              params: ({ event }) => ({ kind: "applied", detail: event.message }),
            },
          ],
        },
        // A key the venue check refuses is an alert as well as the edit.
        APPLY_FAILED: {
          target: "refused",
          actions: [
            {
              type: "receipt",
              params: ({ event }) => ({ status: "refused", detail: event.message }),
            },
            {
              type: "notify",
              params: ({ event }) => ({ kind: "refused", detail: event.message }),
            },
            { type: "alert", params: ({ event }) => ({ message: event.message }) },
          ],
        },
      },
    },
    applied: { type: "final" },
    undone: { type: "final" },
    refused: { type: "final" },
  },
});

type KeySnapshot = SnapshotFrom<typeof keyMachine>;

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const SLOT = /^[a-z][a-z0-9-]{0,31}$/;

/** The strategy and slot a request names, as its receipts name them; null when it names none. */
function aboutOf(r: StoredKeyRequest): { strategy: string; slot: string } | null {
  const strategy = (r.body as { strategy?: unknown } | null)?.strategy;
  if (typeof strategy !== "string" || !STRATEGY.test(strategy) || !SLOT.test(r.role)) return null;
  return { strategy, slot: r.role };
}

/**
 * The `subaccount_uid` each slot's key name answers to, by the manifests approved. A key name
 * no manifest gives, such as one stored by the retired version 1 under the subaccount alone,
 * has none: it is checked as before, and no item of the retired version can use it.
 */
/** The strategy whose slot each key name is. */
function ownersByKeyName(manifests: Manifest[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const m of manifests)
    for (const k of m.keys) owners.set(keyName(m.subaccount, k.slot), m.id);
  return owners;
}

/** Why a key of one environment may not fill a slot of a strategy enabled for the other. */
export function envRefusal(
  key: Env,
  strategy: Env | null,
  name: string | undefined,
): string | null {
  return strategy === null || key === strategy
    ? null
    : `the key is a ${key} key, ${name} trades ${strategy}`;
}

function uidsByKeyName(manifests: Manifest[]): Map<string, string> {
  const uids = new Map<string, string>();
  for (const m of manifests) {
    for (const k of m.keys) uids.set(keyName(m.subaccount, k.slot), m.subaccount_uid);
  }
  return uids;
}

/** The key names of slots a binding of the key library took over: never used from the vault. */
function boundNames(
  manifests: Manifest[],
  everBound: ((strategy: string, slot: string) => boolean) | undefined,
): Set<string> {
  const names = new Set<string>();
  for (const m of manifests) {
    for (const k of m.keys) {
      if (everBound?.(m.id, k.slot) === true) names.add(keyName(m.subaccount, k.slot));
    }
  }
  return names;
}

/** A request names its version; version 1 is retired. */
const isV2 = (r: StoredKeyRequest) => (r.body as { version?: unknown } | null)?.version === 2;

export class KeyIntake {
  private readonly deps: KeyIntakeDeps;
  /**
   * Where each request in the item store is. In memory only: the request stays in the item
   * store until it is settled, so a restart verifies it again and holds it in full.
   */
  private readonly machines = new Map<string, KeySnapshot>();
  private readonly clock: HoldClock;
  // Unsettled version 2 requests: id -> strategy/slot.
  private readonly pending = new Map<string, string>();
  // A key opened and checked with the venue, to store with the receipt that says so.
  private readonly ready = new Map<string, { put: VaultPut; name: string; venue: OkxVenue }>();

  constructor(deps: KeyIntakeDeps) {
    this.deps = deps;
    this.clock = new HoldClock(
      () => deps.now().getTime(),
      () => deps.holdMs ?? DEFAULT_HOLD_MS,
    );
  }

  /**
   * Re-check every stored key with OKX before trading with it again. A key is stored under its
   * key name: subaccount and slot. One stored by version 1 under the subaccount alone is
   * checked too, but no item of the retired version can use it.
   */
  async start(): Promise<void> {
    // Before the signer resumes: an item that waited for a key entered before the restart
    // waits again, instead of being refused for want of it.
    await this.readPending();
    const { vault, venues, alerts } = this.deps;
    const manifests = Object.values((await this.deps.approved?.()) ?? {});
    const uids = uidsByKeyName(manifests);
    const owners = ownersByKeyName(manifests);
    const bound = boundNames(manifests, this.deps.everBound);
    for (const [name, fp] of Object.entries(await vault.fingerprints())) {
      if (bound.has(name)) continue;
      const key = await vault.get(name);
      if (key === null) continue;
      const { venue, answer } = await venues.detect(key);
      const owner = owners.get(name);
      const refusal =
        tradeKeyRefusal(answer.kind === "config" ? answer.config : null, uids.get(name)) ??
        envRefusal(
          venue.env,
          owner === undefined ? null : (this.deps.envOf?.(owner) ?? null),
          owner,
        );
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
    const requests = await this.readPending();
    if (this.deps.halted?.() != null) return;
    const taps = this.deps.telegram?.takeTaps((id) => this.clock.holds(id)) ?? [];
    for (const tap of taps) {
      const r = requests.find((x) => x.id === tap.id);
      if (r === undefined || !this.clock.holds(r.id)) continue;
      const bot = this.deps.telegram;
      if (tapped(tap) === "NOW") {
        bot?.answer(tap.callbackId, zh.TAP.applying);
        await this.release(r);
      } else {
        bot?.answer(tap.callbackId, zh.TAP.undone);
        await this.step(r, { type: "UNDO" });
      }
    }
    for (const r of await this.deps.store.keyRequests()) {
      // Key library adds, removes and bindings share the table; library.ts and bindings.ts
      // decide them.
      if (isLibraryRequest(r) || isBindingRequest(r)) continue;
      const state = this.stateOf(r);
      if (state.matches("received") || state.matches("waitingForRegistration")) {
        if (await this.waitsForRegistration(r)) {
          if (state.matches("received")) await this.step(r, { type: "WAIT_FOR_REGISTRATION" });
          continue;
        }
        if (state.matches("waitingForRegistration")) {
          await this.step(r, { type: "REGISTRATION_SETTLED" });
        }
        // Verified first; nothing is opened, checked with the venue or stored during the hold.
        const refusal = await this.verify(r);
        await this.step(
          r,
          refusal === null ? { type: "VERIFIED" } : { type: "REFUSED", reason: refusal },
        );
      }
      if (this.stateOf(r).matches(HOLD) && this.clock.ended(r.id)) await this.release(r);
    }
  }

  /** The hold ended or place now was tapped: applied, unless it expired meanwhile. */
  private async release(r: StoredKeyRequest): Promise<void> {
    const expires = Date.parse((r.body as KeyRequestV2Body).expires_at);
    const expired = expires <= this.deps.now().getTime();
    await this.step(r, { type: expired ? "EXPIRE" : "RELEASE" });
  }

  /** The requests in the item store, each unsettled one noted under its strategy and slot. */
  private async readPending(): Promise<StoredKeyRequest[]> {
    const requests = await this.deps.store.keyRequests();
    this.pending.clear();
    for (const r of requests) {
      const strategy = (r.body as { strategy?: unknown } | null)?.strategy;
      if (isV2(r) && typeof strategy === "string") this.pending.set(r.id, `${strategy}/${r.role}`);
    }
    return requests;
  }

  private stateOf(r: StoredKeyRequest): KeySnapshot {
    return this.machines.get(r.id) ?? keyMachine.resolveState({ value: "received" });
  }

  /** One transition of the request's machine, then its effects, in order. */
  private async step(r: StoredKeyRequest, event: KeyEvent): Promise<void> {
    const [next, actions] = transition(keyMachine, this.stateOf(r), event);
    this.clock.follow(r.id, next.matches(HOLD));
    // Taken as the request's state only once what it records is committed.
    await this.commit(r, next, actions);
    this.machines.set(r.id, next);
    if (next.status === "done") {
      this.machines.delete(r.id);
      this.pending.delete(r.id);
      // Handled either way: a refused request is not retried, the human submits a new one.
      await this.deps.store.deleteKeyRequest(r.pos);
    }
    const code = shortCode(r.id);
    const bot = this.deps.telegram;
    for (const action of actions) {
      const params = action.params as { message?: string; kind?: KeyNotice; detail?: string };
      switch (action.type) {
        case "notify":
          if (params.kind === "confirm") {
            bot?.confirm(
              r.id,
              zh.keyConfirm(code, r.body as KeyRequestV2Body, this.clock.seconds, r.role),
              zh.REQUEST_BUTTONS,
            );
          } else if (params.kind === "undone") {
            this.settle(r, "undone in Telegram", zh.requestOutcome(code, "undone"));
          } else if (params.kind === "applied" || params.kind === "refused") {
            const detail = params.detail ?? "";
            // Refused before its hold, it has no message to edit: an alert says it.
            const held = event.type !== "REFUSED";
            this.settle(r, detail, held ? zh.requestOutcome(code, params.kind, detail) : undefined);
          }
          break;
        case "apply": {
          const result = await this.handle(r);
          await this.step(r, {
            type: result.ok ? "APPLIED" : "APPLY_FAILED",
            message: result.message,
          });
          break;
        }
        case "alert":
          // Without a bot, settling already alerted.
          if (bot != null)
            this.deps.alerts.alert(`key request ${r.id.slice(0, 12)}: ${params.message}`);
          break;
      }
    }
  }

  /**
   * What a step records, in one transaction: its receipt, the key stored or the request marked
   * used. Only then is a stored key used for orders.
   */
  private async commit(
    r: StoredKeyRequest,
    next: KeySnapshot,
    actions: readonly { type: string; params?: unknown }[],
  ): Promise<void> {
    const expiresAt = (r.body as KeyRequestV2Body).expires_at;
    const ready = next.matches("applied") ? this.ready.get(r.id) : undefined;
    this.ready.delete(r.id);
    const vault: NonNullable<Change["vault"]> = {};
    if (actions.some((a) => a.type === "markUsed")) vault.used = [{ request: r.id, expiresAt }];
    if (ready !== undefined) vault.put = [ready.put];
    const receipt = actions.find((a) => a.type === "receipt");
    const about = aboutOf(r);
    if (this.deps.record !== undefined && receipt !== undefined && about !== null) {
      const p = receipt.params as { status: DecisionStatus; detail?: string };
      const ends = this.clock.ends(r.id);
      await this.deps.record(
        {
          status: p.status,
          key_request: r.id,
          ...about,
          ...(p.detail === undefined ? {} : { detail: p.detail }),
          ...(p.status === "held" && ends !== undefined
            ? { hold_ends: new Date(ends).toISOString().replace(/\.\d{3}Z$/, "Z") }
            : {}),
        },
        vault.put !== undefined || vault.used !== undefined ? { vault } : {},
      );
    } else {
      if (vault.used !== undefined) await this.deps.vault.markUsed(r.id, expiresAt);
      if (ready !== undefined) await this.deps.vault.store(ready.put);
    }
    if (ready !== undefined) this.deps.venues.set(ready.name, ready.venue);
  }

  private async waitsForRegistration(r: StoredKeyRequest): Promise<boolean> {
    if (!isV2(r) || this.deps.registering === undefined) return false;
    const strategy = (r.body as { strategy?: unknown }).strategy;
    return typeof strategy === "string" && (await this.deps.registering(strategy));
  }

  /** Whether a request with this id is in its hold here; its taps belong to key intake. */
  holds(id: string): boolean {
    return this.clock.holds(id);
  }

  /** The edit of the message with the buttons, or an alert when there is none. */
  private settle(r: StoredKeyRequest, outcome: string, settled?: string): void {
    const bot = this.deps.telegram;
    if (bot != null && settled !== undefined && bot.confirmed(r.id)) bot.settle(r.id, settled);
    else this.deps.alerts.alert(`key request ${r.id.slice(0, 12)}: ${outcome}`);
  }

  /** Every check that needs no decryption and no venue: why the request is refused, or null. */
  private async verify(r: StoredKeyRequest): Promise<string | null> {
    const { vault, passkey } = this.deps;
    if (!isV2(r)) return "version 1 is retired: a key fills a trade slot of a manifest";
    const refusal = this.verifyV2(r);
    if (refusal !== null) return refusal;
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
    if (this.deps.everBound?.(body.strategy, r.role) === true) {
      return `slot ${r.role} is bound to the key library: bind a library key to it instead`;
    }
    const check = checkRequestV2(r.id, body, slot, r.envelope as Envelope, this.deps.now());
    return check.ok ? null : check.reason;
  }

  /** Checks again, then opens the key, asks the venue and stores it, exactly as before the hold. */
  private async handle(r: StoredKeyRequest): Promise<{ ok: boolean; message: string }> {
    const refusal = await this.verify(r);
    if (refusal !== null) return { ok: false, message: `refused: ${refusal}` };
    const { vault, venues } = this.deps;
    const body = r.body as KeyRequestV2Body;
    const name = keyName(body.subaccount, r.role);
    let key;
    try {
      key = openEnvelope(r.envelope as Envelope, this.deps.intakeKey, "signer");
    } catch {
      return { ok: false, message: "refused: envelope did not open" };
    }
    const fp = fingerprint(key.apiKey);
    const { venue, answer } = await venues.detect(key);
    // The manifest was found by verify() just above; its uid binds the key to the subaccount.
    const uid = this.deps.manifestOf?.(body.strategy)?.subaccount_uid ?? "";
    const venueRefusal =
      tradeKeyRefusal(answer.kind === "config" ? answer.config : null, uid) ??
      envRefusal(venue.env, this.deps.envOf?.(body.strategy) ?? null, body.strategy);
    if (venueRefusal !== null)
      return { ok: false, message: `trade key ${fp} refused: ${venueRefusal}` };
    this.ready.set(r.id, { put: vault.sealed(name, key, r.id, body.expires_at), name, venue });
    return { ok: true, message: `trade key ${fp} stored and enabled for ${name}` };
  }
}
