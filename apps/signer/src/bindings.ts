// The signer's key bindings (contracts/README.md, "Key library"): a human's passkey-signed
// decision that a trade slot of a strategy's approved manifest uses a key of the library. A
// binding is held like a trade key request (Telegram, short code, undo), and only after the
// hold does the slot's orders go out with the library key. Bindings end when their key is
// removed, when the approved manifest drops the slot, or when a re-check finds the venue no
// longer allows the key; each end is an `undone` receipt and the slot waits for a new binding.
//
// An ended binding's key places nothing more, but while an order it may have placed is at the
// venue it still queries and cancels it: taking that away would leave the order unmanaged.
//
// A slot that was ever bound never uses a key stored by key request version 2 again: the
// binding replaced it, and an ended binding leaves the slot without a key.
import { transition } from "xstate";
import type { SnapshotFrom } from "xstate";
import {
  bindingManifestProblem,
  keyBindingProblems,
  type KeyBindingBody,
  type LibraryStatus,
  type Manifest,
} from "./contracts.ts";
import { HOLD, HoldClock, tapped } from "./hold.ts";
import type { ApiKey } from "./intake.ts";
import { keyMachine, type KeyEvent, type KeyNotice } from "./keys.ts";
import { entryStatus, reportedOf } from "./library.ts";
import {
  accountRefusal,
  DEAD_KEY_CODES,
  libraryKeyRefusal,
  type KeyConfig,
  type OkxVenue,
  type VenueBook,
} from "./okx.ts";
import { verifyApproval, type PasskeyConfig } from "./passkey.ts";
import {
  isBindingRequest,
  keyName,
  type Alerts,
  type KeyRequestStore,
  type LibraryStatusStore,
  type StoredKeyRequest,
} from "./ports.ts";
import { MAX_LIFETIME_MS } from "./registration.ts";
import { shortCode } from "./shortcode.ts";
import { DEFAULT_HOLD_MS } from "./signer.ts";
import type { BindingRow, Change, LibraryEntry, StateDb } from "./state/db.ts";
import type { Bot } from "./telegram.ts";
import type { DecisionFields, DecisionStatus, Env } from "./types.ts";
import { masterKey, openLibraryKey } from "./vault.ts";
import * as zh from "./zh.ts";

/** How often every library key is asked about again; the design's default, an hour. */
export const DEFAULT_RECHECK_MS = 60 * 60 * 1000;
/**
 * After a start at which OKX did not answer about a bound key, it is asked again this soon,
 * then twice as long each time, up to the re-check interval.
 */
export const START_RETRY_MS = 30 * 1000;

/**
 * The environment a library key last answered in. Keys checked before 2026-12-12 carry none:
 * the whole signer was demo then, so every one of them answered on demo.
 */
export function envOfEntry(entry: LibraryEntry): Env {
  const env = (entry.reported as { env?: unknown } | null)?.env;
  return env === "live" ? "live" : "demo";
}

export interface KeyBindingsDeps {
  /** The environment a strategy is enabled for, or null when it is not live. */
  envOf(strategy: string): Env | null;
  /** The signer's key requests (bindings share the table) and its status table. */
  store: KeyRequestStore & LibraryStatusStore;
  /** The signer's own database: the library keys, the bindings and the used request ids. */
  db: StateDb;
  /** SIGNER_MASTER_KEY, hex. */
  masterKey: string;
  /** Where a bound key is put in use for its slot, keyed `subaccount/slot` as before. */
  venues: VenueBook;
  passkey: PasskeyConfig | null;
  /** The configured egress IPs; null when none is, and then no bound key is put in use. */
  egressIps: readonly string[] | null;
  /** The approved manifest of a strategy that is live here, or null: only these are bound. */
  liveManifest: (strategy: string) => Manifest | null;
  /** The manifest last approved for each strategy, live or taken off. */
  approved: () => Promise<Record<string, Manifest>>;
  /** Whether a registration of the strategy is stored but not applied yet. */
  registering?: (strategy: string) => Promise<boolean>;
  /**
   * How many orders of the strategy (of one slot, if named) are at the venue or may be
   * (Signer.ordersAtVenue). Known only once the signer has started.
   */
  ordersAtVenue: (strategy: string, slot?: string) => number;
  /** One receipt per slot, committed in one transaction with what they record. */
  record: (fields: DecisionFields[], also: Change) => Promise<void>;
  alerts: Alerts;
  now: () => Date;
  telegram?: Bot | null;
  holdMs?: number;
  /** How often every held key is asked about again; DEFAULT_RECHECK_MS if absent. */
  recheckMs?: number;
  /** Why the signer acts on nothing, or null: then nothing is bound, ended or re-checked. */
  halted?: () => string | null;
}

type Snapshot = SnapshotFrom<typeof keyMachine>;
type Bound = NonNullable<LibraryStatus["bound"]>;

/** One binding as the item store holds it: a row per slot, all with the binding's id. */
interface Group {
  id: string;
  rows: StoredKeyRequest[];
}

/** A binding whose checks passed: the trade slots it names here, each with its library key. */
interface Verified {
  manifest: Manifest;
  slots: { slot: string; entry: LibraryEntry }[];
}

type Verdict = { ok: true; v: Verified } | { ok: false; reason: string; signed: boolean };

/** What OKX's answer about a key means for the slot it fills. */
type Judged =
  | { kind: "fits"; config: KeyConfig }
  /** OKX did not answer: nothing changes. */
  | { kind: "none"; reason: string }
  /** The signer cannot check it (no egress IPs): out of use, not the key's fault. */
  | { kind: "unchecked"; reason: string }
  /** A definite answer that the key may not fill the slot; `config` when OKX gave one. */
  | { kind: "refused"; reason: string; config: KeyConfig | null };

/** A key that only queries and cancels the orders its slot may still have at the venue. */
interface Kept {
  strategy: string;
  slot: string;
  keyId: string;
}

/** A bound key OKX did not answer about at the start, asked again at `at`. */
interface Retry {
  strategy: string;
  slot: string;
  keyId: string;
  at: number;
  delay: number;
}

