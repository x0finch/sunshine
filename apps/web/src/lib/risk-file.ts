// A risk file of the release (config/risk*.yaml) as a human reads it. The manifest names the
// file by the SHA-256 of its bytes, so the caps shown here are parsed from the very text this
// browser hashed, never from values a server computed.
import { parse } from "yaml";
import { percent } from "./manifest";

export async function textHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Show = (value: string) => string;
const plain: Show = (v) => v;
const seconds: Show = (v) => `${v} s`;
const ofEquity: Show = (v) => `${percent(v)} of equity`;

// What each cap does in full is in the engine's risk files and docs; the page shows label and
// value only.
const CAPS: Record<string, [label: string, show: Show]> = {
  venue: ["Venue", plain],
  allowed_families: ["Instrument families", plain],
  max_leverage: ["Short notional to equity", (v) => `${v}×`],
  max_open_cycles_per_day: ["New positions a day", plain],
  max_orders_per_day: ["Orders a day", plain],
  max_data_age_secs: ["Oldest market data", seconds],
  max_sell_discount_to_mark: ["Sell below mark", percent],
  max_buy_premium_to_mark: ["Buy above mark", percent],
  margin_ratio_alert: ["Margin ratio alert", plain],
  margin_ratio_halt: ["Margin ratio halt", plain],
  max_daily_loss_ratio: ["Daily loss halt", ofEquity],
  emergency_close_loss_ratio: ["Emergency close at floating loss", ofEquity],
  reconcile_time_utc: ["Daily reconcile", (v) => `${v} UTC`],
  sample_interval_secs: ["Risk sample interval", seconds],
  "engine.max_order_submit_rate": ["Framework submit rate", plain],
  "engine.max_order_modify_rate": ["Framework modify rate", plain],
  max_stake: ["Largest stake", plain],
  max_orders_per_window: ["Orders per market window", plain],
  max_trades_per_window: ["Trades per market window", plain],
  max_trades_per_day: ["Trades a day", plain],
  max_daily_loss: ["Daily loss stop", plain],
  min_balance: ["Smallest balance", plain],
};

/** Caps that are switched off by leaving them empty. */
const OFF = new Set(["margin_ratio_alert", "margin_ratio_halt", "max_daily_loss_ratio"]);

export interface RiskLine {
  key: string;
  label: string;
  value: string;
  /** False when this page has no label for the key and shows it as written. */
  known: boolean;
}

function flatten(value: unknown, prefix: string, out: [string, unknown][]): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value))
      flatten(v, prefix === "" ? k : `${prefix}.${k}`, out);
  } else out.push([prefix, value]);
}

const show = (value: unknown) =>
  Array.isArray(value) ? value.map(String).join(", ") : String(value);

/** Every value of the file, one line each; null when the text is not a YAML mapping. */
export function riskLines(text: string): RiskLine[] | null {
  let doc: unknown;
  try {
    // The engine reads these files with a YAML 1.1 parser.
    doc = parse(text, { version: "1.1" });
  } catch {
    return null;
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
  const pairs: [string, unknown][] = [];
  flatten(doc, "", pairs);
  return pairs.map(([key, value]) => {
    const cap = CAPS[key];
    const label = cap?.[0] ?? key;
    if (value === null)
      return { key, label, value: OFF.has(key) ? "Off" : "Not set", known: cap !== undefined };
    return { key, label, value: (cap?.[1] ?? plain)(show(value)), known: cap !== undefined };
  });
}
