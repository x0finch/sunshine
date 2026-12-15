// Which library key places each strategy's orders. An enable names its trade key; before the
// signer holds the enable it asks OKX about that key again (permissions, bound IPs, and that its
// uid is the subaccount's the enable names), and once the hold ends the key is in use for the
// strategy alone. A disable leaves it only to query and cancel what it placed. Every key of the
// library is asked about again each hour: one the venue no longer allows (it can withdraw, lost
// its IP binding, another account, dead) is out of use until a new add.
import { entryStatus, reportedOf } from "./library.ts";
import {
  accountRefusal,
  libraryKeyRefusal,
  type KeyAnswer,
  type OkxVenue,
  type VenueBook,
} from "./okx.ts";
import type { Alerts, LibraryStatusStore } from "./ports.ts";
import type { LibraryEntry, StateDb, TradeKeyUse } from "./state/db.ts";
import type { Env } from "./types.ts";
import { masterKey, openLibraryKey } from "./vault.ts";

/**
 * How often every library key is asked about again: an hour. The ask is a private call made
 * with the key, which also keeps OKX from deleting a key bound to no IP: it deletes one of
 * those after 14 days without use.
 */
export const DEFAULT_RECHECK_MS = 60 * 60 * 1000;

const NO_ANSWER = "OKX did not answer the key check";

/** The environment a library key last answered in; one checked before 2026-12-12 was demo. */
export function envOfEntry(entry: LibraryEntry): Env {
  const env = (entry.reported as { env?: unknown } | null)?.env;
  return env === "live" ? "live" : "demo";
}

const uidOf = (entry: LibraryEntry): string | null => {
  const uid = (entry.reported as { uid?: unknown } | null)?.uid;
  return typeof uid === "string" ? uid : null;
};

export interface TradeKeysDeps {
  db: StateDb;
  /** SIGNER_MASTER_KEY, hex. */
  masterKey: string;
  venues: VenueBook;
  /** The configured egress IPs, or null when none is. */
  egressIps: readonly string[] | null;
  store: LibraryStatusStore;
  alerts: Alerts;
  now: () => Date;
  /** The trade key of each strategy's last enable, and whether it is enabled now. */
  uses: () => ReadonlyMap<string, TradeKeyUse & { enabled: boolean }>;
  /** Orders of the strategy at the venue or possibly there. */
  ordersAtVenue: (strategy: string) => number;
  recheckMs?: number;
}

export class TradeKeys {
  private readonly deps: TradeKeysDeps;
  private readonly master: Buffer;
  private lastRecheck: number | null = null;
  /** Keys the last re-check could not ask about, alerted once until OKX answers again. */
  private readonly unanswered = new Set<string>();

  constructor(deps: TradeKeysDeps) {
    this.deps = deps;
    this.master = masterKey(deps.masterKey);
  }

  /** The enabled strategy whose trade key this is, or null. */
  boundTo(keyId: string): string | null {
    for (const [strategy, use] of this.deps.uses()) {
      if (use.enabled && use.keyId === keyId) return strategy;
    }
    return null;
  }

  /**
   * Puts each strategy's key in use from the signer's own database, before the signer resumes
   * its orders: an enabled strategy's to place, a taken-off one's to query and cancel. The first
   * re-check, at the first tick, asks OKX about each.
   */
  async start(): Promise<void> {
    const entries = await this.deps.db.libraryEntries();
    for (const [strategy, use] of await this.deps.db.tradeKeyUses()) {
      const entry = entries.find((e) => e.keyId === use.keyId && e.sealed !== null);
      if (entry === undefined) {
        if (use.enabled) this.deps.alerts.alert(`trade key of ${strategy} is not in the library`);
        continue;
      }
      this.deps.venues.set(strategy, this.venueOf(entry, use.env));
      if (!use.enabled || entry.state !== "stored") this.deps.venues.restrict(strategy);
    }
  }

  /**
   * Why an enable may not use this trade key, or null. The key must be stored in the library, a
   * key of the environment the enable chose and of the uid it names, and serve no other enabled
   * strategy. OKX is asked again now: a key that lost its rights since it was added is refused.
   * A strategy whose orders are at the venue keeps its key until they are done.
   */
  async enableRefusal(
    strategy: string,
    keyId: string,
    uid: string,
    env: Env,
  ): Promise<string | null> {
    const entry = (await this.deps.db.libraryEntries()).find((e) => e.keyId === keyId);
    if (entry === undefined || entry.state === "removed" || entry.sealed === null) {
      return "the trade key is not in the library";
    }
    if (entry.state !== "stored") return `the trade key is out of use: ${entry.reason ?? ""}`;
    if (envOfEntry(entry) !== env) return `the trade key is a ${envOfEntry(entry)} key`;
    if (uidOf(entry) !== uid)
      return "the trade key is not of the subaccount the enable names (uid)";
    const other = this.boundTo(keyId);
    if (other !== null && other !== strategy) return `the trade key serves ${other}`;
    const now = this.deps.uses().get(strategy);
    if (now !== undefined && now.keyId !== keyId && this.deps.ordersAtVenue(strategy) > 0) {
      return `orders of ${strategy} placed with its last trade key are still at the venue`;
    }
    const answer = await this.venueOf(entry, env).keyCheck();
    return this.refusalOf(answer, uid);
  }