/** What applying a binding writes, ready once every key passed the venue's check again. */
interface Ready {
  rows: BindingRow[];
  entries: LibraryEntry[];
  venues: { name: string; venue: OkxVenue; strategy: string; slot: string; keyId: string }[];
  /** Keys that filled these slots before and fill none now. */
  replaced: string[];
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const SLOT = /^[a-z][a-z0-9-]{0,31}$/;
const NO_ANSWER = "OKX did not answer the key check";
const DEAD_REASONS = new Set(DEAD_KEY_CODES.values());
const fp = (keyId: string) => keyId.slice(0, 12);
const slotKey = (strategy: string, slot: string) => `${strategy}/${slot}`;

export class KeyBindings {
  private readonly deps: KeyBindingsDeps;
  private readonly master: Buffer;
  private readonly clock: HoldClock;
  /** Every binding, ended ones included, by `strategy/slot`; as committed. */
  private readonly book = new Map<string, BindingRow>();
  /** Where each binding in the item store is; in memory, as for key requests. */
  private readonly machines = new Map<string, Snapshot>();
  /** What each binding not settled yet names: `strategy/slot`. Its slots' items wait. */
  private pending = new Map<string, string[]>();
  /** The trade slots a verified binding names, for its receipts. */
  private readonly about = new Map<string, { strategy: string; slots: string[] }>();
  private readonly ready = new Map<string, Ready>();
  /** Whether a refusal of the binding came after its passkey verified: it is used up. */
  private readonly signed = new Set<string>();
  private lastRecheck: number | null = null;
  /** Keys the last re-check got no answer for: alerted once until the venue answers again. */
  private readonly unanswered = new Set<string>();
  /** Cancel-and-query-only keys by venue name, dropped once their slot has no order out. */
  private readonly kept = new Map<string, Kept>();
  /**
   * Keys a dead-key swap replaced while their orders were out, by venue name: kept beside the
   * key in use (VenueBook.setBeside) until the slot has no order. Recorded on the binding
   * (`besideKey`), so a restart keeps the rule that the new key's "absent" alone does not count.
   */
  private readonly besides = new Map<string, Kept>();
  /**
   * The venue name each binding in force put its key in use under, by `strategy/slot`: a new
   * manifest may rename the subaccount, and the key must not stay in use under the old name.
   */
  private readonly usedAs = new Map<string, string>();
  /** Bound keys the start got no answer for, by `strategy/slot`. */
  private readonly retries = new Map<string, Retry>();
  /** Definite refusals found at the start, recorded at the first tick (receipts need the
   * signer started), by `strategy/slot`. */
  private readonly refusedAtStart = new Map<string, { reason: string; entry: LibraryEntry }>();
  /** Whether the signer's orders are loaded, so ordersAtVenue can be trusted. */
  private ordersKnown = false;

  constructor(deps: KeyBindingsDeps) {
    this.deps = deps;
    this.master = masterKey(deps.masterKey);
    this.clock = new HoldClock(
      () => deps.now().getTime(),
      () => deps.holdMs ?? DEFAULT_HOLD_MS,
    );
  }

  /** Reads every binding from the signer's own database; before key intake starts. */
  async load(): Promise<void> {
    this.book.clear();
    for (const b of await this.deps.db.bindings()) this.book.set(slotKey(b.strategy, b.slot), b);
  }

  /** The binding in force for the slot, or null. */
  active(strategy: string, slot: string): BindingRow | null {
    const b = this.book.get(slotKey(strategy, slot));
    return b !== undefined && b.endedAt === null ? b : null;
  }

  /** Whether the slot was ever bound: then a key request version 2 no longer fills it. */
  everBound(strategy: string, slot: string): boolean {
    return this.book.has(slotKey(strategy, slot));
  }

  /** The binding in force that the key fills, or null. */
  boundTo(keyId: string): BindingRow | null {
    for (const b of this.book.values()) if (b.endedAt === null && b.keyId === keyId) return b;
    return null;
  }

  /** Whether a binding naming this trade slot is not settled yet: the slot's items wait. */
  pendingFor(strategy: string, slot: string): boolean {
    const name = slotKey(strategy, slot);
    return [...this.pending.values()].some((names) => names.includes(name));
  }

  /** Whether a binding with this id is in its hold here; its taps belong to this intake. */
  holds(id: string): boolean {
    return this.clock.holds(id);
  }

  /**
   * Why a library key may not be removed for the slot it fills, or null (library.ts). The slot
   * of an enabled strategy keeps its key until the human binds another or takes it off; and
   * while an order of the strategy is at the venue, only this key may query and cancel it.
   */
  removalRefusal(keyId: string): string | null {
    for (const b of this.book.values()) {
      if (b.besideKey === keyId) {
        return `the key still queries and cancels orders of ${slotKey(b.strategy, b.slot)} at the venue`;
      }
    }
    for (const k of this.kept.values()) {
      if (k.keyId === keyId) {
        return `the key still queries and cancels orders of ${slotKey(k.strategy, k.slot)} at the venue`;
      }
    }
    const b = this.boundTo(keyId);
    if (b === null) return null;
    const where = slotKey(b.strategy, b.slot);
    if (this.deps.liveManifest(b.strategy) !== null) {
      return `the key fills ${where} of an enabled strategy: bind the slot to another key or take the strategy off first`;
    }
    if (this.deps.ordersAtVenue(b.strategy, b.slot) > 0) {
      return `the key fills ${where}, and an order of ${b.strategy} is still at the venue`;
    }
    return null;
  }

  /**
   * Puts every bound key in use for its slot, once OKX reports it still fits: a trade key of
   * the slot's strategy's subaccount (uid), bound to exactly the egress IPs, never withdraw.
   * Orders placed before the restart may be at the venue, and the signer's orders are not loaded
   * yet: so a key that does not fit, or that OKX did not answer about, and the key of an ended
   * binding are held to query and cancel only, until the first tick finds whether its slot has
   * an order out. A definite refusal is recorded at the first tick; no answer is asked again
   * soon (START_RETRY_MS, doubling).
   */
  async start(): Promise<void> {
    await this.readPending();
    const approved = await this.deps.approved();
    const entries = await this.deps.db.libraryEntries();
    for (const b of this.book.values()) {
      const where = slotKey(b.strategy, b.slot);
      const manifest = approved[b.strategy];
      if (b.besideKey != null && manifest !== undefined) {
        // A dead-key swap's orders may still be out: the new key's "absent" alone does not
        // count for them, whether or not the old key is still held to ask.
        const name = keyName(manifest.subaccount, b.slot);
        const old = entries.find(
          (e) => e.keyId === b.besideKey && e.state !== "removed" && e.sealed !== null,
        );
        this.deps.venues.setBeside(name, old === undefined ? null : this.venueOf(old));
        this.besides.set(name, { strategy: b.strategy, slot: b.slot, keyId: b.besideKey });
      }
      if (b.endedAt !== null) {
        const held = entries.find(
          (e) => e.keyId === b.keyId && e.state !== "removed" && e.sealed !== null,
        );
        if (manifest !== undefined && held !== undefined) {
          this.keep(keyName(manifest.subaccount, b.slot), b, this.venueOf(held));
        }
        continue;
      }
      const entry = entries.find((e) => e.keyId === b.keyId && e.state === "stored");
      if (manifest === undefined || entry?.sealed == null) {
        this.deps.alerts.alert(`bound trade key ${fp(b.keyId)} for ${where} not enabled: not held`);
        continue;
      }
      const name = keyName(manifest.subaccount, b.slot);
      const { venue, judged } = await this.judge(entry, manifest);
      if (judged.kind === "fits") {
        this.use(b, name, venue);
        continue;
      }
      this.keep(name, b, venue);
      this.deps.alerts.alert(
        `bound trade key ${fp(b.keyId)} for ${where} not enabled: ${judged.reason}`,
      );
      if (judged.kind === "refused") {
        this.refusedAtStart.set(where, {
          reason: judged.reason,
          entry: this.refusedEntry(entry, judged, this.deps.now()),
        });
      } else {
        this.retryLater(b, START_RETRY_MS);
      }
    }
  }

