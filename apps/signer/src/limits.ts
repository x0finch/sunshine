// Tunables (#72): a human sets one of a live strategy's numeric limits below its approved
// manifest's value, or back up to it (contracts/schemas/limit_change.schema.json). The
// manifest's value is the cap; what the signer enforces for new positions is the value in
// force, kept in its own database (tuned_limits) for the live version the change names.
//
// A change that lowers the value in force needs no signature: the console appends it and it
// applies here at once, because tightening only reduces risk. Anything that would leave the
// value higher than the one in force is a raise, whatever the row says or is missing: only a
// passkey-signed change raises, never above the cap. The signer verifies the passkey itself and
// holds a raise like every other passkey-approved act here, with undo and apply now in Telegram,
// and with undo in the console (request_undos). A lowering of a value never stops a reducing
// order: closes, reprices of closes and cancels are checked against the manifest's value
// (signer.ts).
//
// Changes are read in order from a position kept in the signer's database. A raise still in its
// hold keeps that position before it, so a restart holds it again in full. When the database
// is lost the position starts again from the first change: the lowerings apply again, and a
// raise is refused while the signer is tighten-only, so an applied raise is never applied a
// second time from the item store. A lowering that only a raise had passed is then refused
// too: the value comes back at the lower one, never higher.
//
// The values in force are reported to the console (limits_in_force), which shows them and
// never works them out itself.
import { compareDecimal } from "./checks.ts";
import type { RequestOutcome } from "./close-request.ts";
import { MAX_LIFETIME_MS } from "./close-request.ts";
import { TUNABLE, limitChangeProblems } from "./contracts.ts";
import type { LimitChangeBody, ManifestLimits, Tunable } from "./contracts.ts";
import { HoldClock, tapped } from "./hold.ts";
import { verifyApproval } from "./passkey.ts";
import type { Assertion, PasskeyConfig } from "./passkey.ts";
import type { Alerts } from "./ports.ts";
import { shortCode } from "./shortcode.ts";
import type { TunedRow } from "./state/db.ts";
import type { Bot } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import * as zh from "./zh.ts";

export interface StoredLimitChange {
  pos: number;
  id: string;
  body: unknown;
  /** The passkey's assertion over the id; null for an unsigned lowering. */
  assertion: Assertion | null;
}

/** The value in force of one limit of one live strategy, as the signer reports it. */
export interface InForce {
  strategy: string;
  limit: Tunable;
  /** The hash of the approved manifest of the live version it belongs to. */
  manifest: string;
  value: string;
  /** manifest: the approved value; console: an unsigned lowering; passkey: a signed change. */
  setBy: "manifest" | "console" | "passkey";
  /** The limit change that set it; null for the manifest's own value. */
  request: string | null;
  setAt: Date | null;
}

/** The signer's share of the item store's limit changes. */
export interface LimitChangeStore {
  limitChangesAfter(pos: number): Promise<StoredLimitChange[]>;
  /** Which of these requests a human undid (request_undos). */
  undone(ids: string[]): Promise<Set<string>>;
  recordUndo(id: string, by: string): Promise<void>;
  recordOutcome(outcome: RequestOutcome): Promise<void>;
  /** Reports the values in force, replacing the earlier rows of the same strategy and limit. */
  publishLimits(rows: InForce[]): Promise<void>;
}

/** What a limit change needs of the signer. */
export interface Tunables {
  readonly halted: string | null;
  readonly tightenOnly: string | null;
  /** The strategy's live version (its manifest's hash), "live" without one, or null. */
  version(strategy: string): string | null;
  /** The approved manifest's limits of a strategy live by version 2, or null. */
  caps(strategy: string): ManifestLimits | null;
  /** The live strategies by version 2: those with limits to report. */
  tunable(): string[];
  /** The strategy's tuned limits for its live version: those set by a change. */
  tuned(strategy: string): Partial<Record<Tunable, TunedRow>>;
  /** The last limit change settled, as the signer's database holds it. */
  readonly limitPos: number;
  /** Commits tuned limits and the position together; both or neither. */
  tune(rows: TunedRow[], limitPos?: number): Promise<void>;
}

export interface LimitDeps {
  store: LimitChangeStore;
  signer: Tunables;
  /** The used ids of signed changes, durable in the signer's own database. */
  vault: Pick<Vault, "used" | "markUsed">;
  passkey: PasskeyConfig | null;
  alerts: Alerts;
  now: () => Date;
  telegram?: Bot | null;
  holdMs: number;
}

