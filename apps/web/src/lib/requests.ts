// A human's close and pause requests (#72), built and hashed in this browser before the passkey
// signs their id (contracts/schemas/close_request.schema.json, pause_request.schema.json). The
// signer and the supervisor each verify the passkey themselves and hold the request; the console
// only stores it, and stores an undo without a signature.
import { instrumentName } from "./run-board";
import { itemHash } from "./item-hash";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";

export type ClosePosition = {
  instrument: string;
  side: "long" | "short";
  contracts: string;
};

export type CloseRequestBody = {
  version: 1;
  type: "close_request";
  strategy: string;
  positions: ClosePosition[];
  nonce: string;
  expires_at: string;
};

export type PauseRequestBody = {
  version: 1;
  type: "pause_request";
  strategy: string;
  action: "pause" | "resume";
  nonce: string;
  expires_at: string;
};

export interface Signed<B> {
  id: string;
  body: B;
}

/**
 * A decimal in the signer's own form, as its books write one: no sign, no exponent, no leading
 * zeros, no trailing zeros after the point and no bare point ("-12.0" → "12", "1.50" → "1.5",
 * "1E+1" → "10"). The signer compares a close request's positions to its books as text, so the
 * host's published form ("-12.0", what the venue said) must be put in this one. Anything that is
 * not a plain decimal is returned as it is, and the signer refuses the request.
 */
export function signerDecimal(text: string): string {
  const m = /^[-+]?(\d*)(?:\.(\d*))?(?:[eE]([-+]?\d+))?$/.exec(text.trim());
  if (m === null || (m[1] === "" && (m[2] ?? "") === "")) return text.trim();
  let digits = m[1] + (m[2] ?? "");
  let point = m[1].length + Number(m[3] ?? "0");
  if (point < 0) {
    digits = "0".repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) digits = digits.padEnd(point, "0");
  const whole = digits.slice(0, point).replace(/^0+/, "") || "0";
  const fraction = digits.slice(point).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

/**
 * The positions as the page shows them, in the form the close request names and the signer's
 * books hold: one per instrument without the venue suffix, its side from the sign, its size in
 * the signer's decimal form, never zero contracts.
 */
export function closePositions(positions: { instrument: string; contracts: string }[]) {
  return positions
    .filter((p) => Number(p.contracts) !== 0)
    .map((p): ClosePosition => ({
      instrument: instrumentName(p.instrument),
      side: p.contracts.trim().startsWith("-") ? "short" : "long",
      contracts: signerDecimal(p.contracts),
    }));
}

export async function buildCloseRequest(
  strategy: string,
  positions: { instrument: string; contracts: string }[],
  fresh: Fresh = {},
): Promise<Signed<CloseRequestBody>> {
  const body: CloseRequestBody = {
    version: 1,
    type: "close_request",
    strategy,
    positions: closePositions(positions),
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}

export async function buildPauseRequest(
  strategy: string,
  action: "pause" | "resume",
  fresh: Fresh = {},
): Promise<Signed<PauseRequestBody>> {
  const body: PauseRequestBody = {
    version: 1,
    type: "pause_request",
    strategy,
    action,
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

/** A request the console has stored, its hold and what became of it, as the run page shows it. */
export interface HeldRequest {
  id: string;
  /** limit: a change to a tunable limit (lib/limits.ts), held by the signer alone. */
  kind: "close" | "pause" | "resume" | "engine_resume" | "limit";
  /** When the console stored it. */
  at: string;
  /** Whether a human undid it here or in Telegram (request_undos). */
  undone: boolean;
  /** What each of the signer and the supervisor reported, once it has. */
  outcomes: Partial<Record<Writer, Outcome>>;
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

/** Who holds each request: a close both, a limit change the signer, the rest the supervisor. */
export const WRITERS: Record<HeldRequest["kind"], Writer[]> = {
  close: ["signer", "supervisor"],
  pause: ["supervisor"],
  resume: ["supervisor"],
  engine_resume: ["supervisor"],
  limit: ["signer"],
};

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
  const missing = WRITERS[r.kind].filter((w) => r.outcomes[w] === undefined);
  if (missing.length === 0 || now - Date.parse(r.at) > LIFETIME_MS) return { kind: "settled" };
  const ended = Object.values(r.outcomes).some((o) => o.outcome !== "applied");
  const left = holdLeft(r.at, holdSecs, now);
  if (left > 0 && !r.undone && !ended) return { kind: "held", left };
  return { kind: "waiting", on: missing };
}

const WRITER_WORD: Record<Writer, string> = { signer: "签名机", supervisor: "引擎" };
const OUTCOME_WORD: Record<Outcome["outcome"], string> = {
  applied: "已生效",
  refused: "已拒绝",
  undone: "已撤销",
  expired: "已过期",
};
export const REQUEST_WORD: Record<HeldRequest["kind"], string> = {
  close: "平仓",
  pause: "暂停开仓",
  resume: "恢复开仓",
  engine_resume: "恢复交易",
  limit: "调整限额",
};

/** "等待签名机" / "等待引擎" / "等待签名机和引擎": what a request waits for once its hold is over. */
export const waitingWord = (on: Writer[]): string =>
  `等待${on.map((w) => WRITER_WORD[w]).join("和")}`;

/**
 * What became of a request at each of its writers, as one line: "签名机：已生效 · 引擎：已拒绝（…）".
 * A writer that has not said is "等待中", or "没有结果" once the request is past its lifetime.
 */
export function outcomeLine(r: HeldRequest, now: number): string {
  const stale = now - Date.parse(r.at) > LIFETIME_MS;
  return WRITERS[r.kind]
    .map((w) => {
      const o = r.outcomes[w];
      const word =
        o === undefined
          ? stale
            ? "没有结果"
            : "等待中"
          : o.outcome === "refused" && o.reason !== null
            ? `${OUTCOME_WORD.refused}（${o.reason}）`
            : OUTCOME_WORD[o.outcome];
      return `${WRITER_WORD[w]}：${word}`;
    })
    .join(" · ");
}

/** How long a close request stays in effect at the signer once released (close-request.ts). */
const IN_EFFECT_MS = 60 * 60 * 1000;

/**
 * Whether a close is under way that the positions shown do not reflect yet: the newest close
 * request was carried out by the supervisor after the host last reported (`reportedAt`, or never),
 * within the hour it stays in effect. The page then says 平仓中 instead of offering it again.
 */
export function closing(r: HeldRequest | null, reportedAt: number | null, now: number): boolean {
  if (r === null || r.kind !== "close" || r.undone) return false;
  const done = r.outcomes.supervisor;
  if (done === undefined || done.outcome !== "applied") return false;
  const at = Date.parse(done.at);
  return now - at < IN_EFFECT_MS && (reportedAt === null || reportedAt < at);
}