  async tick(): Promise<void> {
    const groups = await this.readPending();
    if (this.deps.halted?.() != null) return;
    this.ordersKnown = true;
    await this.recordStartRefusals();
    await this.retryStart();
    const taps = this.deps.telegram?.takeTaps((id) => this.clock.holds(id)) ?? [];
    for (const tap of taps) {
      const g = groups.find((x) => x.id === tap.id);
      if (g === undefined || !this.clock.holds(g.id)) continue;
      const bot = this.deps.telegram;
      if (tapped(tap) === "NOW") {
        bot?.answer(tap.callbackId, zh.TAP.applying);
        await this.release(g);
      } else {
        bot?.answer(tap.callbackId, zh.TAP.undone);
        await this.step(g, { type: "UNDO" });
      }
    }
    // Read again: a tap may have settled a binding and taken its rows away.
    for (const g of taps.length > 0 ? await this.readPending() : groups) {
      const state = this.stateOf(g.id);
      if (state.matches("received") || state.matches("waitingForRegistration")) {
        if (await this.alreadyApplied(g)) continue;
        if (await this.waitsForRegistration(g)) {
          if (state.matches("received")) await this.step(g, { type: "WAIT_FOR_REGISTRATION" });
          continue;
        }
        if (state.matches("waitingForRegistration")) {
          await this.step(g, { type: "REGISTRATION_SETTLED" });
        }
        // Verified first; nothing is opened or asked of the venue during the hold.
        const verdict = await this.verify(g);
        await this.step(
          g,
          verdict.ok ? { type: "VERIFIED" } : { type: "REFUSED", reason: verdict.reason },
        );
      }
      if (this.stateOf(g.id).matches(HOLD) && this.clock.ended(g.id)) await this.release(g);
    }
    await this.dropSlotsGone();
    await this.followRenames();
    await this.recheck();
    await this.releaseKept();
  }

  /**
   * Ends a binding, with its `undone` receipt naming the binding, committed with `also` (a
   * removal, a key the venue refused). The slot's key is out of use from here.
   */
  async unbind(b: BindingRow, detail: string, also: Change = {}): Promise<void> {
    const ended: BindingRow = { ...b, endedAt: this.deps.now(), ended: detail.slice(0, 500) };
    await this.deps.record(
      [
        {
          status: "undone",
          key_request: b.request,
          strategy: b.strategy,
          slot: b.slot,
          detail: ended.ended ?? detail,
        },
      ],
      { ...also, bindings: [...(also.bindings ?? []), ended] },
    );
    const where = slotKey(b.strategy, b.slot);
    this.book.set(where, ended);
    this.retries.delete(where);
    const manifest = (await this.deps.approved())[b.strategy];
    const names = new Set<string>();
    const was = this.usedAs.get(where);
    if (was !== undefined) names.add(was);
    if (manifest !== undefined) names.add(keyName(manifest.subaccount, b.slot));
    this.usedAs.delete(where);
    for (const name of names) this.retire(name, b);
    this.tell(zh.unbound(b.strategy, b.slot, fp(b.keyId), detail));
  }

  // Keys kept to query and cancel ----------------------------------------------------------

  /**
   * Puts the binding's key in use for `name`, the venue name of its slot. Never over another
   * key held there to query and cancel orders still out: that slot then stays without a
   * placing key, and a human is told.
   */
  private use(b: BindingRow, name: string, venue: OkxVenue): boolean {
    const other = this.kept.get(name);
    if (
      other !== undefined &&
      other.keyId !== b.keyId &&
      this.deps.ordersAtVenue(other.strategy, other.slot) > 0
    ) {
      this.deps.alerts.alert(
        `trade key ${fp(b.keyId)} not put in use for ${name}: key ${fp(other.keyId)} still manages orders there`,
      );
      return false;
    }
    this.deps.venues.set(name, venue);
    this.kept.delete(name);
    this.usedAs.set(slotKey(b.strategy, b.slot), name);
    return true;
  }

  /**
   * A binding in force whose approved manifest now names another subaccount: its key moves to
   * the new name, and the old name keeps it only to query and cancel what is out there.
   */
  private async followRenames(): Promise<void> {
    if (this.usedAs.size === 0) return;
    const approved = await this.deps.approved();
    for (const [where, was] of [...this.usedAs]) {
      const b = this.book.get(where);
      const manifest = b === undefined ? undefined : approved[b.strategy];
      if (b === undefined || b.endedAt !== null || manifest === undefined) continue;
      const name = keyName(manifest.subaccount, b.slot);
      if (name === was) continue;
      // Only a placing key moves: one held to query and cancel (or beside) never becomes one.
      const venue = this.deps.venues.has(was) ? this.deps.venues.get(was) : undefined;
      this.retire(was, b);
      this.usedAs.delete(where);
      if (venue !== undefined) this.use(b, name, venue);
    }
  }

  /** The key places nothing more for `name`, and still queries and cancels there. */
  private keep(name: string, b: BindingRow, venue: OkxVenue): void {
    this.deps.venues.set(name, venue);
    this.deps.venues.restrict(name);
    this.kept.set(name, { strategy: b.strategy, slot: b.slot, keyId: b.keyId });
  }

