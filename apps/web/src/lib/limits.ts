// The parameter page (#77): a human sets one of a live strategy's risk-gate limits below its
// cap, or back up to it (contracts/schemas/limit_change.schema.json). The cap is the release's
// risk file (config/risk.yaml); the supervisor keeps the value in force in the main database
// (strategy_limits), and the engine's risk gate applies the lower of the two. This page shows
// both and never works out the value in force itself.
//
// A change below the value in force is a lowering: stored unsigned, the supervisor applies it at
// once. Anything else is a raise: signed with the passkey, held by the supervisor with undo, and
// never above the cap. The console only stores the change; the supervisor decides.
import { itemHash } from "./item-hash";
import type { HeldRequest } from "./requests";
import { signerDecimal } from "./requests";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration";

/** The risk gate's limits a human may set, in the contract's order. */
export const TUNABLE = [
  "max_leverage",
  "max_open_cycles_per_day",
  "max_orders_per_day",
  "max_sell_discount_to_mark",
  "max_buy_premium_to_mark",
] as const;
export type Tunable = (typeof TUNABLE)[number];

export type LimitChangeBody = {
  version: 2;
  type: "limit_change";
  strategy: string;
  limit: Tunable;
  value: string;
  nonce: string;
  expires_at: string;
};

/** One limit as the parameter page shows it. */
export interface LimitRow {
  limit: Tunable;
  /** The risk file's value: the cap. */
  cap: string;
  /** The value set on this page and in force; null while it is at its cap. */
  inForce: string | null;
  /** When a change set it; null at the cap. */
  setAt: string | null;
}

/** A limit change the console stored, with its hold and what became of it. */
export interface LimitChange extends HeldRequest {
  limit: Tunable;
  value: string;
  /** A signed change: a raise, or a lowering the human signed anyway. */
  signed: boolean;
}

/** What one strategy's parameter page reads. */
export interface LimitsPage {
  strategy: string;
  /** Whether the strategy is live: only a live strategy's limits are set. */
  live: boolean;
  rows: LimitRow[];
  /** The latest changes, newest first. */
  changes: LimitChange[];
  holdSecs: number;
  /** The server's clock at the read. */
  now: string;
}

export const LIMIT_WORD: Record<Tunable, string> = {
  max_leverage: "卖出名义价值上限",
  max_open_cycles_per_day: "每日新开仓次数",
  max_orders_per_day: "每日下单数",
  max_sell_discount_to_mark: "卖价低于标记价上限",
  max_buy_premium_to_mark: "买价高于标记价上限",
};

const PERCENT = new Set<Tunable>(["max_sell_discount_to_mark", "max_buy_premium_to_mark"]);
const WHOLE = new Set<Tunable>(["max_open_cycles_per_day", "max_orders_per_day"]);

/**
 * A value as the page shows it, with its unit. A distance to the mark is a fraction in the risk
 * file and is shown and typed as a percentage ("0.2" is 20%), moved by two places, so nothing
 * is rounded.
 */
export function shown(limit: Tunable, value: string): string {
  if (PERCENT.has(limit)) return `${signerDecimal(`${value}E2`)}%`;
  if (limit === "max_leverage") return `权益的 ${value} 倍`;
  return limit === "max_orders_per_day" ? `${value} 单` : `${value} 次`;
}

/** a < b, = or > for two plain decimals in the signer's form ("12", "0.5"). */
export function compareDecimal(a: string, b: string): number {
  const [ai = "", af = ""] = a.split(".");
  const [bi = "", bf = ""] = b.split(".");
  if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
  const width = Math.max(af.length, bf.length);
  const x = ai + af.padEnd(width, "0");
  const y = bi + bf.padEnd(width, "0");
  return x === y ? 0 : x < y ? -1 : 1;
}

/**
 * What a typed value is, in the contract's form, or why it cannot be one: a plain decimal, not
 * negative, a whole number for the daily counts, at most 40 characters and at most the cap. A
 * distance to the mark is typed as a percentage.
 */
export function typedValue(
  limit: Tunable,
  text: string,
  cap: string,
): { value: string } | { problem: string } {
  const trimmed = text.trim();
  if (!/^\+?(\d+\.?\d*|\.\d+)$/.test(trimmed)) return { problem: "请输入不小于 0 的数" };
  const value = signerDecimal(PERCENT.has(limit) ? `${trimmed}E-2` : trimmed);
  if (value.length > 40) return { problem: "数字太长" };
  if (WHOLE.has(limit) && value.includes(".")) return { problem: "请输入整数" };
  if (compareDecimal(value, cap) > 0) return { problem: `不能高于风控上限 ${shown(limit, cap)}` };
  return { value };
}

/** Whether a change to `value` lowers the value in force (the cap while none is set). */
export const lowers = (value: string, row: Pick<LimitRow, "cap" | "inForce">): boolean =>
  compareDecimal(value, row.inForce ?? row.cap) < 0;

export async function buildLimitChange(
  strategy: string,
  limit: Tunable,
  value: string,
  fresh: Fresh = {},
): Promise<{ id: string; body: LimitChangeBody }> {
  const body: LimitChangeBody = {
    version: 2,
    type: "limit_change",
    strategy,
    limit,
    value,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
