// The signer's key bindings (contracts/README.md, "Key library"): a human's passkey-signed
// decision that a trade slot of a strategy's approved manifest uses a key of the library. A
// binding is held like a trade key request (Telegram, short code, undo), and only after the
// hold does the slot's orders go out with the library key. Bindings end when their key is
// removed, when the approved manifest drops the slot, or when a re-check finds the venue no
// longer allows the key; each end is an `undone` receipt and the slot waits for a new binding.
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
import { shortCode } from "./shortcode.ts";
import { DEFAULT_HOLD_MS } from "./signer.ts";
import type { BindingRow, Change, LibraryEntry, StateDb } from "./state/db.ts";
import type { Bot } from "./telegram.ts";
import type { DecisionFields, DecisionStatus } from "./types.ts";
import { masterKey, openLibraryKey } from "./vault.ts";
import * as zh from "./zh.ts";

/** How often every library key is asked about again; the design's default, an hour. */
export const DEFAULT_RECHECK_MS = 60 * 60 * 1000;

export interface KeyBindingsDeps {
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
  /** Whether an order of the strategy is at the venue or may be (Signer.ordersAtVenue). */
  ordersAtVenue: (strategy: string) => boolean;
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

/** What applying a binding writes, ready once every key passed the venue's check again. */
interface Ready {
  rows: BindingRow[];
  entries: LibraryEntry[];
  venues: { name: string; venue: OkxVenue }[];
  /** Keys that filled these slots before and fill none now. */
  replaced: string[];
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const SLOT = /^[a-z][a-z0-9-]{0,31}$/;
const NO_ANSWER = "OKX did not answer the key check";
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
    const b = this.boundTo(keyId);
    if (b === null) return null;
    const where = slotKey(b.strategy, b.slot);
    if (this.deps.liveManifest(b.strategy) !== null) {
      return `the key fills ${where} of an enabled strategy: bind the slot to another key or take the strategy off first`;
    }
    if (this.deps.ordersAtVenue(b.strategy)) {
      return `the key fills ${where}, and an order of ${b.strategy} is still at the venue`;
    }
    return null;
  }

  /**
   * Puts every bound key in use for its slot, once OKX reports it still fits: a trade key of
   * the slot's strategy's subaccount (uid), bound to exactly the egress IPs, never withdraw.
   * One that does not is left without a venue; the first re-check records a definite refusal.
   */
  async start(): Promise<void> {
    await this.readPending();
    const approved = await this.deps.approved();
    const entries = await this.deps.db.libraryEntries();
    for (const b of this.book.values()) {
      if (b.endedAt !== null) continue;
      const where = slotKey(b.strategy, b.slot);
      const manifest = approved[b.strategy];
      const entry = entries.find((e) => e.keyId === b.keyId && e.state === "stored");
      if (manifest === undefined || entry?.sealed == null) {
        this.deps.alerts.alert(`bound trade key ${fp(b.keyId)} for ${where} not enabled: not held`);
        continue;
      }
      const key = this.open(entry);
      const venue = this.deps.venues.venueFor(key);
      const refusal = this.fits(await venue.accountConfig(), manifest);
      if (refusal !== null) {
        this.deps.alerts.alert(
          `bound trade key ${fp(b.keyId)} for ${where} not enabled: ${refusal}`,
        );
        continue;
      }
      this.deps.venues.set(keyName(manifest.subaccount, b.slot), venue);
    }
  }

  async tick(): Promise<void> {
    const groups = await this.readPending();
    if (this.deps.halted?.() != null) return;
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
    await this.recheck();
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
    this.book.set(slotKey(b.strategy, b.slot), ended);
    const manifest = (await this.deps.approved())[b.strategy];
    if (manifest !== undefined) this.deps.venues.delete(keyName(manifest.subaccount, b.slot));
    this.tell(zh.unbound(b.strategy, b.slot, fp(b.keyId), detail));
  }

  // The hold ------------------------------------------------------------------------------

  private async release(g: Group): Promise<void> {
    const body = g.rows[0]?.body as KeyBindingBody | undefined;
    const expired = body === undefined || Date.parse(body.expires_at) <= this.deps.now().getTime();
    await this.step(g, { type: expired ? "EXPIRE" : "RELEASE" });
  }