  /**
   * Takes the key of `name` out of use for new orders: dropped at once when its slot has no
   * order at the venue, else kept to query and cancel until it has none (releaseKept).
   */
  private retire(name: string, b: BindingRow): void {
    const held = this.deps.venues.has(name) || this.deps.venues.restricted(name);
    if (held && (!this.ordersKnown || this.deps.ordersAtVenue(b.strategy, b.slot) > 0)) {
      this.deps.venues.restrict(name);
      this.kept.set(name, { strategy: b.strategy, slot: b.slot, keyId: b.keyId });
      return;
    }
    this.deps.venues.delete(name);
    this.kept.delete(name);
  }

  /** Drops every kept key whose slot has no order at the venue any more. */
  private async releaseKept(): Promise<void> {
    for (const [name, k] of [...this.besides]) {
      if (this.deps.ordersAtVenue(k.strategy, k.slot) > 0) continue;
      this.besides.delete(name);
      this.deps.venues.dropBeside(name);
      const row = this.book.get(slotKey(k.strategy, k.slot));
      if (row !== undefined && row.besideKey != null) {
        const cleared = { ...row, besideKey: null };
        await this.deps.db.commit({ bindings: [cleared] });
        this.book.set(slotKey(k.strategy, k.slot), cleared);
      }
      this.deps.alerts.alert(
        `trade key ${fp(k.keyId)} of ${slotKey(k.strategy, k.slot)}: no order of it is at the venue any more; it is out of use`,
      );
    }
    for (const [name, k] of [...this.kept]) {
      if (this.deps.ordersAtVenue(k.strategy, k.slot) > 0) continue;
      this.kept.delete(name);
      if (!this.deps.venues.restricted(name)) continue;
      this.deps.venues.delete(name);
      if (this.active(k.strategy, k.slot)?.keyId !== k.keyId) {
        this.deps.alerts.alert(
          `trade key ${fp(k.keyId)} of ${slotKey(k.strategy, k.slot)}: no order of it is at the venue any more; it is out of use`,
        );
      }
    }
  }

  /** Whether OKX last said the key cannot be used at all: it cannot manage its orders either. */
  private async dead(keyId: string): Promise<boolean> {
    const e = (await this.deps.db.libraryEntries()).find((x) => x.keyId === keyId);
    return e?.state === "venue_refused" && e.reason != null && DEAD_REASONS.has(e.reason);
  }

  // The start's checks, finished once the signer runs ------------------------------------

  private async recordStartRefusals(): Promise<void> {
    for (const [where, r] of [...this.refusedAtStart]) {
      this.refusedAtStart.delete(where);
      const b = this.book.get(where);
      if (b === undefined || b.endedAt !== null || b.keyId !== r.entry.keyId) continue;
      await this.refuseKey(b, r.entry, r.reason);
    }
  }

  private retryLater(b: BindingRow, delay: number): void {
    const at = this.deps.now().getTime() + delay;
    this.retries.set(slotKey(b.strategy, b.slot), {
      strategy: b.strategy,
      slot: b.slot,
      keyId: b.keyId,
      at,
      delay,
    });
  }

  /** Asks OKX again about a bound key it did not answer about at the start, when due. */
  private async retryStart(): Promise<void> {
    if (this.retries.size === 0) return;
    const now = this.deps.now();
    const approved = await this.deps.approved();
    for (const [where, r] of [...this.retries]) {
      if (now.getTime() < r.at) continue;
      const b = this.active(r.strategy, r.slot);
      const manifest = approved[r.strategy];
      const entry = (await this.deps.db.libraryEntries()).find(
        (e) => e.keyId === r.keyId && e.state === "stored" && e.sealed !== null,
      );
      if (b === null || b.keyId !== r.keyId || manifest === undefined || entry === undefined) {
        this.retries.delete(where);
        continue;
      }
      const name = keyName(manifest.subaccount, r.slot);
      if (this.deps.venues.has(name)) {
        this.retries.delete(where);
        continue;
      }
      const { venue, judged } = await this.judge(entry, manifest);
      if (judged.kind === "fits") {
        this.retries.delete(where);
        this.use(b, name, venue);
        this.deps.alerts.alert(`bound trade key ${fp(r.keyId)} for ${where} enabled: OKX answered`);
      } else if (judged.kind === "refused") {
        this.retries.delete(where);
        await this.refuseKey(b, this.refusedEntry(entry, judged, now), judged.reason);
      } else {
        const every = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
        this.retryLater(b, Math.min(r.delay * 2, every));
      }
    }
  }

  /** A definite refusal of a bound key: its binding ends at once, the status and alert too. */
  private async refuseKey(b: BindingRow, refused: LibraryEntry, reason: string): Promise<void> {
    await this.unbind(b, `unbound: the venue refused the key: ${reason}`, { library: [refused] });
    this.deps.alerts.alert(`library key ${fp(b.keyId)} refused by the venue: ${reason}`);
    await this.publish(refused);
  }

  private refusedEntry(
    entry: LibraryEntry,
    judged: Extract<Judged, { kind: "refused" }>,
    now: Date,
  ): LibraryEntry {
    const { config, reason } = judged;
    const reported = config === null ? entry.reported : reportedOf(config);
    return { ...entry, state: "venue_refused", reason, reported, checkedAt: now };
  }

  /**
   * A row of a binding this signer already applied (late, or delivered twice): its slots were
   * bound, so it is not refused with a receipt saying otherwise; it is only taken away.
   */
  private async alreadyApplied(g: Group): Promise<boolean> {
    // Any binding applied here, also one a newer binding has since replaced in its slot.
    if (!(await this.deps.db.bindingApplied(g.id))) return false;
    for (const r of g.rows) await this.deps.store.deleteKeyRequest(r.pos);
    this.pending.delete(g.id);
    this.deps.alerts.alert(`key binding ${fp(g.id)}: delivered again after it applied; ignored`);
    return true;
  }

  // The hold ------------------------------------------------------------------------------

  private async release(g: Group): Promise<void> {
    const body = g.rows[0]?.body as KeyBindingBody | undefined;
    const expired = body === undefined || Date.parse(body.expires_at) <= this.deps.now().getTime();
    await this.step(g, { type: expired ? "EXPIRE" : "RELEASE" });
  }

