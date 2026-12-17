// A human's press of a strategy's command, built and hashed in this browser before the
// passkey signs its id (contracts/schemas/command_request.schema.json). The supervisor verifies
// the passkey itself, holds the press for undo, then hands it to the strategy, whose callback
// decides what it means and answers; any order it places waits for the human at the signer. The
// console only stores the press, and stores an undo without a signature. Pause, resume and close
// are the platform's default commands, pressed the same way.
import type { CommandReply } from "@sunshine/signer/contracts";
import { itemHash } from "./item-hash";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration";

export type CommandRequestBody = {
  version: 1;
  type: "command_request";
  strategy: string;
  command: string;
  data: string | null;
  /** What the human saw and pressed, as the strategy worded it. */
  text: string;
  nonce: string;
  expires_at: string;
};

export interface Signed<B> {
  id: string;
  body: B;
}

export async function buildCommandRequest(
  strategy: string,
  command: string,
  data: string | null,
  text: string,
  fresh: Fresh = {},
): Promise<Signed<CommandRequestBody>> {
  const body: CommandRequestBody = {
    version: 1,
    type: "command_request",
    strategy,
    command,
    data,
    text: text.slice(0, 200),
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

/** Who holds a request and appends what became of it (request_outcomes). */
export type Writer = "supervisor";

/** What became of a held request (contracts/request_outcomes.json). */
export interface Outcome {
  outcome: "applied" | "refused" | "undone" | "expired";
  reason: string | null;
  at: string;
}

/** A press the console has stored, its hold and what became of it, as the run page shows it. */
export interface HeldRequest {
  id: string;
  command: string;
  data: string | null;
  /** What the human pressed, as the strategy worded it. */
  text: string;
  /** When the console stored it. */
  at: string;
  /** When the human's signature stops counting: no holder takes it, or says anything of it, after. */
  expires: string;
  /** Whether a human undid it here or in Telegram (request_undos). */
  undone: boolean;
  /** What the supervisor reported, once it has. */
  outcomes: Partial<Record<Writer, Outcome>>;
  /** The strategy's answer, once its callback gave one. */
  reply: CommandReply | null;
}

/** Seconds of the hold left for a request stored at `at`; 0 once it has ended. */
export function holdLeft(at: string, holdSecs: number, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(at) + holdSecs * 1000 - now) / 1000));
}

/** Who holds a press: the supervisor, which hands it to the strategy. */
export const WRITERS: Writer[] = ["supervisor"];

/** What says where a held request stands: a command press, or a data source's enable. */
export type Held = Pick<HeldRequest, "at" | "expires" | "undone" | "outcomes">;

/** Whether a request has expired, so no holder that has said nothing ever will. */
const expired = (r: Held, now: number): boolean => now >= Date.parse(r.expires);

/**
 * Where a request stands, as its pill shows it. Held: the hold, as this console estimates it, has
 * not ended, nobody has refused it and it was not undone; its pill counts down and undoes it.
 * Waiting: the estimate ran out and the writers named have not said what became of it. Settled:
 * each has, or the request has expired, after which none ever will.
 */
export type Stage =
  | { kind: "held"; left: number }
  | { kind: "waiting"; on: Writer[] }
  | { kind: "settled" };

export function stage(r: Held, holdSecs: number, now: number): Stage {
  const missing = WRITERS.filter((w) => r.outcomes[w] === undefined);
  if (missing.length === 0 || expired(r, now)) return { kind: "settled" };
  const ended = Object.values(r.outcomes).some((o) => o.outcome !== "applied");
  const left = holdLeft(r.at, holdSecs, now);
  if (left > 0 && !r.undone && !ended) return { kind: "held", left };
  return { kind: "waiting", on: missing };
}

/** What takes a press, as the page calls it: a strategy unless the page says a data source. */
export type Noun = "策略" | "数据源";
const applied = (noun: Noun): string => `已交给${noun}`;
export const OUTCOME_WORD: Record<Outcome["outcome"], string> = {
  applied: applied("策略"),
  refused: "已拒绝",
  undone: "已撤销",
  expired: "已过期",
};
/** "等待策略": what a request waits for once its hold is over. */
export const waitingWord = (on: Writer[], noun: Noun = "策略"): string =>
  `等待${on.map(() => noun).join("和")}`;

/**
 * What became of a press, as one word: "已交给策略" or "已拒绝（…）".
 * A writer that has not said is "等待中", or "没有结果" once the request has expired.
 */
export function outcomeLine(r: HeldRequest, now: number, noun: Noun = "策略"): string {
  const stale = expired(r, now);
  return WRITERS.map((w) => {
    const o = r.outcomes[w];
    return o === undefined
      ? stale
        ? "没有结果"
        : "等待中"
      : o.outcome === "refused" && o.reason !== null
        ? `${OUTCOME_WORD.refused}（${o.reason}）`
        : o.outcome === "applied"
          ? applied(noun)
          : OUTCOME_WORD[o.outcome];
  }).join("，");
}
