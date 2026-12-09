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
const seconds: Show = (v) => `${v} 秒`;
const ofEquity: Show = (v) => `权益的 ${percent(v)}`;

// What each cap does in full is in the engine's risk files and docs; the page shows label and
// value only.
const CAPS: Record<string, [label: string, show: Show]> = {
  venue: ["交易所", plain],
  allowed_families: ["可交易的品种类别", plain],
  max_leverage: ["卖出名义价值上限", (v) => `权益的 ${v} 倍`],
  max_open_cycles_per_day: ["每日新开仓次数", plain],
  max_orders_per_day: ["每日下单数", plain],
  max_data_age_secs: ["行情最长延迟", seconds],
  max_sell_discount_to_mark: ["卖价低于标记价上限", percent],
  max_buy_premium_to_mark: ["买价高于标记价上限", percent],
  margin_ratio_alert: ["保证金率预警线", plain],
  margin_ratio_halt: ["保证金率停机线", plain],
  max_daily_loss_ratio: ["单日亏损停机线", ofEquity],
  emergency_close_loss_ratio: ["浮亏强平线", ofEquity],
  reconcile_time_utc: ["每日对账时间", (v) => `${v} UTC`],
  sample_interval_secs: ["风控检查间隔", seconds],
  "engine.max_order_submit_rate": ["框架下单频率上限", plain],
  "engine.max_order_modify_rate": ["框架改单频率上限", plain],
  max_stake: ["单笔最大下注额", plain],
  max_orders_per_window: ["每个市场窗口下单数", plain],
  max_trades_per_window: ["每个市场窗口成交数", plain],
  max_trades_per_day: ["每日成交数", plain],
  max_daily_loss: ["单日亏损停止线", plain],
  min_balance: ["最低余额", plain],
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
      return { key, label, value: OFF.has(key) ? "未启用" : "未设置", known: cap !== undefined };
    return { key, label, value: (cap?.[1] ?? plain)(show(value)), known: cap !== undefined };
  });
}