  private async readPending(): Promise<Group[]> {
    const rows = await this.ownRows((await this.deps.store.keyRequests()).filter(isBindingRequest));
    const groups = new Map<string, Group>();
    for (const r of rows) {
      const g = groups.get(r.id) ?? { id: r.id, rows: [] };
      g.rows.push(r);
      groups.set(r.id, g);
    }
    this.pending = new Map();
    for (const g of groups.values()) {
      const body = g.rows[0]?.body as Partial<KeyBindingBody> | null;
      const keys = body?.keys;
      if (typeof body?.strategy !== "string" || typeof keys !== "object" || keys === null) continue;
      this.pending.set(
        g.id,
        Object.keys(keys).map((slot) => slotKey(body.strategy as string, slot)),
      );
    }
    return [...groups.values()];
  }

  /**
   * Leaves out, and takes away, each row for a slot the strategy's approved manifest gives read
   * permission: that slot is the supervisor's to decide, so the row neither refuses nor uses up
   * the binding here (the console sent it to the wrong holder). Only this holder's slots decide.
   */
  private async ownRows(rows: StoredKeyRequest[]): Promise<StoredKeyRequest[]> {
    if (rows.length === 0) return rows;
    const approved = await this.deps.approved();
    const own: StoredKeyRequest[] = [];
    for (const r of rows) {
      const body = r.body as Partial<KeyBindingBody> | null;
      const strategy = typeof body?.strategy === "string" ? body.strategy : null;
      const named = typeof body?.keys === "object" && body.keys !== null && r.role in body.keys;
      const manifest =
        strategy === null ? null : (this.deps.liveManifest(strategy) ?? approved[strategy] ?? null);
      const permission = manifest?.keys.find((k) => k.slot === r.role)?.permission;
      if (!named || permission !== "read") {
        own.push(r);
        continue;
      }
      await this.deps.store.deleteKeyRequest(r.pos);
      this.deps.alerts.alert(
        `key binding ${fp(r.id)}: slot ${r.role} of ${strategy ?? "?"} is a read slot, the supervisor's; its row here is ignored`,
      );
    }
    return own;
  }

  private stateOf(id: string): Snapshot {
    return this.machines.get(id) ?? keyMachine.resolveState({ value: "received" });
  }

  private async waitsForRegistration(g: Group): Promise<boolean> {
    const strategy = (g.rows[0]?.body as { strategy?: unknown } | null)?.strategy;
    if (this.deps.registering === undefined || typeof strategy !== "string") return false;
    return this.deps.registering(strategy);
  }

  private async step(g: Group, event: KeyEvent): Promise<void> {
    const [next, actions] = transition(keyMachine, this.stateOf(g.id), event);
    this.clock.follow(g.id, next.matches(HOLD));
    await this.commit(g, next, actions);
    this.machines.set(g.id, next);
    const code = shortCode(g.id);
    const bot = this.deps.telegram;
    if (next.status === "done") {
      this.machines.delete(g.id);
      this.pending.delete(g.id);
      this.about.delete(g.id);
      this.signed.delete(g.id);
      for (const r of g.rows) await this.deps.store.deleteKeyRequest(r.pos);
    }
    for (const action of actions) {
      const params = action.params as { message?: string; kind?: KeyNotice; detail?: string };
      switch (action.type) {
        case "notify":
          if (params.kind === "confirm") {
            const text = await this.confirmText(g, code);
            bot?.confirm(g.id, text, zh.REQUEST_BUTTONS);
          } else if (params.kind === "undone") {
            this.settle(g, "undone in Telegram", zh.requestOutcome(code, "undone"));
          } else if (params.kind === "applied" || params.kind === "refused") {
            const detail = params.detail ?? "";
            const held = event.type !== "REFUSED";
            this.settle(g, detail, held ? zh.requestOutcome(code, params.kind, detail) : undefined);
          }
          break;
        case "apply": {
          const result = await this.apply(g);
          if (result.ok) await this.step(g, { type: "APPLIED", message: result.message });
          else await this.step(g, { type: "APPLY_FAILED", message: result.message });
          break;
        }
        case "alert":
          if (bot != null) this.deps.alerts.alert(`key binding ${fp(g.id)}: ${params.message}`);
          break;
      }
    }
  }

  /**
   * What a step records, in one transaction: a receipt per slot, and the bindings, the keys'
   * entries and the used mark. Only then are the bound keys put in use.
   */
  private async commit(
    g: Group,
    next: Snapshot,
    actions: readonly { type: string; params?: unknown }[],
  ): Promise<void> {
    const body = g.rows[0]?.body as KeyBindingBody;
    const ready = next.matches("applied") ? this.ready.get(g.id) : undefined;
    this.ready.delete(g.id);
    const change: Change = {};
    const refusedAfterSigning = next.matches("refused") && this.signed.has(g.id);
    if (actions.some((a) => a.type === "markUsed") || ready !== undefined || refusedAfterSigning) {
      change.vault = { used: [{ request: g.id, expiresAt: body.expires_at }] };
    }
    if (ready !== undefined) {
      change.bindings = ready.rows;
      change.library = ready.entries;
    }
    const receipt = actions.find((a) => a.type === "receipt");
    const about = this.aboutOf(g);
    if (receipt !== undefined && about !== null) {
      const p = receipt.params as { status: DecisionStatus; detail?: string };
      const ends = this.clock.ends(g.id);
      const fields = about.slots.map((slot): DecisionFields => ({
        status: p.status,
        key_request: g.id,
        strategy: about.strategy,
        slot,
        ...(p.detail === undefined ? {} : { detail: this.detailFor(ready, slot, p.detail) }),
        ...(p.status === "held" && ends !== undefined
          ? { hold_ends: new Date(ends).toISOString().replace(/\.\d{3}Z$/, "Z") }
          : {}),
      }));
      await this.deps.record(fields, change);
    } else if (change.vault !== undefined || change.bindings !== undefined) {
      await this.deps.db.commit(change);
    }
    if (ready === undefined) return;
    for (const b of ready.rows) this.book.set(slotKey(b.strategy, b.slot), b);
    for (const v of ready.venues) {
      const b = this.active(v.strategy, v.slot);
      if (b === null) continue;
      if (b.besideKey != null) {
        // The escape (swapRefusal): the old key stays beside the new one until its slot has
        // no order out, so its orders are still asked about with the key that placed them.
        const prev = this.deps.venues.get(v.name);
        this.deps.venues.set(v.name, v.venue);
        this.deps.venues.setBeside(v.name, prev !== undefined && prev !== v.venue ? prev : null);
        this.kept.delete(v.name);
        this.usedAs.set(slotKey(v.strategy, v.slot), v.name);
        this.besides.set(v.name, { strategy: v.strategy, slot: v.slot, keyId: b.besideKey });
      } else {
        this.use(b, v.name, v.venue);
      }
    }
    const entries = await this.deps.db.libraryEntries();
    for (const keyId of [...ready.entries.map((e) => e.keyId), ...ready.replaced]) {
      const e = entries.find((x) => x.keyId === keyId);
      if (e !== undefined) await this.publish(e);
    }
  }

