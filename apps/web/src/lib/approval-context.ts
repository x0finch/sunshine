// What the approval page shows beside an order (#72): the position the order moves, as its host
// last reported it, and the strategy's opens today against its cap, as the signer counts them.

import { instrumentName } from "./run-board.ts";

export interface ApprovalContext {
  /** Contracts held in the order's instrument before and after it fills; null without an order. */
  position: { before: string; after: string } | null;
  /** Opens the signer accepted today (its UTC day) and the cap in force; null when not live. */
  today: { used: number; cap: number } | null;
}

const SCALE = 18;

function units(text: string): bigint | null {
  const m = /^([-+]?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (m === null || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const fraction = (m[3] ?? "").slice(0, SCALE).padEnd(SCALE, "0");
  const n = BigInt((m[2] || "0") + fraction);
  return m[1] === "-" ? -n : n;
}

function text(n: bigint): string {
  const sign = n < 0n ? "-" : n > 0n ? "+" : "";
  const digits = (n < 0n ? -n : n).toString().padStart(SCALE + 1, "0");
  const whole = digits.slice(0, -SCALE);
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return `${sign}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/**
 * The position in the order's instrument before and after the order fills, with its sign: a sale
 * takes contracts away, a purchase adds them ("+1 → 0" for a close of one bought). Null for an
 * order whose size or a position that is not a plain decimal.
 */
export function positionChange(
  positions: readonly { instrument: string; contracts: string }[],
  order: { instrument: string; side: string; size: string },
): { before: string; after: string } | null {
  const name = instrumentName(order.instrument);
  let before = 0n;
  for (const p of positions) {
    if (instrumentName(p.instrument) !== name) continue;
    const held = units(p.contracts);
    if (held === null) return null;
    before += held;
  }
  const size = units(order.size);
  if (size === null || size < 0n) return null;
  const after = order.side === "sell" ? before - size : before + size;
  return { before: text(before), after: text(after) };
}
