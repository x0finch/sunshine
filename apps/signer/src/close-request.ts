// "One signature closes" (#72, phase 3): a human's passkey-signed request to close one
// strategy's positions now (close_request.schema.json). The signer verifies the passkey itself
// and holds the request like every other passkey-approved act here, with undo and apply now in
// Telegram. Once in effect, the signer places that strategy's closes, and reprices of them, that
// name the request, without an approval for each: only orders that reduce, and per instrument
// no more than the position the signer's own books hold (signer.ts). It ends when the strategy
// is flat in those books, when the strategy stops being live or its live version changes, or
// after one hour. Opening orders of the strategy are refused meanwhile. The signer also asks the
// venue for the position before each order it lets through, since its books can be wrong.
//
// What the request lists is what the human saw: a check only. When the signer's books do not
// show the same, at arrival or when the hold ends, the request is refused. The request must
// arrive before it expires, at most 15 minutes after it was made. Each id acts once. An effect
// is kept in memory only: a restart ends it, and the closes then wait for an approval each.
//
// An undo needs no signature. The console's undo button records one in request_undos, and so
// does the Telegram button here, so that the supervisor, which holds the same request on its
// own, drops it too.
import { closeRequestProblems, type CloseRequestBody } from "./contracts.ts";
import { HoldClock, tapped } from "./hold.ts";
import { verifyApproval, type Assertion, type PasskeyConfig } from "./passkey.ts";
import type { Alerts } from "./ports.ts";
import { shortCode } from "./shortcode.ts";
import type { Bot } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import * as zh from "./zh.ts";

export interface StoredCloseRequest {
  pos: number;
  id: string;
  body: unknown;
  assertion: Assertion;
}

/** The signer's share of the item store's close requests. */
export interface CloseRequestStore {
  closeRequestsAfter(pos: number): Promise<StoredCloseRequest[]>;
  /** Which of these requests a human undid (request_undos): no signature, recorded. */
  undone(ids: string[]): Promise<Set<string>>;
  /** Records an undo; a request undone already keeps its first record. */
  recordUndo(id: string, by: string): Promise<void>;
  /** Appends what became of a request here, for the console to show; the first record stays. */
  recordOutcome(outcome: RequestOutcome): Promise<void>;
}

/** What became of a request at the signer (request_outcomes), shown in the console only. */
export interface RequestOutcome {
  request: string;
  strategy: string;
  outcome: "applied" | "refused" | "undone" | "expired";
  reason: string | null;
}

/** One position as the signer's own books hold it: filled opens less filled closes. */
export interface BookPosition {
  instrument: string;
  side: "long" | "short";
  contracts: string;
}

/** What a close request needs of the signer. */
export interface Closable {
  readonly halted: string | null;
  /** Why the signer only tightens (its own records were lost or broken), or null. */
  readonly tightenOnly: string | null;
  /** The strategy's live version at the signer (its manifest's hash), or null when not live. */
  version(strategy: string): string | null;
  /** The strategy's positions in the signer's own books, by instrument, unexpired. */
  books(strategy: string): Promise<BookPosition[]>;
}

export interface CloseRequestDeps {
  store: CloseRequestStore;
  signer: Closable;
  /** The used request ids, durable in the signer's own database. */
  vault: Pick<Vault, "used" | "markUsed">;
  passkey: PasskeyConfig | null;
  alerts: Alerts;
  now: () => Date;
  telegram?: Bot | null;
  holdMs: number;
}

/** A request must reach the signer within this long of being made, as elsewhere. */
export const MAX_LIFETIME_MS = 15 * 60 * 1000;
/** In effect, a request lasts until the strategy is flat, or this long at most. */
export const IN_EFFECT_MS = 60 * 60 * 1000;
// A row with no expiry of its own keeps its used mark for good.
const NEVER_PRUNED = "9999-12-31T23:59:59Z";

type Signed = { id: string; body: CloseRequestBody };

interface Effect {
  id: string;
  until: number;
  /** The strategy's live version when the request came into effect. */
  version: string | null;
}

