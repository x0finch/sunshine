// A human's passkey-approved resume of the signer from tighten-only (resume.schema.json, target
// "signer"). Tighten-only has no other way back. A resume loosens, so it passes through the same
// hold as every other passkey-approved act here: the Telegram message with the short code and
// the reason, undo and apply now; an undo in the console (request_undos, #72) ends it too. Each request acts once: its id is kept with the other used
// request ids in the signer's own database. A halted signer (receipt chain broken) is never
// resumed this way.
import { resumeProblems, type ResumeBody } from "./contracts.ts";
import { HoldClock, tapped } from "./hold.ts";
import { verifyApproval, type Assertion, type PasskeyConfig } from "./passkey.ts";
import type { Alerts } from "./ports.ts";
import { shortCode } from "./shortcode.ts";
import type { Bot } from "./telegram.ts";
import type { Vault } from "./vault.ts";
import * as zh from "./zh.ts";

export interface StoredResume {
  pos: number;
  id: string;
  body: unknown;
  assertion: Assertion;
}

/** The signer's share of the item store's resumes, and the status it publishes for the console. */
export interface ResumeStore {
  resumes(): Promise<StoredResume[]>;
  publishStatus(state: "normal" | "tighten_only" | "halted", reason: string): Promise<void>;
  /** Of these request ids, the ones a human undid in the console (#72). */
  undone(ids: string[]): Promise<Set<string>>;
  /** Records an undo; a request undone already keeps its first record. */
  recordUndo(id: string, by: string): Promise<void>;
}

/** What a resume needs of the signer: its state, and the one way out of tighten-only. */
export interface Resumable {
  readonly tightenOnly: string | null;
  readonly halted: string | null;
  /** Leaves tighten-only if it is still for `seen`; why not, otherwise. */
  leaveTightenOnly(seen: string): Promise<string | null>;
}

export interface ResumeDeps {
  store: ResumeStore;
  signer: Resumable;
  /** The used request ids, durable in the signer's own database. */
  vault: Pick<Vault, "used" | "markUsed">;
  passkey: PasskeyConfig | null;
  alerts: Alerts;
  now: () => Date;
  telegram?: Bot | null;
  holdMs: number;
}

const MAX_LIFETIME_MS = 15 * 60 * 1000;
// A row with no expiry of its own keeps its used mark for good: a mark that was pruned would let
// the same row be refused and alerted again.
const NEVER_PRUNED = "9999-12-31T23:59:59Z";

type Signed = { id: string; body: Extract<ResumeBody, { target: "signer" }> };

export class SignerResumes {
  private readonly deps: ResumeDeps;
  private readonly clock: HoldClock;
  /** Requests in their hold; in memory only, so a restart holds them in full again. */
  private readonly held = new Map<string, Signed>();
  private published: string | null = null;

  constructor(deps: ResumeDeps) {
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

  async tick(): Promise<void> {
    await this.publish();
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
          // Recorded, so the console stops counting down too.
          await this.deps.store.recordUndo(r.id, "telegram");
        } catch (e) {
          this.deps.alerts.alert(
            `resume ${r.id.slice(0, 12)}: undo not recorded: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        await this.done(r, "undone", "undone in Telegram");
      }
    }
    for (const row of await this.deps.store.resumes()) {
      if (this.held.has(row.id) || (await this.deps.vault.used(row.id))) continue;
      // Every row is read on every tick, and used marks are pruned at expiry: an old request
      // nobody waits on any more is passed over without a word.
      if (Date.parse(this.expiry(row)) <= this.deps.now().getTime()) continue;
      const refusal = await this.verify(row);
      if (refusal !== null) {
        // Marked used: a refused request is never retried; the human asks again with a new one.
        await this.deps.vault.markUsed(row.id, this.expiry(row));
        this.deps.alerts.alert(`resume ${row.id.slice(0, 12)}: refused: ${refusal}`);
        continue;
      }
      const signed = row as unknown as Signed;
      this.held.set(row.id, signed);
      this.clock.start(row.id);
      const text = zh.resumeConfirm(shortCode(row.id), signed.body.seen, this.clock.seconds);
      if (bot != null) bot.confirm(row.id, text, zh.REQUEST_BUTTONS);
      else this.deps.alerts.alert(text);
    }
    if (this.held.size > 0) {
      for (const id of await this.deps.store.undone([...this.held.keys()])) {
        const r = this.held.get(id);
        if (r !== undefined) await this.done(r, "undone", "undone in the console");
      }
    }
    for (const r of [...this.held.values()]) if (this.clock.ended(r.id)) await this.release(r);
    await this.publish();
  }

  /** The hold ended or apply now was tapped: the signer leaves tighten-only if nothing changed. */
  private async release(r: Signed): Promise<void> {
    if (Date.parse(r.body.expires_at) <= this.deps.now().getTime()) {
      await this.done(r, "refused", "expired");
      return;
    }
    const why = this.haltedReason() ?? (await this.deps.signer.leaveTightenOnly(r.body.seen));
    if (why !== null) await this.done(r, "refused", why);
    else await this.done(r, "applied", "the signer left tighten-only");
  }

  private async done(r: Signed, kind: "applied" | "undone" | "refused", detail: string) {
    this.held.delete(r.id);
    this.clock.follow(r.id, false);
    await this.deps.vault.markUsed(r.id, r.body.expires_at);
    const text = zh.requestOutcome(shortCode(r.id), kind, detail);
    const bot = this.deps.telegram;
    if (bot != null && bot.confirmed(r.id)) bot.settle(r.id, text);
    else this.deps.alerts.alert(`resume ${r.id.slice(0, 12)}: ${kind}: ${detail}`);
  }

  private haltedReason(): string | null {
    const halted = this.deps.signer.halted;
    return halted === null ? null : `the signer is halted (${halted}); see docs/signer.md`;
  }

  /** Every check before the hold: why the request may not be held, or null. */
  private async verify(row: StoredResume): Promise<string | null> {
    const problems = resumeProblems({ id: row.id, body: row.body });
    if (problems.length > 0) return `does not match the contract (${problems[0]})`;
    const body = row.body as ResumeBody;
    if (body.target !== "signer") return "is not for the signer";
    const expires = Date.parse(body.expires_at);
    const now = this.deps.now().getTime();
    if (expires <= now) return "expired";
    if (expires - now > MAX_LIFETIME_MS) return "expires too late";
    const halted = this.haltedReason();
    if (halted !== null) return halted;
    const current = this.deps.signer.tightenOnly;
    if (current === null) return "the signer is not in tighten-only";
    if (current !== body.seen) return `tighten-only is now for: ${current}`;
    if (!(await verifyApproval(row.id, row.assertion, this.deps.passkey))) {
      return "passkey did not verify";
    }
    return null;
  }

  private expiry(row: StoredResume): string {
    const at = (row.body as { expires_at?: unknown } | null)?.expires_at;
    return typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : NEVER_PRUNED;
  }

  /** The signer's state for the console, written when it changes; never read back here. */
  private async publish(): Promise<void> {
    const { halted, tightenOnly } = this.deps.signer;
    const [state, reason] =
      halted !== null
        ? (["halted", halted] as const)
        : tightenOnly !== null
          ? (["tighten_only", tightenOnly] as const)
          : (["normal", ""] as const);
    const key = `${state}\n${reason}`;
    if (key === this.published) return;
    try {
      await this.deps.store.publishStatus(state, reason);
      this.published = key;
    } catch {
      // Off every decision: the console only offers less until it is written.
    }
  }
}