  /** An applied receipt names the key its slot now uses, by fingerprint. */
  private detailFor(ready: Ready | undefined, slot: string, detail: string): string {
    const row = ready?.rows.find((b) => b.slot === slot);
    return row === undefined ? detail : `trade key ${fp(row.keyId)} bound to ${slot}`;
  }

  /** The strategy and trade slots the binding's receipts name; null when it names none. */
  private aboutOf(g: Group): { strategy: string; slots: string[] } | null {
    const known = this.about.get(g.id);
    if (known !== undefined) return known;
    const strategy = (g.rows[0]?.body as { strategy?: unknown } | null)?.strategy;
    if (typeof strategy !== "string" || !STRATEGY.test(strategy)) return null;
    const slots = [...new Set(g.rows.map((r) => r.role))].filter((s) => SLOT.test(s)).sort();
    return slots.length === 0 ? null : { strategy, slots };
  }

  private settle(g: Group, outcome: string, settled?: string): void {
    const bot = this.deps.telegram;
    if (bot != null && settled !== undefined && bot.confirmed(g.id)) bot.settle(g.id, settled);
    else this.deps.alerts.alert(`key binding ${fp(g.id)}: ${outcome}`);
  }

  /** What the human compares during the hold: each slot with its key's fingerprint and labels. */
  private async confirmText(g: Group, code: string): Promise<string> {
    const body = g.rows[0]?.body as KeyBindingBody;
    const about = this.about.get(g.id);
    const entries = await this.deps.db.libraryEntries();
    const subaccount = this.deps.liveManifest(body.strategy)?.subaccount ?? body.subaccount;
    const slots = (about?.slots ?? []).map((slot): zh.BoundSlot => {
      const keyId = body.keys[slot] ?? "";
      const reported = entries.find((e) => e.keyId === keyId)?.reported as {
        uid?: string;
        okx_label?: string;
      } | null;
      const now = this.active(body.strategy, slot);
      const replaces =
        now !== null
          ? now.keyId === keyId
            ? null
            : fp(now.keyId)
          : this.deps.venues.has(keyName(subaccount, slot))
            ? "v2"
            : null;
      // Orders the slot's old key placed that this key will query and cancel (swapRefusal).
      const last = this.book.get(slotKey(body.strategy, slot));
      const orphans =
        last !== undefined && last.keyId !== keyId
          ? this.deps.ordersAtVenue(body.strategy, slot)
          : 0;
      return {
        slot,
        fingerprint: fp(keyId),
        uid: reported?.uid ?? "",
        okxLabel: reported?.okx_label ?? "",
        replaces,
        orphans,
        ...(last === undefined ? {} : { oldFingerprint: fp(last.keyId) }),
      };
    });
    return zh.bindingConfirm(code, body, slots, this.clock.seconds);
  }

  // The checks ----------------------------------------------------------------------------

  /**
   * Every check that needs no venue, before the hold and again when it ends. A binding acts on
   * every trade slot its body names, whichever rows reached the signer; each row must be one of
   * those slots, so a read slot sent here is refused rather than ignored.
   */
  private async verify(g: Group): Promise<Verdict> {
    const no = (reason: string, signed = false): Verdict => ({ ok: false, reason, signed });
    for (const r of g.rows) {
      const problems = keyBindingProblems({ id: r.id, body: r.body });
      if (problems.length > 0) return no(problems.join("; ").slice(0, 400));
      if (r.envelope != null) return no("a key binding carries no envelope");
    }
    const first = g.rows[0];
    if (first === undefined) return no("no row");
    const body = first.body as KeyBindingBody;
    for (const r of g.rows) {
      if (body.keys[r.role] === undefined) return no(`slot ${r.role} is not named by the binding`);
    }
    const expires = Date.parse(body.expires_at);
    if (expires <= this.deps.now().getTime()) return no("expired");
    // As for a registration: a signed binding held back by the console and delivered much
    // later (after a newer one, say) is not acted on.
    if (expires - this.deps.now().getTime() > MAX_LIFETIME_MS) return no("expires too late");
    if (await this.deps.db.vaultUsed(g.id)) return no("request already used");
    if (!(await verifyApproval(g.id, first.assertion, this.deps.passkey))) {
      return no("passkey did not verify");
    }
    // The human signed it: a refusal from here uses it up.
    this.signed.add(g.id);
    const manifest = this.deps.liveManifest(body.strategy);
    if (manifest === null) return no(`${body.strategy} has no approved manifest here`, true);
    const problem = bindingManifestProblem(body, manifest);
    if (problem !== null) return no(problem, true);
    const permission = new Map(manifest.keys.map((k) => [k.slot, k.permission]));
    for (const r of g.rows) {
      if (permission.get(r.role) !== "trade") return no(`slot ${r.role} is not a trade slot`, true);
    }
    const slots = Object.keys(body.keys)
      .filter((slot) => permission.get(slot) === "trade")
      .sort();
    if (slots.length === 0) return no("the binding names no trade slot", true);
    this.about.set(g.id, { strategy: body.strategy, slots });
    const entries = await this.deps.db.libraryEntries();
    const verified: Verified = { manifest, slots: [] };
    for (const slot of slots) {
      const keyId = body.keys[slot] ?? "";
      const entry = entries.find((e) => e.keyId === keyId && e.state !== "removed");
      if (entry === undefined) return no(`key ${fp(keyId)} is not in the library`, true);
      const other = this.boundTo(keyId);
      if (other !== null && (other.strategy !== body.strategy || other.slot !== slot)) {
        return no(`key ${fp(keyId)} fills ${slotKey(other.strategy, other.slot)}`, true);
      }
      verified.slots.push({ slot, entry });
    }
    const swap = await this.swapRefusal(body.strategy, verified.slots);
    if (swap !== null) return no(swap, true);
    return { ok: true, v: verified };
  }

