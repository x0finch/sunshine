// A human's passkey-approved resume of the signer from tighten-only (resume.schema.json, target
// "signer"). Tighten-only has no other way back. A resume loosens, so it passes through the same
// hold as every other passkey-approved act here: the Telegram message with the short code and
// the reason, undo and apply now; an undo in the console (request_undos, #72) ends it too. Each request acts once: its id is kept with the other used
// request ids in the signer's own database. A halted signer (receipt chain broken) is never
// resumed this way.
import { setup, transition, type SnapshotFrom } from "xstate";
import { resumeProblems, signerState, type ResumeBody, type SignerState } from "./contracts.ts";
import { HOLD, holding, HoldClock, tapped } from "./hold.ts";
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
  publishStatus(state: SignerState, reason: string): Promise<void>;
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

// Also the bound on a replay once the signer's own database, and the used request ids in it,
// were lost.
const MAX_LIFETIME_MS = 15 * 60 * 1000;
// A row with no expiry of its own keeps its used mark for good: a mark that was pruned would let
// the same row be refused and alerted again.
const NEVER_PRUNED = "9999-12-31T23:59:59Z";

type Signed = { id: string; body: Extract<ResumeBody, { target: "signer" }> };

/**
 * What happens to one resume request. RELEASE: the hold ended or apply now was tapped, and the
 * signer left tighten-only for the reason the human saw. DECLINE: the checks made at release
 * failed (halted since, or tighten-only now for another reason).
 */
export type ResumeEvent =
  | { type: "VERIFIED" }
  | { type: "REFUSED"; reason: string }
  | { type: "RELEASE" }
  | { type: "UNDO"; where: "Telegram" | "the console" }
  | { type: "EXPIRE" }
  | { type: "DECLINE"; reason: string };

/** How a resume ended, as the request's Telegram message is edited to say. */
export type ResumeOutcome = "applied" | "undone" | "refused";

const held = holding({
  RELEASE: {
    target: "applied",
    actions: {
      type: "end",
      params: { outcome: "applied", detail: "the signer left tighten-only" },
    },
  },
  UNDO: {
    target: "undone",
    actions: {
      type: "end",
      params: ({ event }: { event: ResumeEvent }) => ({
        outcome: "undone" as const,
        detail: event.type === "UNDO" ? `undone in ${event.where}` : "undone",
      }),
    },
  },
  EXPIRE: {
    target: "refused",
    actions: { type: "end", params: { outcome: "refused", detail: "expired" } },
  },
} as const);

/**
 * One resume request, from the item store to applied, undone or refused: the same hold as an
 * order's and a registration's. Pure, like theirs: the runtime performs the named effects.
 */
export const resumeMachine = setup({
  types: { events: {} as ResumeEvent },
  actions: {
    // Before the hold: marked used and alerted; nothing was shown in Telegram.
    refuse: (_, _params: { reason: string }) => {},
    notify: (_, _params: { kind: "confirm" }) => {},
    // Marked used, and told where the request was shown.
    end: (_, _params: { outcome: ResumeOutcome; detail: string }) => {},
  },
}).createMachine({
  id: "resume",
  initial: "received",
  states: {
    received: {
      on: {
        VERIFIED: "holding",
        REFUSED: {
          target: "refused",
          actions: { type: "refuse", params: ({ event }) => ({ reason: event.reason }) },
        },
      },
    },
    holding: {
      ...held,
      on: {
        ...held.on,
        DECLINE: {
          target: "refused",
          actions: {
            type: "end",
            params: ({ event }) => ({
              outcome: "refused" as const,
              detail: event.type === "DECLINE" ? event.reason : "",
            }),
          },
        },
      },
    },
    applied: { type: "final" },
    undone: { type: "final" },
    refused: { type: "final" },
  },
});

interface Tracked {
  row: StoredResume;
  state: SnapshotFrom<typeof resumeMachine>;
}