const strategyOf = (body: unknown): string => {
  const s = (body as { strategy?: unknown } | null)?.strategy;
  return typeof s === "string" ? s : "?";
};

const sameBooks = (seen: CloseRequestBody["positions"], books: BookPosition[]): boolean => {
  const key = (p: BookPosition) => `${p.instrument}\n${p.side}\n${p.contracts}`;
  const a = seen.map(key).sort();
  const b = books.map(key).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
};

export class SignerCloses {
  private readonly deps: CloseRequestDeps;
  private readonly clock: HoldClock;
  /** Requests in their hold; in memory only, so a restart holds them in full again. */
  private readonly held = new Map<string, Signed>();
  /** The request in effect for each strategy. */
  private readonly effects = new Map<string, Effect>();
  private pos = 0;

  constructor(deps: CloseRequestDeps) {
    this.deps = deps;
    this.clock = new HoldClock(
      () => deps.now().getTime(),
      () => deps.holdMs,
    );
  }

  /** Whether a request with this id is in its hold here; its taps belong to this. */
  holds(id: string): boolean {
    return this.clock.holds(id);
  }

  /**
   * Whether this request is in effect for this strategy now: the signer places the strategy's
   * closes that name it without an approval each. Past its hour, or once the strategy is no
   * longer live in the same version, it is not, even before the next tick ends it.
   */
  inEffect(id: string, strategy: string): boolean {
    return this.effects.get(strategy)?.id === id && this.current(strategy);
  }

  /** Whether any close request is in effect for this strategy: its opens are refused. */
  closing(strategy: string): boolean {
    return this.effects.has(strategy) && this.current(strategy);
  }