  /**
   * Orders at the venue are queried and canceled with the key that placed them: that another
   * key of the same subaccount can do so is not verified (the design's assumption 2). So while
   * an order of a slot is at the venue, the slot keeps the key it was last bound to, and one
   * never bound (its key, if any, came by key request version 2) is not bound at all. The one
   * exception: when OKX said the old key cannot be used at all, it cannot manage those orders
   * either, and a human may bind another key, told in the hold that it will try to.
   */
  private async swapRefusal(
    strategy: string,
    slots: { slot: string; entry: LibraryEntry }[],
  ): Promise<string | null> {
    for (const { slot, entry } of slots) {
      if (this.deps.ordersAtVenue(strategy, slot) === 0) continue;
      const last = this.book.get(slotKey(strategy, slot));
      if (last !== undefined && last.keyId === entry.keyId) continue;
      // One earlier key kept beside at a time: a second swap waits until its orders are gone.
      if (last?.besideKey != null) {
        return `slot ${slot} still keeps key ${fp(last.besideKey)} for orders it placed: no other key until none is at the venue`;
      }
      if (last !== undefined && last.endedAt !== null && (await this.dead(last.keyId))) continue;
      return `an order of ${strategy} is at the venue: slot ${slot} keeps its key until none is`;
    }
    return null;
  }

  /**
   * The escape is decided on a fresh answer: when the binding would replace a slot's old key
   * while orders are out, OKX is asked about that key again now. Only a dead answer lets the
   * swap go on; one that shows the key (it may be usable again: an egress IP that changed
   * back, say) refuses it, and so does no answer, without using the binding up.
   */
  private async escapeRefusal(
    strategy: string,
    slot: string,
    slots: { slot: string; entry: LibraryEntry }[],
  ): Promise<{ reason: string; used: boolean } | null> {
    if (this.deps.ordersAtVenue(strategy, slot) === 0) return null;
    const last = this.book.get(slotKey(strategy, slot));
    const keyId = slots.find((x) => x.slot === slot)?.entry.keyId;
    if (last === undefined || last.keyId === keyId) return null;
    const keeps = `an order of ${strategy} is at the venue: slot ${slot} keeps its key until none is`;
    const held = (await this.deps.db.libraryEntries()).find(
      (e) => e.keyId === last.keyId && e.sealed !== null,
    );
    if (held === undefined) return { reason: keeps, used: true };
    const answer = await this.venueOf(held).keyCheck();
    if (answer.kind === "dead") return null;
    if (answer.kind === "config") {
      await this.revived(held, this.deps.now());
      return { reason: keeps, used: true };
    }
    return { reason: `${keeps} (OKX did not answer about the old key)`, used: false };
  }

  /**
   * OKX answers for a key it had said cannot be used: it is no longer dead for the escape. It
   * stays refused and its binding ended: only a new binding puts it back in use.
   */
  private async revived(entry: LibraryEntry, now: Date): Promise<void> {
    if (entry.reason == null || !DEAD_REASONS.has(entry.reason)) return;
    const again: LibraryEntry = {
      ...entry,
      reason: `refused earlier (${entry.reason}); OKX answers for it again`.slice(0, 500),
      checkedAt: now,
    };
    await this.deps.db.commit({ library: [again] });
    await this.publish(again);
  }

  /** After the hold: every check again, then each key with the venue, all or none. */
  private async apply(g: Group): Promise<{ ok: boolean; message: string }> {
    const verdict = await this.verify(g);
    if (!verdict.ok) return { ok: false, message: `refused: ${verdict.reason}` };
    const { manifest, slots } = verdict.v;
    const body = g.rows[0]?.body as KeyBindingBody;
    const now = this.deps.now();
    const ready: Ready = { rows: [], entries: [], venues: [], replaced: [] };
    for (const { slot } of slots) {
      const stale = await this.escapeRefusal(body.strategy, slot, slots);
      if (stale === null) continue;
      if (stale.used) this.signed.add(g.id);
      else this.signed.delete(g.id);
      return { ok: false, message: `refused: ${stale.reason}` };
    }
    for (const { slot, entry } of slots) {
      const { venue, judged } = await this.judge(entry, manifest);
      if (judged.kind !== "fits") {
        // No answer leaves the binding unused; any other answer is definite and uses it up.
        if (judged.kind === "none") this.signed.delete(g.id);
        return { ok: false, message: `trade key ${fp(entry.keyId)} refused: ${judged.reason}` };
      }
      const config = judged.config;
      const before = this.active(body.strategy, slot);
      if (before !== null && before.keyId !== entry.keyId) ready.replaced.push(before.keyId);
      const last = this.book.get(slotKey(body.strategy, slot));
      const besideKey =
        last === undefined
          ? null
          : last.keyId === entry.keyId
            ? (last.besideKey ?? null)
            : this.deps.ordersAtVenue(body.strategy, slot) > 0
              ? last.keyId
              : null;
      ready.rows.push({
        strategy: body.strategy,
        slot,
        keyId: entry.keyId,
        request: g.id,
        boundAt: now,
        endedAt: null,
        ended: null,
        besideKey,
      });
      // A key the venue refused before is back in use only by this, a new binding.
      ready.entries.push({
        ...entry,
        state: "stored",
        reported: reportedOf(config),
        checkedAt: now,
        reason: null,
      });
      ready.venues.push({
        name: keyName(manifest.subaccount, slot),
        venue,
        strategy: body.strategy,
        slot,
        keyId: entry.keyId,
      });
    }
    this.ready.set(g.id, ready);
    const names = slots.map((s) => `${s.slot} (${fp(s.entry.keyId)})`).join(", ");
    return { ok: true, message: `bound ${names} of ${body.strategy}` };
  }

  /**
   * Asks OKX about the key and judges the answer for a slot of `manifest` (any slot, when
   * undefined): a trade key, never withdraw, not a main account's, bound to exactly the egress
   * IPs, of the same account as when it was last checked and of the slot's subaccount (uid).
   */
  private async judge(
    entry: LibraryEntry,
    manifest: Manifest | undefined,
  ): Promise<{ venue: OkxVenue; judged: Judged }> {
    // Asked live first, then demo: the client kept is the one for the environment that answered.
    const { venue, answer } = await this.deps.venues.detect(this.open(entry));
    const judged = (j: Judged) => ({ venue, judged: j });
    if (answer.kind === "none") return judged({ kind: "none", reason: NO_ANSWER });
    if (answer.kind === "dead") {
      return judged({ kind: "refused", reason: answer.reason, config: null });
    }
    const config = answer.config;
    const egress = this.deps.egressIps;
    if (egress === null || egress.length === 0) {
      return judged({ kind: "unchecked", reason: "the signer's egress IPs are not configured" });
    }
    const before = (entry.reported as { uid?: unknown } | null)?.uid;
    const strategyEnv = manifest === undefined ? null : this.deps.envOf(manifest.id);
    const refusal =
      libraryKeyRefusal(config, egress) ??
      (typeof before === "string" && before !== config.uid
        ? "the key's account (uid) changed"
        : null) ??
      (manifest === undefined ? null : accountRefusal(config, manifest.subaccount_uid)) ??
      (strategyEnv !== null && venue.env !== strategyEnv
        ? `the key is a ${venue.env} key, ${manifest?.id} trades ${strategyEnv}`
        : null);
    return judged(
      refusal === null ? { kind: "fits", config } : { kind: "refused", reason: refusal, config },
    );
  }

