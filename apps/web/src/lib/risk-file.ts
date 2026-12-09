// A risk file of the release (config/risk*.yaml) as a human reads it. The manifest names the
// file by the SHA-256 of its bytes, so the caps shown here are parsed from the very text this
// browser hashed, never from values a server computed.
import { parse } from "yaml";
import { percent } from "./manifest";

export async function textHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Say = (value: string) => string;

const SENTENCES: Record<string, Say> = {
  venue: (v) => `Trades on ${v} only.`,
  allowed_families: (v) => `Only these instrument families: ${v}.`,
  max_leverage: (v) => `Short notional at most ${v} times the account's equity.`,
  max_open_cycles_per_day: (v) => `New positions a day: at most ${v}.`,
  max_orders_per_day: (v) => `At most ${v} orders a day.`,
  max_data_age_secs: (v) => `No order on market data older than ${v} seconds.`,
  max_sell_discount_to_mark: (v) => `A sell priced at most ${percent(v)} below the mark price.`,
  max_buy_premium_to_mark: (v) => `A buy priced at most ${percent(v)} above the mark price.`,
  margin_ratio_alert: (v) => `Alert when the margin ratio reaches ${v}.`,
  margin_ratio_halt: (v) => `Halt when the margin ratio reaches ${v}.`,
  max_daily_loss_ratio: (v) => `Halt after losing ${percent(v)} of equity in a day.`,
  emergency_close_loss_ratio: (v) =>
    `Buy the position back at once when its floating loss passes ${percent(v)} of equity.`,
  reconcile_time_utc: (v) => `Positions are reconciled with the venue daily at ${v} UTC.`,
  sample_interval_secs: (v) => `Risk is sampled every ${v} seconds.`,
  "engine.max_order_submit_rate": (v) =>
    `The framework's own gate: order submissions at most ${v} (count/hh:mm:ss).`,
  "engine.max_order_modify_rate": (v) =>
    `The framework's own gate: order changes at most ${v} (count/hh:mm:ss).`,
  max_stake: (v) => `At most ${v} staked on one order.`,
  max_orders_per_window: (v) => `At most ${v} orders in one market window.`,
  max_trades_per_window: (v) => `At most ${v} trades in one market window.`,
  max_trades_per_day: (v) => `At most ${v} trades a day.`,
  max_daily_loss: (v) => `No new order after losing ${v} in a day.`,
  min_balance: (v) => `No order that would leave the balance under ${v}.`,
};

const OFF: Record<string, string> = {
  margin_ratio_alert: "Margin ratio alert: off.",
  margin_ratio_halt: "Margin ratio halt: off.",
  max_daily_loss_ratio: "Daily loss halt: off.",
};

export interface RiskLine {
  key: string;
  text: string;
  /** False when this page has no sentence for the key and shows it as written. */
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
    if (value === null)
      return { key, text: OFF[key] ?? `${key}: not set.`, known: key in OFF || key in SENTENCES };
    const say = SENTENCES[key];
    return say
      ? { key, text: say(show(value)), known: true }
      : { key, text: `${key}: ${show(value)}`, known: false };
  });
}