type Change = {
  pos: number;
  id: string;
  body: LimitChangeBody;
  /** For a raise in its hold: the value in force when it was taken into the hold. */
  from?: string;
};

/** The approved value of a limit, as a decimal string. */
const capOf = (caps: ManifestLimits, limit: Tunable): string => String(caps[limit]);

const strategyOf = (body: unknown): string => {
  const s = (body as { strategy?: unknown } | null)?.strategy;
  return typeof s === "string" ? s : "?";
};

export class SignerLimits {
  private readonly deps: LimitDeps;
  private readonly clock: HoldClock;
  /** Raises in their hold; in memory only, so a restart holds them in full again. */
  private readonly held = new Map<string, Change>();
  private pos: number | null = null;
  /** What was last reported, by strategy and limit, so that only changes are written. */
  private readonly reported = new Map<string, string>();

  constructor(deps: LimitDeps) {
    this.deps = deps;
    this.clock = new HoldClock(
      () => deps.now().getTime(),
      () => deps.holdMs,
    );
  }

  /** Whether a raise with this id is in its hold here; its taps belong to this. */
  holds(id: string): boolean {
    return this.clock.holds(id);
  }

  /** The value in force of each tunable limit of a strategy live by version 2, or null. */
  inForce(strategy: string): InForce[] | null {
    const s = this.deps.signer;
    const caps = s.caps(strategy);
    const version = s.version(strategy);
    if (caps === null || version === null) return null;
    const tuned = s.tuned(strategy);
    return TUNABLE.map((limit) => {
      const t = tuned[limit];
      return t === undefined
        ? {
            strategy,
            limit,
            manifest: version,
            value: capOf(caps, limit),
            setBy: "manifest" as const,
            request: null,
            setAt: null,
          }
        : { ...t };
    });
  }