  private current(strategy: string): boolean {
    const e = this.effects.get(strategy);
    if (e === undefined) return false;
    const v = this.deps.signer.version(strategy);
    return this.deps.now().getTime() < e.until && v !== null && v === e.version;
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
          // Undone here all the same; the supervisor then holds it on until its own hold ends.
          this.deps.alerts.alert(
            `close request ${r.id.slice(0, 12)}: undo not recorded: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        await this.done(r, "undone", "undone in Telegram");
      }
    }
    for (const row of await this.deps.store.closeRequestsAfter(this.pos)) {
      this.pos = Math.max(this.pos, row.pos);
      if (this.held.has(row.id) || (await this.deps.vault.used(row.id))) continue;
      // After a restart every row is read again: an old one nobody waits on is passed over.
      if (Date.parse(this.expiry(row)) <= this.deps.now().getTime()) continue;
      const refusal = await this.verify(row);
      if (refusal !== null) {
        // Marked used: a refused request is never retried; the human asks again with a new one.
        await this.deps.vault.markUsed(row.id, this.expiry(row));
        this.deps.alerts.alert(`close request ${row.id.slice(0, 12)}: refused: ${refusal}`);
        await this.record(row.id, strategyOf(row.body), "refused", refusal);
        continue;
      }
      const signed = row as unknown as Signed;
      this.held.set(row.id, signed);
      this.clock.start(row.id);
      const b = signed.body;
      const text = zh.closeConfirm(shortCode(row.id), b.strategy, b.positions, this.clock.seconds);
      if (bot != null) bot.confirm(row.id, text, zh.REQUEST_BUTTONS);
      else this.deps.alerts.alert(text);
    }
    if (this.held.size > 0) {
      const undone = await this.deps.store.undone([...this.held.keys()]);
      for (const id of undone) {
        const r = this.held.get(id);
        if (r !== undefined) await this.done(r, "undone", "undone in the console");
      }
    }
    for (const r of [...this.held.values()]) if (this.clock.ended(r.id)) await this.release(r);
    for (const strategy of [...this.effects.keys()]) await this.settle(strategy);
  }

  /** The hold ended or apply now was tapped: in effect if nothing changed meanwhile. */
  private async release(r: Signed): Promise<void> {
    const now = this.deps.now().getTime();
    if (Date.parse(r.body.expires_at) <= now) {
      await this.done(r, "expired", "expired in its hold");
      return;
    }
    const why = await this.stateRefusal(r.body);
    if (why !== null) {
      await this.done(r, "refused", why);
      return;
    }
    const version = this.deps.signer.version(r.body.strategy);
    this.effects.set(r.body.strategy, { id: r.id, until: now + IN_EFFECT_MS, version });
    await this.done(r, "applied", `${r.body.strategy}: closes go without an approval each`);
  }

  private async done(r: Signed, kind: RequestOutcome["outcome"], detail: string) {
    this.held.delete(r.id);
    this.clock.follow(r.id, false);
    await this.deps.vault.markUsed(r.id, r.body.expires_at);
    // Telegram's words for an expired request are those of a refused one.
    const code = shortCode(r.id);
    const text =
      kind === "undone"
        ? zh.closeUndone(code, detail === "undone in Telegram" ? "Telegram" : "控制台")
        : zh.requestOutcome(code, kind === "expired" ? "refused" : kind, detail);
    const bot = this.deps.telegram;
    if (bot != null && bot.confirmed(r.id)) bot.settle(r.id, text);
    else this.deps.alerts.alert(`close request ${r.id.slice(0, 12)}: ${kind}: ${detail}`);
    await this.record(r.id, r.body.strategy, kind, kind === "refused" ? detail : null);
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
        `close request ${request.slice(0, 12)}: outcome not recorded: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * Ends the strategy's effect when its hour has passed, the strategy is no longer live in the
   * version it was, or it is flat in the signer's books.
   */
  private async settle(strategy: string): Promise<void> {
    const e = this.effects.get(strategy);
    if (e === undefined) return;
    const version = this.deps.signer.version(strategy);
    const why =
      this.deps.now().getTime() >= e.until
        ? "hour"
        : version === null || version !== e.version
          ? "stopped"
          : (await this.deps.signer.books(strategy)).length === 0
            ? "flat"
            : null;
    if (why === null) return;
    this.effects.delete(strategy);
    const text = zh.closeEnded(shortCode(e.id), why);
    if (this.deps.telegram != null) this.deps.telegram.send(text);
    else this.deps.alerts.alert(text);
  }

  /** What in the signer's state refuses the request now, or null. */
  private async stateRefusal(body: CloseRequestBody): Promise<string | null> {
    const s = this.deps.signer;
    if (s.halted !== null) return `the signer is halted (${s.halted}); see docs/signer.md`;
    // After its own records were lost, the books come from records it could not verify.
    if (s.tightenOnly !== null) return `the signer is tighten-only (${s.tightenOnly})`;
    if (s.version(body.strategy) === null) return `${body.strategy} is not live at the signer`;
    await this.settle(body.strategy);
    if (this.effects.has(body.strategy)) {
      return `a close request is already in effect for ${body.strategy}`;
    }
    if (!sameBooks(body.positions, await s.books(body.strategy))) {
      return "the positions shown are not those in the signer's books";
    }
    return null;
  }

  /** Every check before the hold: why the request may not be held, or null. */
  private async verify(row: StoredCloseRequest): Promise<string | null> {
    const problems = closeRequestProblems({ id: row.id, body: row.body });
    if (problems.length > 0) return `does not match the contract (${problems[0]})`;
    const body = row.body as CloseRequestBody;
    const expires = Date.parse(body.expires_at);
    const now = this.deps.now().getTime();
    if (expires <= now) return "expired";
    if (expires - now > MAX_LIFETIME_MS) return "expires too late";
    for (const other of this.held.values()) {
      if (other.body.strategy === body.strategy) {
        return `another close request for ${body.strategy} is in its hold`;
      }
    }
    const why = await this.stateRefusal(body);
    if (why !== null) return why;
    if (!(await verifyApproval(row.id, row.assertion, this.deps.passkey))) {
      return "passkey did not verify";
    }
    return null;
  }

  private expiry(row: StoredCloseRequest): string {
    const at = (row.body as { expires_at?: unknown } | null)?.expires_at;
    return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : NEVER_PRUNED;
  }
}