export class SignerResumes {
  private readonly deps: ResumeDeps;
  private readonly clock: HoldClock;
  /** Requests in their hold; in memory only, so a restart holds them in full again. */
  private readonly held = new Map<string, Tracked>();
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
      const t = this.held.get(tap.id);
      if (t === undefined) continue;
      if (tapped(tap) === "NOW") {
        bot?.answer(tap.callbackId, zh.TAP.applying);
        await this.release(t);
      } else {
        bot?.answer(tap.callbackId, zh.TAP.undone);
        try {
          // Recorded, so the console stops counting down too.
          await this.deps.store.recordUndo(t.row.id, "telegram");
        } catch (e) {
          this.deps.alerts.alert(
            `resume ${t.row.id.slice(0, 12)}: undo not recorded: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        await this.step(t, { type: "UNDO", where: "Telegram" });
      }
    }
    for (const row of await this.deps.store.resumes()) {
      if (this.held.has(row.id) || (await this.deps.vault.used(row.id))) continue;
      // Every row is read on every tick, and used marks are pruned at expiry: an old request
      // nobody waits on any more is passed over without a word.
      if (Date.parse(this.expiry(row)) <= this.deps.now().getTime()) continue;
      const t: Tracked = { row, state: resumeMachine.resolveState({ value: "received" }) };
      const refusal = await this.verify(row);
      await this.step(
        t,
        refusal === null ? { type: "VERIFIED" } : { type: "REFUSED", reason: refusal },
      );
    }
    if (this.held.size > 0) {
      for (const id of await this.deps.store.undone([...this.held.keys()])) {
        const t = this.held.get(id);
        if (t !== undefined) await this.step(t, { type: "UNDO", where: "the console" });
      }
    }
    for (const t of [...this.held.values()]) if (this.clock.ended(t.row.id)) await this.release(t);
    await this.publish();
  }

  /** The hold ended or apply now was tapped: the signer leaves tighten-only if nothing changed. */
  private async release(t: Tracked): Promise<void> {
    if (Date.parse(this.signed(t).body.expires_at) <= this.deps.now().getTime()) {
      await this.step(t, { type: "EXPIRE" });
      return;
    }
    const why =
      this.haltedReason() ?? (await this.deps.signer.leaveTightenOnly(this.signed(t).body.seen));
    await this.step(t, why === null ? { type: "RELEASE" } : { type: "DECLINE", reason: why });
  }

  /** One transition of the resume machine, then its effects, in order. */
  private async step(t: Tracked, event: ResumeEvent): Promise<void> {
    const [next, actions] = transition(resumeMachine, t.state, event);
    t.state = next;
    const id = t.row.id;
    const inHold = next.matches(HOLD);
    if (inHold) this.held.set(id, t);
    else this.held.delete(id);
    this.clock.follow(id, inHold);
    const bot = this.deps.telegram;
    for (const a of actions) {
      if (a.type === "refuse") {
        const { reason } = a.params as { reason: string };
        // Marked used: a refused request is never retried; the human asks again with a new one.
        await this.deps.vault.markUsed(id, this.expiry(t.row));
        this.deps.alerts.alert(`resume ${id.slice(0, 12)}: refused: ${reason}`);
      } else if (a.type === "notify") {
        const text = zh.resumeConfirm(shortCode(id), this.signed(t).body.seen, this.clock.seconds);
        if (bot != null) bot.confirm(id, text, zh.REQUEST_BUTTONS);
        else this.deps.alerts.alert(text);
      } else if (a.type === "end") {
        const { outcome, detail } = a.params as { outcome: ResumeOutcome; detail: string };
        await this.deps.vault.markUsed(id, this.signed(t).body.expires_at);
        const text = zh.requestOutcome(shortCode(id), outcome, detail);
        if (bot != null && bot.confirmed(id)) bot.settle(id, text);
        else this.deps.alerts.alert(`resume ${id.slice(0, 12)}: ${outcome}: ${detail}`);
      }
    }
  }

  /** A request that verified, as the contract says it is. */
  private signed(t: Tracked): Signed {
    return t.row as unknown as Signed;
  }

  private haltedReason(): string | null {
    const halted = this.deps.signer.halted;
    return halted === null
      ? null
      : `the signer is halted (${halted}): stop it, repair the receipt chain, start it again`;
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
    const { state, reason } = signerState(this.deps.signer);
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