  /** The enable applied: its trade key places the strategy's orders from now on. */
  async use(strategy: string, keyId: string, env: Env): Promise<void> {
    const entry = (await this.deps.db.libraryEntries()).find((e) => e.keyId === keyId);
    if (entry?.sealed == null) {
      this.deps.alerts.alert(`trade key of ${strategy} is not in the library`);
      return;
    }
    this.deps.venues.set(strategy, this.venueOf(entry, env));
    await this.publish(entry);
  }

  /** Taken off: the key only queries and cancels what it placed. */
  async takeOff(strategy: string, keyId: string): Promise<void> {
    this.deps.venues.restrict(strategy);
    const entry = (await this.deps.db.libraryEntries()).find((e) => e.keyId === keyId);
    if (entry !== undefined) await this.publish(entry);
  }

  /**
   * Why a key may not be removed, or null: it is the trade key of an enabled strategy, or of
   * one taken off whose orders it placed are still at the venue.
   */
  removalRefusal(keyId: string): string | null {
    for (const [strategy, use] of this.deps.uses()) {
      if (use.keyId !== keyId) continue;
      if (use.enabled) return `the key is the trade key of ${strategy}: take it off first`;
      if (this.deps.ordersAtVenue(strategy) > 0) {
        return `orders of ${strategy} placed with the key are still at the venue`;
      }
    }
    return null;
  }

  /** A key removed: no strategy reaches the venue with it any more. */
  removed(keyId: string): void {
    for (const [strategy, use] of this.deps.uses()) {
      if (use.keyId === keyId) this.deps.venues.delete(strategy);
    }
  }

  /** A key added again: an enabled strategy that names it places with it once more. */
  async added(keyId: string): Promise<void> {
    for (const [strategy, use] of this.deps.uses()) {
      if (use.keyId === keyId && use.enabled) await this.use(strategy, keyId, use.env);
    }
  }

  /** Each key of the library, asked about again when the re-check is due. */
  async tick(): Promise<void> {
    const now = this.deps.now();
    const every = this.deps.recheckMs ?? DEFAULT_RECHECK_MS;
    if (this.lastRecheck !== null && now.getTime() - this.lastRecheck < every) return;
    this.lastRecheck = now.getTime();
    for (const entry of await this.deps.db.libraryEntries()) {
      if (entry.state !== "stored" || entry.sealed === null) continue;
      const strategy = this.boundTo(entry.keyId);
      const use = strategy === null ? undefined : this.deps.uses().get(strategy);
      const answer = await this.venueOf(entry, envOfEntry(entry)).keyCheck();
      if (answer.kind === "none") {
        await this.save({
          ...entry,
          checkedAt: now,
          reason: "OKX did not answer the last re-check",
        });
        if (!this.unanswered.has(entry.keyId)) {
          this.unanswered.add(entry.keyId);
          this.deps.alerts.alert(`library key ${fp(entry.keyId)}: OKX did not answer the re-check`);
        }
        continue;
      }
      this.unanswered.delete(entry.keyId);
      const refusal = this.refusalOf(answer, use?.uid ?? null);
      const reported = answer.kind === "config" ? reportedOf(answer.config) : entry.reported;
      if (refusal !== null) {
        await this.save({
          ...entry,
          state: "venue_refused",
          reason: refusal,
          reported,
          checkedAt: now,
        });
        if (strategy !== null) this.deps.venues.restrict(strategy);
        this.deps.alerts.alert(`library key ${fp(entry.keyId)} refused by the venue: ${refusal}`);
        continue;
      }
      await this.save({ ...entry, reported, checkedAt: now, reason: null });
    }
  }

  /** What OKX's answer says against using the key, for the uid its strategy names if any. */
  private refusalOf(answer: KeyAnswer, uid: string | null): string | null {
    if (answer.kind === "none") return NO_ANSWER;
    if (answer.kind === "dead") return answer.reason;
    return (
      libraryKeyRefusal(answer.config, this.deps.egressIps) ??
      (uid === null ? null : accountRefusal(answer.config, uid))
    );
  }

  private venueOf(entry: LibraryEntry, env: Env): OkxVenue {
    if (entry.sealed === null) throw new Error(`library key ${fp(entry.keyId)} is not held`);
    return this.deps.venues.venueFor(openLibraryKey(this.master, entry.sealed, entry.keyId), env);
  }

  private async save(entry: LibraryEntry): Promise<void> {
    await this.deps.db.commit({ library: [entry] });
    await this.publish(entry);
  }

  /** The status the console reads; a copy, so a failure here only alerts. */
  private async publish(e: LibraryEntry): Promise<void> {
    const strategy = this.boundTo(e.keyId);
    const status = entryStatus(e, strategy === null ? null : { strategy });
    try {
      if (status === null) throw new Error("its status is not valid");
      await this.deps.store.publishLibraryStatus(status);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.deps.alerts.alert(`library key ${fp(e.keyId)}: status not reported: ${why}`);
    }
  }
}

const fp = (keyId: string) => keyId.slice(0, 12);
