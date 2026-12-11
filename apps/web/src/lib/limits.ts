// Tunables (#72): a human sets one of a live strategy's numeric limits below the value its
// approved manifest gives, or back up to it (contracts/schemas/limit_change.schema.json). The
// manifest's value is the cap. The signer keeps the value in force and reports it
// (limits_in_force); this page shows the three and never works out the value in force itself.
//
// A change below the value in force is a lowering: stored unsigned, it applies at the signer at
// once. Anything else is a raise: signed with the passkey, held by the signer with undo, and
// never above the cap. The console only stores the change; the signer decides.
import { itemHash } from "./item-hash";
import type { HeldRequest } from "./requests";
import { signerDecimal } from "./requests";
import { freshNonce, tenMinutesFrom, type Fresh } from "./registration-v2";

/** The numeric limits a human may tune, in the manifest's order (contracts TUNABLE). */
export const TUNABLE = [
  "max_size",
  "price_band",
  "max_orders_per_day",
  "max_open_contracts",
  "max_notional",
] as const;
export type Tunable = (typeof TUNABLE)[number];

export type LimitChangeBody = {
  version: 1;
  type: "limit_change";
  strategy: string;
  /** The hash of the approved manifest of the live version the change is for. */
  manifest: string;
  limit: Tunable;
  value: string;
  nonce: string;
  expires_at: string;
};

/** One tunable limit as the parameters page shows it. */
export interface LimitRow {
  limit: Tunable;
  /** The approved manifest's value: the cap. */
  cap: string;
  /** The value in force as the signer reports it for this version; null until it has. */
  inForce: string | null;
  /** Who set the value in force: the manifest, an unsigned lowering or a passkey. */
  setBy: "manifest" | "console" | "passkey" | null;
  /** When a change set it; null for the manifest's own value. */
  setAt: string | null;
}

/** A limit change the console stored, with its hold at the signer and what became of it. */
export interface LimitChange extends HeldRequest {
  limit: Tunable;
  value: string;
  /** A signed change: a raise, or a lowering the human signed anyway. */
  signed: boolean;
}

/** What one strategy's parameters page reads. */
export interface LimitsPage {
  strategy: string;
  /** The hash of the approved manifest; null when the strategy is not live by a manifest. */
  manifest: string | null;
  rows: LimitRow[];
  /** The latest changes, newest first. */
  changes: LimitChange[];
  holdSecs: number;
  /** The server's clock at the read. */
  now: string;
}

export const LIMIT_WORD: Record<Tunable, string> = {
  max_size: "单笔最大张数",
  price_band: "限价偏离标记价上限",
  max_orders_per_day: "每日新开单数",
  max_open_contracts: "最大持仓张数",
  max_notional: "最大持仓币量",
};

/**
 * A value as the page shows it, with its unit. The price band is a fraction in the manifest and
 * is shown and typed as a percentage ("0.05" is 5%), moved by two places, so nothing is rounded.
 */
export function shown(limit: Tunable, value: string): string {
  switch (limit) {
    case "price_band":
      return `${signerDecimal(`${value}E2`)}%`;
    case "max_orders_per_day":
      return `${value} 单`;
    case "max_notional":
      // As the manifest page shows it: in the manifest's own unit, unnamed.
      return value;
    default:
      return `${value} 张`;
  }
}

export const SET_BY_WORD: Record<NonNullable<LimitRow["setBy"]>, string> = {
  manifest: "版本",
  console: "控制台下调",
  passkey: "通行密钥",
};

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
 * What a typed value is, in the signer's form, or why it cannot be one: a plain decimal, not
 * negative, a whole number for orders per day, at most 40 characters and at most the cap. A
 * price band is typed as a percentage.
 */
export function typedValue(
  limit: Tunable,
  text: string,
  cap: string,
): { value: string } | { problem: string } {
  const trimmed = text.trim();
  if (!/^\+?(\d+\.?\d*|\.\d+)$/.test(trimmed)) return { problem: "请输入不小于 0 的数" };
  const value = signerDecimal(limit === "price_band" ? `${trimmed}E-2` : trimmed);
  if (value.length > 40) return { problem: "数字太长" };
  if (limit === "max_orders_per_day" && value.includes(".")) return { problem: "请输入整数" };
  if (compareDecimal(value, cap) > 0) return { problem: `不能高于版本上限 ${shown(limit, cap)}` };
  return { value };
}

/**
 * Whether a change to `value` lowers the value in force, as the signer reported it. With no
 * report yet it is not known to lower, so it is taken as a raise and signed.
 */
export const lowers = (value: string, inForce: string | null): boolean =>
  inForce !== null && compareDecimal(value, inForce) < 0;

export async function buildLimitChange(
  strategy: string,
  manifest: string,
  limit: Tunable,
  value: string,
  fresh: Fresh = {},
): Promise<{ id: string; body: LimitChangeBody }> {
  const body: LimitChangeBody = {
    version: 1,
    type: "limit_change",
    strategy,
    manifest,
    limit,
    value,
    nonce: fresh.nonce ?? freshNonce(),
    expires_at: tenMinutesFrom(fresh.now ?? new Date()),
  };
  return { id: await itemHash(body), body };
}
