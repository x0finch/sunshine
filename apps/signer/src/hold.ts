// The hold an approval passes through before the signer acts on it, the same for an item, a
// strategy registration and a trade key: approved by passkey, held for the configured time,
// then applied, or undone by the human, or applied now, or expired. One state fragment, used
// by the order, registration and key machines; the Telegram buttons and the hold's timer
// attach to it here.
import type { Tap } from "./telegram.ts";

/** The state every machine names its hold by; the runtime times whatever is in it. */
export const HOLD = "holding";

/**
 * What a hold answers to. RELEASE: the hold ended or place now was tapped, and the runtime's
 * checks passed once more. UNDO: the human took the approval back. EXPIRE: what was approved
 * expired before it could be applied.
 */
export type HoldEvent = { type: "RELEASE" } | { type: "UNDO" } | { type: "EXPIRE" };

/**
 * The hold as a state: entering it sends the message with the two buttons, which is also when
 * its timer starts. Each machine says where each way out leads and what it records on the way.
 */
export function holding<const R, const U, const E>(on: { RELEASE: R; UNDO: U; EXPIRE: E }) {
  return {
    entry: { type: "notify", params: { kind: "confirm" } },
    on,
  } as const;
}

/**
 * When each hold ends. In memory only: after a restart the full hold starts again, so it never
 * gets shorter by accident.
 */
export class HoldClock {
  private readonly until = new Map<string, number>();
  private readonly now: () => number;
  private readonly ms: () => number;

  constructor(now: () => number, ms: () => number) {
    this.now = now;
    this.ms = ms;
  }

  get seconds(): number {
    return this.ms() / 1000;
  }

  /** Starts the hold of `id` in full: when it is entered, and again after a restart. */
  start(id: string): void {
    this.until.set(id, this.now() + this.ms());
  }

  /** Follows a machine: timed while it is in its hold, forgotten once it leaves. */
  follow(id: string, inHold: boolean): void {
    if (!inHold) this.until.delete(id);
    else if (!this.until.has(id)) this.start(id);
  }

  /** When the hold of `id` ends, in milliseconds; undefined when it is not in one. */
  ends(id: string): number | undefined {
    return this.until.get(id);
  }

  holds(id: string): boolean {
    return this.until.has(id);
  }

  /** Whether the hold of `id` has run its full time; one that is not timed here is over. */
  ended(id: string): boolean {
    return this.now() >= (this.until.get(id) ?? 0);
  }
}

/**
 * A tap on one of the hold's buttons, as what it asks for. Place now is a RELEASE only once the
 * runtime's checks pass again, so it is named apart from the event.
 */
export const tapped = (tap: Tap): "UNDO" | "NOW" => (tap.kind === "undo" ? "UNDO" : "NOW");