  private async readPending(): Promise<Group[]> {
    const rows = (await this.deps.store.keyRequests()).filter(isBindingRequest);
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
    for (const v of ready.venues) this.deps.venues.set(v.name, v.venue);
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
    const slots = (about?.slots ?? []).map((slot) => {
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
      return {
        slot,
        fingerprint: fp(keyId),
        uid: reported?.uid ?? "",
        okxLabel: reported?.okx_label ?? "",
        replaces,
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
    if (Date.parse(body.expires_at) <= this.deps.now().getTime()) return no("expired");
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
    const swap = this.swapRefusal(body.strategy, verified.slots);
    if (swap !== null) return no(swap, true);
    return { ok: true, v: verified };
  }

  /**
   * Orders at the venue are queried and canceled with the key that placed them: that another
   * key of the same subaccount can do so is not verified. So while an order of the strategy is
   * at the venue, a slot keeps the key it was last bound to, and one never bound (its key, if
   * any, came by key request version 2) is not bound at all.
   */
  private swapRefusal(strategy: string, slots: { slot: string; entry: LibraryEntry }[]) {
    if (!this.deps.ordersAtVenue(strategy)) return null;
    for (const { slot, entry } of slots) {
      const last = this.book.get(slotKey(strategy, slot));
      if (last === undefined || last.keyId !== entry.keyId) {
        return `an order of ${strategy} is at the venue: slot ${slot} keeps its key until none is`;
      }
    }
    return null;
  }

  /** After the hold: every check again, then each key with the venue, all or none. */
  private async apply(g: Group): Promise<{ ok: boolean; message: string }> {
    const verdict = await this.verify(g);
    if (!verdict.ok) return { ok: false, message: `refused: ${verdict.reason}` };
    const { manifest, slots } = verdict.v;
    const body = g.rows[0]?.body as KeyBindingBody;
    const now = this.deps.now();
    const ready: Ready = { rows: [], entries: [], venues: [], replaced: [] };
    for (const { slot, entry } of slots) {
      const key = this.open(entry);
      const venue = this.deps.venues.venueFor(key);
      const config = await venue.accountConfig();
      const refusal = this.fits(config, manifest);
      if (refusal !== null || config === null) {
        if (refusal === NO_ANSWER) this.signed.delete(g.id);
        return {
          ok: false,
          message: `trade key ${fp(entry.keyId)} refused: ${refusal ?? NO_ANSWER}`,
        };
      }
      const before = this.active(body.strategy, slot);
      if (before !== null && before.keyId !== entry.keyId) ready.replaced.push(before.keyId);
      ready.rows.push({
        strategy: body.strategy,
        slot,
        keyId: entry.keyId,
        request: g.id,
        boundAt: now,
        endedAt: null,
        ended: null,
      });
      // A key the venue refused before is back in use only by this, a new binding.
      ready.entries.push({
        ...entry,
        state: "stored",
        reported: reportedOf(config),
        checkedAt: now,
        reason: null,
      });
      ready.venues.push({ name: keyName(manifest.subaccount, slot), venue });
    }
    this.ready.set(g.id, ready);
    const names = slots.map((s) => `${s.slot} (${fp(s.entry.keyId)})`).join(", ");
    return { ok: true, message: `bound ${names} of ${body.strategy}` };
  }

  /** Why the venue's answer rules the key out of a slot of `manifest`, or null. */
  private fits(config: KeyConfig | null, manifest: Manifest): string | null {
    if (config === null) return NO_ANSWER;
    const egress = this.deps.egressIps;
    if (egress === null || egress.length === 0) return "the signer's egress IPs are not configured";
    return libraryKeyRefusal(config, egress) ?? accountRefusal(config, manifest.subaccount_uid);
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
      if (this.deps.ordersAtVenue(b.strategy)) continue;
      await this.unbind(b, "unbound: the approved manifest no longer has the slot");
      await this.publishKey(b.keyId);
    }
  }

  /**
   * Asks the venue about every key held, once per interval. A definite refusal takes the key
   * out of use: it can withdraw, is a main account's, is of another account than before or than
   * its slot's subaccount, cannot trade, or is not bound to exactly the egress IPs. Its binding
   * ends and only a new binding (after a new add, if removed) puts it back. A venue that does
   * not answer changes nothing but the status's check time and reason.
   */
  private async recheck(): Promise<void> {
    const now = this.deps.now();
    const every = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
    if (this.lastRecheck !== null && now.getTime() - this.lastRecheck < every) return;
    this.lastRecheck = now.getTime();
    const approved = await this.deps.approved();
    for (const entry of await this.deps.db.libraryEntries()) {
      if (entry.state !== "stored" || entry.sealed === null) continue;
      const bound = this.boundTo(entry.keyId);
      const manifest = bound === null ? undefined : approved[bound.strategy];
      const key = this.open(entry);
      const venue = this.deps.venues.venueFor(key);
      const config = await venue.accountConfig();
      const name = manifest === undefined ? null : keyName(manifest.subaccount, bound?.slot);
      if (config === null) {
        await this.note(entry, "OKX did not answer the last re-check", now);
        continue;
      }
      this.unanswered.delete(entry.keyId);
      const egress = this.deps.egressIps;
      if (egress === null || egress.length === 0) {
        // Not the key's fault: out of use while the signer cannot check it, not refused.
        if (name !== null) this.deps.venues.delete(name);
        await this.note(entry, "the signer's egress IPs are not configured", now);
        continue;
      }
      const before = (entry.reported as { uid?: unknown } | null)?.uid;
      const refusal =
        libraryKeyRefusal(config, egress) ??
        (typeof before === "string" && before !== config.uid
          ? "the key's account (uid) changed"
          : null) ??
        (manifest === undefined ? null : accountRefusal(config, manifest.subaccount_uid));
      const checked: LibraryEntry = { ...entry, reported: reportedOf(config), checkedAt: now };
      if (refusal !== null) {
        const refused: LibraryEntry = { ...checked, state: "venue_refused", reason: refusal };
        if (bound !== null) {
          await this.unbind(bound, `unbound: the venue refused the key: ${refusal}`, {
            library: [refused],
          });
        } else {
          await this.deps.db.commit({ library: [refused] });
        }
        this.deps.alerts.alert(`library key ${fp(entry.keyId)} refused by the venue: ${refusal}`);
        await this.publish(refused);
        continue;
      }
      const fine: LibraryEntry = { ...checked, reason: null };
      await this.deps.db.commit({ library: [fine] });
      // Bound and checked: in use, also when the start could not check it.
      if (name !== null && !this.deps.venues.has(name)) this.deps.venues.set(name, venue);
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