  /** A client for the environment the key last answered in. */
  private venueOf(entry: LibraryEntry): OkxVenue {
    return this.deps.venues.venueFor(this.open(entry), envOfEntry(entry));
  }

  private open(entry: LibraryEntry): ApiKey {
    if (entry.sealed === null) throw new Error(`library key ${fp(entry.keyId)} is not held`);
    return openLibraryKey(this.master, entry.sealed, entry.keyId);
  }

  // Ends ----------------------------------------------------------------------------------

  /**
   * A binding whose slot the approved manifest no longer has as a trade slot ends, once no
   * order of its strategy is at the venue: until then it stays, so they can be queried and
   * canceled; no new order names a slot the manifest lacks.
   */
  private async dropSlotsGone(): Promise<void> {
    const approved = await this.deps.approved();
    for (const b of [...this.book.values()]) {
      if (b.endedAt !== null) continue;
      const slot = approved[b.strategy]?.keys.find((k) => k.slot === b.slot);
      if (slot?.permission === "trade") continue;
      if (this.deps.ordersAtVenue(b.strategy, b.slot) > 0) continue;
      await this.unbind(b, "unbound: the approved manifest no longer has the slot");
      await this.publishKey(b.keyId);
    }
  }

  /**
   * Asks the venue about every key held, once per interval. A definite refusal takes the key
   * out of use for new orders: OKX says it cannot be used (contracts/okx_key_errors.json), it
   * can withdraw, is a main account's, is of another account than before or than its slot's
   * subaccount, cannot trade, or is not bound to exactly the egress IPs. Its binding ends at
   * once, and only a new binding (after a new add, if removed) puts it back; while its slot has
   * an order at the venue it still queries and cancels it. A venue that does not answer
   * changes nothing but the status's check time and reason.
   */
  private async recheck(): Promise<void> {
    const now = this.deps.now();
    const every = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
    if (this.lastRecheck !== null && now.getTime() - this.lastRecheck < every) return;
    this.lastRecheck = now.getTime();
    const approved = await this.deps.approved();
    const keptIds = new Set([...this.kept.values()].map((k) => k.keyId));
    for (const entry of await this.deps.db.libraryEntries()) {
      if (entry.state === "venue_refused" && entry.sealed !== null && keptIds.has(entry.keyId)) {
        // Still held to query and cancel: whether it is dead is asked again, never whether
        // it may place again.
        const answer = await this.venueOf(entry).keyCheck();
        if (answer.kind === "config") await this.revived(entry, now);
        if (answer.kind === "dead" && entry.reason !== answer.reason) {
          // Dead again (or dead now for another reason): recorded, so a swap may go on.
          const dead: LibraryEntry = { ...entry, reason: answer.reason, checkedAt: now };
          await this.deps.db.commit({ library: [dead] });
          await this.publish(dead);
        }
        continue;
      }
      if (entry.state !== "stored" || entry.sealed === null) continue;
      const bound = this.boundTo(entry.keyId);
      const manifest = bound === null ? undefined : approved[bound.strategy];
      const { venue, judged } = await this.judge(entry, manifest);
      const name =
        manifest === undefined || bound === null ? null : keyName(manifest.subaccount, bound.slot);
      if (judged.kind === "none") {
        await this.note(entry, "OKX did not answer the last re-check", now);
        continue;
      }
      this.unanswered.delete(entry.keyId);
      if (judged.kind === "unchecked") {
        // Not the key's fault: out of use while the signer cannot check it, not refused.
        if (name !== null && bound !== null) this.retire(name, bound);
        await this.note(entry, judged.reason, now);
        continue;
      }
      if (judged.kind === "refused") {
        const refused = this.refusedEntry(entry, judged, now);
        if (bound !== null) {
          await this.refuseKey(bound, refused, judged.reason);
        } else {
          await this.deps.db.commit({ library: [refused] });
          this.deps.alerts.alert(
            `library key ${fp(entry.keyId)} refused by the venue: ${judged.reason}`,
          );
          await this.publish(refused);
        }
        continue;
      }
      const fine: LibraryEntry = {
        ...entry,
        reported: reportedOf(judged.config),
        checkedAt: now,
        reason: null,
      };
      await this.deps.db.commit({ library: [fine] });
      // Bound and checked: in use, also when the start could not check it.
      if (name !== null && bound !== null && !this.deps.venues.has(name)) {
        this.use(bound, name, venue);
        this.retries.delete(slotKey(bound.strategy, bound.slot));
      }
      await this.publish(fine);
    }
  }

  /** The re-check could not tell: the key stays as it is, and the status says why. */
  private async note(entry: LibraryEntry, reason: string, now: Date): Promise<void> {
    const noted: LibraryEntry = { ...entry, checkedAt: now, reason };
    await this.deps.db.commit({ library: [noted] });
    await this.publish(noted);
    if (!this.unanswered.has(entry.keyId)) {
      this.unanswered.add(entry.keyId);
      this.deps.alerts.alert(`library key ${fp(entry.keyId)}: ${reason}`);
    }
  }

  private async publishKey(keyId: string): Promise<void> {
    const e = (await this.deps.db.libraryEntries()).find((x) => x.keyId === keyId);
    if (e !== undefined) await this.publish(e);
  }

  /** The status the console reads; a copy, so a failure here only alerts. */
  private async publish(e: LibraryEntry): Promise<void> {
    const b = this.boundTo(e.keyId);
    const bound: Bound | null = b === null ? null : { strategy: b.strategy, slot: b.slot };
    const status = entryStatus(e, bound);
    try {
      if (status === null) throw new Error("its status is not valid");
      await this.deps.store.publishLibraryStatus(status);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.deps.alerts.alert(`library key ${fp(e.keyId)}: status not reported: ${why}`);
    }
  }

  /** A message to the human, or an alert without the bot. */
  private tell(text: string): void {
    const bot = this.deps.telegram;
    if (bot != null) bot.send(text);
    else this.deps.alerts.alert(text);
  }
}
