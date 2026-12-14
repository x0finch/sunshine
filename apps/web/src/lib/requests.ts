// A human's press of a strategy's command (#86), built and hashed in this browser before the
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
export type Writer = "signer" | "supervisor";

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
  /** Whether a human undid it here or in Telegram (request_undos). */
  undone: boolean;
  /** What each of the signer and the supervisor reported, once it has. */
  outcomes: Partial<Record<Writer, Outcome>>;
  /** The strategy's answer, once its callback gave one. */
  reply: CommandReply | null;
}

/** Seconds of the hold left for a request stored at `at`; 0 once it has ended. */
export function holdLeft(at: string, holdSecs: number, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(at) + holdSecs * 1000 - now) / 1000));
}

/**
 * Where an order the human approved stands on the approvals page (#72). Held: this console's
 * estimate of the signer's hold has not run out, and its row counts down and undoes it. Undone:
 * the human undid it and the signer has not voided it yet. Waiting: the estimate ran out and the
 * signer has not placed it yet. Once the signer writes its next receipt the order leaves the list.
 */
export type ApprovalStage =
  | { kind: "held"; left: number }
  | { kind: "undone" }
  | { kind: "waiting" };

export function approvalStage(
  a: { approvedAt: string; undone: boolean },
  holdSecs: number,
  now: number,
): ApprovalStage {
  if (a.undone) return { kind: "undone" };
  const left = holdLeft(a.approvedAt, holdSecs, now);
  return left > 0 ? { kind: "held", left } : { kind: "waiting" };
}

/** Who holds a press: the supervisor, which hands it to the strategy. */
export const WRITERS: Writer[] = ["supervisor"];

/** How long a request may stay usable (as the signer and the supervisor take it). */
const LIFETIME_MS = 15 * 60 * 1000;

/**
 * Where a request stands, as its pill shows it. Held: the hold, as this console estimates it, has
 * not ended, nobody has refused it and it was not undone; its pill counts down and undoes it.
 * Waiting: the estimate ran out and the writers named have not said what became of it. Settled:
 * each has, or the request is past its lifetime, after which none ever will.
 */
export type Stage =
  | { kind: "held"; left: number }
  | { kind: "waiting"; on: Writer[] }
  | { kind: "settled" };

export function stage(r: HeldRequest, holdSecs: number, now: number): Stage {
  const missing = WRITERS.filter((w) => r.outcomes[w] === undefined);
  if (missing.length === 0 || now - Date.parse(r.at) > LIFETIME_MS) return { kind: "settled" };
  const ended = Object.values(r.outcomes).some((o) => o.outcome !== "applied");
  const left = holdLeft(r.at, holdSecs, now);
  if (left > 0 && !r.undone && !ended) return { kind: "held", left };
  return { kind: "waiting", on: missing };
}

const WRITER_WORD: Record<Writer, string> = { signer: "签名机", supervisor: "策略" };
const OUTCOME_WORD: Record<Outcome["outcome"], string> = {
  applied: "已交给策略",
  refused: "已拒绝",
  undone: "已撤销",
  expired: "已过期",
};
/** "等待签名机" / "等待策略" / "等待签名机和策略": what a request waits for once its hold is over. */
export const waitingWord = (on: Writer[]): string =>
  `等待${on.map((w) => WRITER_WORD[w]).join("和")}`;

/**
 * What became of a press, as one word: "已交给策略" or "已拒绝（…）". Only a press with more than
 * one writer names each.
 * A writer that has not said is "等待中", or "没有结果" once the request is past its lifetime.
 */
export function outcomeLine(r: HeldRequest, now: number): string {
  const stale = now - Date.parse(r.at) > LIFETIME_MS;
  return WRITERS.map((w) => {
    const o = r.outcomes[w];
    const word =
      o === undefined
        ? stale
          ? "没有结果"
          : "等待中"
        : o.outcome === "refused" && o.reason !== null
          ? `${OUTCOME_WORD.refused}（${o.reason}）`
          : OUTCOME_WORD[o.outcome];
    return WRITERS.length > 1 ? `${WRITER_WORD[w]}：${word}` : word;
  }).join("，");
}