  async tick(): Promise<void> {
    const bot = this.deps.telegram;
    for (const tap of bot?.takeTaps((id) => this.clock.holds(id)) ?? []) {
      const r = this.held.get(tap.id);
      if (r === undefined) continue;
      if (tapped(tap) === "NOW") {
        bot?.answer(tap.callbackId, zh.TAP.applying);
        await this.release(r);
      } else {
        bot?.answer(tap.callbackId, zh.TAP.undone);
        try {
          await this.deps.store.recordUndo(r.id, "telegram");
        } catch (e) {
          this.deps.alerts.alert(
            `limit change ${r.id.slice(0, 12)}: undo not recorded: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        await this.done(r, "undone", "undone in Telegram");
      }
    }
    this.pos ??= this.deps.signer.limitPos;
    for (const row of await this.deps.store.limitChangesAfter(this.pos)) {
      this.pos = Math.max(this.pos, row.pos);
      if (this.held.has(row.id)) continue;
      // A signed change acts once; an unsigned lowering read again changes nothing new.
      if (row.assertion !== null && (await this.deps.vault.used(row.id))) continue;
      await this.arrive(row);
    }
    if (this.held.size > 0) {
      const undone = await this.deps.store.undone([...this.held.keys()]);
      for (const id of undone) {
        const r = this.held.get(id);
        if (r !== undefined) await this.done(r, "undone", "undone in the console");
      }
    }
    for (const r of [...this.held.values()]) if (this.clock.ended(r.id)) await this.release(r);
    await this.keepPosition();
    await this.report();
  }

  /** A change read for the first time: applied, held or refused. */
  private async arrive(row: StoredLimitChange): Promise<void> {
    const problems = limitChangeProblems({ id: row.id, body: row.body });
    if (problems.length > 0) {
      await this.refuse(row, `does not match the contract (${problems[0]})`);
      return;
    }
    const c: Change = { pos: row.pos, id: row.id, body: row.body as LimitChangeBody };
    const b = c.body;
    const why = this.versionRefusal(b);
    if (why !== null) {
      await this.refuse(row, why);
      return;
    }
    const current = this.current(b.strategy, b.limit);
    const raises = compareDecimal(b.value, current) > 0;
    const expires = Date.parse(b.expires_at);
    const now = this.deps.now().getTime();
    if (!raises) {
      // A lowering applies whenever it is read, signed or not, late or after the database is
      // lost: only a raise waits on its signature. A valid signature only names who set it.
      const signed =
        row.assertion !== null &&
        expires > now &&
        expires - now <= MAX_LIFETIME_MS &&
        (await verifyApproval(row.id, row.assertion, this.deps.passkey));
      if (signed) await this.deps.vault.markUsed(row.id, b.expires_at);
      await this.apply(c, signed ? "passkey" : "console");
      return;
    }
    if (row.assertion === null) {
      await this.refuse(row, `a raise needs the passkey: ${b.limit} is ${current} in force`);
      return;
    }
    if (expires <= now) {
      // Read again after a restart, or late: nobody waits on it any more.
      await this.deps.vault.markUsed(row.id, b.expires_at);
      await this.record(row.id, b.strategy, "expired", null);
      return;
    }
    if (expires - now > MAX_LIFETIME_MS) {
      await this.refuse(row, "expires too late");
      return;
    }
    if (!(await verifyApproval(row.id, row.assertion, this.deps.passkey))) {
      await this.refuse(row, "passkey did not verify");
      return;
    }
    const refusal = this.raiseRefusal(b);
    if (refusal !== null) {
      await this.refuse(row, refusal);
      return;
    }
    for (const other of this.held.values()) {
      if (other.body.strategy === b.strategy && other.body.limit === b.limit) {
        await this.refuse(row, `another change of ${b.limit} for ${b.strategy} is in its hold`);
        return;
      }
    }
    c.from = current;
    this.held.set(c.id, c);
    this.clock.start(c.id);
    const text = zh.limitConfirm(
      shortCode(c.id),
      b.strategy,
      b.limit,
      current,
      b.value,
      this.clock.seconds,
    );
    const bot = this.deps.telegram;
    if (bot != null) bot.confirm(c.id, text, zh.REQUEST_BUTTONS);
    else this.deps.alerts.alert(text);
  }

  /**
   * The hold of a raise ended or apply now was tapped: applied if nothing changed meanwhile. A
   * value in force other than the one the raise was held from means a change came after it: the
   * later instruction stands, and the raise is refused.
   */
  private async release(c: Change): Promise<void> {
    if (Date.parse(c.body.expires_at) <= this.deps.now().getTime()) {
      await this.done(c, "expired", "expired in its hold");
      return;
    }
    const b = c.body;
    const moved =
      c.from !== undefined && compareDecimal(this.current(b.strategy, b.limit), c.from) !== 0;
    const why =
      this.versionRefusal(b) ??
      (moved ? `${b.limit} changed during the hold` : null) ??
      this.raiseRefusal(b);
    if (why !== null) {
      await this.done(c, "refused", why);
      return;
    }
    await this.deps.signer.tune([this.row(c, "passkey")]);
    await this.done(c, "applied", `${c.body.strategy}: ${c.body.limit} ${c.body.value}`);
  }

  /**
   * A lowering, or a signed change that does not raise: in force at once. A raise of the same
   * limit still in its hold came before it, so this later instruction overtakes it: the raise is
   * refused now, whatever value it would have left, so that a restart, which reads both again in
   * order, ends the same way.
   */
  private async apply(c: Change, by: TunedRow["setBy"]): Promise<void> {
    // The position moves with it, unless a raise before it is still in its hold.
    await this.deps.signer.tune([this.row(c, by)], this.held.size === 0 ? c.pos : undefined);
    await this.record(c.id, c.body.strategy, "applied", null);
    const b = c.body;
    for (const raise of [...this.held.values()]) {
      if (raise.body.strategy === b.strategy && raise.body.limit === b.limit && raise.pos < c.pos) {
        await this.done(raise, "refused", `${b.limit} changed during the hold`);
      }
    }
    const text = zh.limitLowered(shortCode(c.id), b.strategy, b.limit, b.value);
    if (this.deps.telegram != null) this.deps.telegram.send(text);
    else this.deps.alerts.alert(text);
  }

  private row(c: Change, by: TunedRow["setBy"]): TunedRow {
    return {
      strategy: c.body.strategy,
      limit: c.body.limit,
      manifest: c.body.manifest,
      value: c.body.value,
      setBy: by,
      request: c.id,
      setAt: this.deps.now(),
    };
  }

  /** The value in force now: the tuned one for this version, else the manifest's. */
  private current(strategy: string, limit: Tunable): string {
    const s = this.deps.signer;
    const t = s.tuned(strategy)[limit];
    const caps = s.caps(strategy);
    return t?.value ?? (caps === null ? "0" : capOf(caps, limit));
  }

  /** Why a change does not fit the strategy's live version, or null. */
  private versionRefusal(b: LimitChangeBody): string | null {
    const version = this.deps.signer.version(b.strategy);
    if (version === null) return `${b.strategy} is not live at the signer`;
    if (this.deps.signer.caps(b.strategy) === null) {
      return `${b.strategy} has no approved manifest to tune`;
    }
    if (version !== b.manifest) return `names another version of ${b.strategy}`;
    return null;
  }

  /** Why a raise may not go ahead now, or null. */
  private raiseRefusal(b: LimitChangeBody): string | null {
    const s = this.deps.signer;
    if (s.halted !== null) return `the signer is halted (${s.halted}); see docs/signer.md`;
    // After its records were lost, nothing here may raise a limit again.
    if (s.tightenOnly !== null) return `the signer is tighten-only (${s.tightenOnly})`;
    const caps = s.caps(b.strategy);
    if (caps === null) return `${b.strategy} has no approved manifest to tune`;
    const cap = capOf(caps, b.limit);
    if (compareDecimal(b.value, cap) > 0) {
      return `${b.value} is over the approved ${b.limit} of ${cap}`;
    }
    return null;
  }

  private async refuse(row: StoredLimitChange, why: string): Promise<void> {
    if (row.assertion !== null) await this.deps.vault.markUsed(row.id, this.expiry(row));
    this.deps.alerts.alert(`limit change ${row.id.slice(0, 12)}: refused: ${why}`);
    await this.record(row.id, strategyOf(row.body), "refused", why);
  }

  private async done(c: Change, kind: RequestOutcome["outcome"], detail: string) {
    this.held.delete(c.id);
    this.clock.follow(c.id, false);
    await this.deps.vault.markUsed(c.id, c.body.expires_at);
    const text = zh.requestOutcome(shortCode(c.id), kind === "expired" ? "refused" : kind, detail);
    const bot = this.deps.telegram;
    if (bot != null && bot.confirmed(c.id)) bot.settle(c.id, text);
    else this.deps.alerts.alert(`limit change ${c.id.slice(0, 12)}: ${kind}: ${detail}`);
    await this.record(c.id, c.body.strategy, kind, kind === "refused" ? detail : null);
  }

  /**
   * Moves the durable position past every change settled: up to the first raise still in its
   * hold, or to the last change read when none is.
   */
  private async keepPosition(): Promise<void> {
    if (this.pos === null) return;
    const held = [...this.held.values()].map((c) => c.pos);
    const settled = held.length === 0 ? this.pos : Math.min(...held) - 1;
    if (settled > this.deps.signer.limitPos) await this.deps.signer.tune([], settled);
  }

  /** Reports the values in force that changed since the last report. Display only. */
  private async report(): Promise<void> {
    const rows: InForce[] = [];
    for (const strategy of this.deps.signer.tunable()) {
      for (const r of this.inForce(strategy) ?? []) {
        const key = `${r.strategy}\n${r.limit}`;
        const seen = JSON.stringify([r.manifest, r.value, r.setBy, r.request, r.setAt]);
        if (this.reported.get(key) !== seen) rows.push(r);
      }
    }
    if (rows.length === 0) return;
    try {
      await this.deps.store.publishLimits(rows);
      for (const r of rows) {
        this.reported.set(
          `${r.strategy}\n${r.limit}`,
          JSON.stringify([r.manifest, r.value, r.setBy, r.request, r.setAt]),
        );
      }
    } catch (e) {
      this.deps.alerts.alert(
        `limits in force not reported: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** Display only: a record that cannot be written is alerted and changes nothing here. */
  private async record(
    request: string,
    strategy: string,
    outcome: RequestOutcome["outcome"],
    reason: string | null,
  ): Promise<void> {
    try {
      await this.deps.store.recordOutcome({
        request,
        strategy,
        outcome,
        reason: reason === null ? null : reason.slice(0, 500),
      });
    } catch (e) {
      this.deps.alerts.alert(
        `limit change ${request.slice(0, 12)}: outcome not recorded: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private expiry(row: StoredLimitChange): string {
    const at = (row.body as { expires_at?: unknown } | null)?.expires_at;
    return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : "9999-12-31T23:59:59Z";
  }
}
