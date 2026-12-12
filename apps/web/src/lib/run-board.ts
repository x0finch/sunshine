// The run board: how each live strategy is doing, from facts already in the databases. The
// account is what the strategy's host last published (`strategy_accounts`), the trading state
// is the engine's (`trading_state`, where `*` is every strategy), today's orders are the
// signer's own measure. Nothing here decides anything an order depends on: the gate and the
// signer check every order themselves.
import { parse } from "yaml";
import type { Env } from "./env";

export type Trading = "ACTIVE" | "REDUCING" | "HALTED";

export interface AccountRow {
  strategy: string;
  /** When the host last published, ISO. */
  ts: string;
  equity: string | null;
  marginRatio: string | null;
  positions: { instrument: string; contracts: string }[];
}

export interface TightenedRow {
  strategy: string;
  state: "HALTED" | "REDUCING";
  reason: string;
}

/** A strategy put live, with what its approved version allows. */
export interface LiveStrategy {
  id: string;
  /** Where it trades, as its last enable chose; demo when the facts do not say. */
  env?: Env;
  /** Whether the supervisor runs it now (contracts/strategy_states.json `runs`). */
  running: boolean;
  /** The strategy's state word, for one that does not run yet. */
  waiting: string | null;
  /** Approved, but a key slot has no key in use: the human enters it on the keys page. */
  waitingForKeys: boolean;
  /** Its version's read key slots, and how many have a key in use. */
  readKeys: ReadKeys;
  /** The approved version's limits; null when the console cannot read the version. */
  limits: { maxOrdersPerDay: number; maxOpenContracts: string } | null;
  /** How often its host publishes the account (`sample_interval_secs` of its risk file). */
  publishSecs: number | null;
  /** The approved version's hash, for its review page; null without one. */
  version?: string | null;
  /** Not live yet: a human is asked to put it live, or has and the signer holds it. */
  asked?: boolean;
}

export interface ReadKeys {
  slots: number;
  inUse: number;
}

export interface Usage {
  label: "今日开单" | "持仓张数";
  used: number;
  cap: number;
  /** At or past `WARN_AT` of the cap. */
  near: boolean;
}

export interface Heartbeat {
  /** Seconds since the host last published; null when it never has. */
  ageSecs: number | null;
  /** Two publish intervals without a word: the host has stopped. */
  lost: boolean;
  /** Whether the host has published an account at all. */
  reported: boolean;
}

export interface RunRow {
  id: string;
  env: Env;
  trading: Trading;
  /** The engine's reason for a tightened state. */
  reason: string | null;
  running: boolean;
  waiting: string | null;
  waitingForKeys: boolean;
  readKeys: ReadKeys;
  version: string | null;
  positions: { instrument: string; contracts: string }[];
  /** Contracts held, counted without sign, across instruments. */
  contracts: number;
  equity: string | null;
  marginRatio: string | null;
  heartbeat: Heartbeat;
  usage: Usage[];
  /** Equity now less the first sample since local midnight; null without both. */
  today: number | null;
  /** Hourly equity over the last 7 days, oldest first. */
  trend: number[];
}

export interface Board {
  /** The global state: every strategy at once. Null while it is ACTIVE. */
  global: TightenedRow | null;
  figures: {
    /** Sum of the equity published; null when no strategy has published any. */
    equity: number | null;
    /** Sum of each strategy's change today; null when none has one. */
    today: number | null;
    running: number;
    total: number;
    contracts: number;
    /** Strategies not ACTIVE, the global state included. */
    notActive: number;
  };
  rows: RunRow[];
}

export const WARN_AT = 0.8;

const ORDER: Record<Trading, number> = { HALTED: 0, REDUCING: 1, ACTIVE: 3 };

/** The tighter of the strategy's own state and the global one. */
function tradingOf(
  own: TightenedRow | undefined,
  global: TightenedRow | null,
): TightenedRow | null {
  const rank = (t: TightenedRow | null | undefined) => (t ? ORDER[t.state] : ORDER.ACTIVE);
  return rank(global) < rank(own) ? global : (own ?? null);
}

export function heartbeat(
  account: AccountRow | undefined,
  publishSecs: number | null,
  now: number,
): Heartbeat {
  if (account === undefined) return { ageSecs: null, lost: false, reported: false };
  const ageSecs = Math.max(0, Math.floor((now - Date.parse(account.ts)) / 1000));
  return { ageSecs, lost: publishSecs !== null && ageSecs > 2 * publishSecs, reported: true };
}

export const heldContracts = (positions: { contracts: string }[]) =>
  positions.reduce((sum, p) => sum + Math.abs(Number(p.contracts) || 0), 0);

function usageOf(limits: LiveStrategy["limits"], ordersToday: number, contracts: number): Usage[] {
  if (limits === null) return [];
  const rows: Usage[] = [];
  const add = (label: Usage["label"], used: number, cap: number) => {
    if (!Number.isFinite(cap) || cap <= 0) return;
    rows.push({ label, used, cap, near: used >= cap * WARN_AT });
  };
  add("今日开单", ordersToday, limits.maxOrdersPerDay);
  add("持仓张数", contracts, Number(limits.maxOpenContracts));
  return rows;
}

/** The usage nearest its cap, for a row that shows one. */
export const fullest = (u: Usage[]): Usage | null =>
  u.reduce<Usage | null>((a, b) => (a === null || b.used / b.cap > a.used / a.cap ? b : a), null);

export function runBoard(input: {
  strategies: LiveStrategy[];
  accounts: AccountRow[];
  tightened: TightenedRow[];
  /** Opens the signer accepted on the current UTC day, by strategy. */
  ordersToday: Record<string, number>;
  /** Each strategy's first equity sample since local midnight. */
  opening?: Record<string, string>;
  /** Equity samples of the last 7 days, one an hour, oldest first. */
  trend?: { strategy: string; equity: string }[];
  now: number;
}): Board {
  const global = input.tightened.find((t) => t.strategy === "*") ?? null;
  const accounts = new Map(input.accounts.map((a) => [a.strategy, a]));
  const own = new Map(input.tightened.map((t) => [t.strategy, t]));
  const trends = new Map<string, number[]>();
  for (const p of input.trend ?? []) {
    const line = trends.get(p.strategy) ?? [];
    line.push(Number(p.equity));
    trends.set(p.strategy, line);
  }
  const rows = input.strategies.map((s): RunRow => {
    const account = accounts.get(s.id);
    const positions = account?.positions ?? [];
    const contracts = heldContracts(positions);
    const t = tradingOf(own.get(s.id), global);
    return {
      id: s.id,
      env: s.env ?? "demo",
      trading: t?.state ?? "ACTIVE",
      reason: t?.reason ?? null,
      running: s.running,
      waiting: s.waiting,
      waitingForKeys: s.waitingForKeys,
      readKeys: s.readKeys,
      version: s.version ?? null,
      positions,
      contracts,
      equity: account?.equity ?? null,
      marginRatio: account?.marginRatio ?? null,
      heartbeat: s.running
        ? heartbeat(account, s.publishSecs, input.now)
        : heartbeat(undefined, null, 0),
      usage: usageOf(s.limits, input.ordersToday[s.id] ?? 0, contracts),
      today: change(account?.equity ?? null, input.opening?.[s.id]),
      trend: trends.get(s.id) ?? [],
    };
  });
  // What needs the human first: halted, reducing, a host that stopped; then the biggest loss
  // today, then by name.
  const rank = (r: RunRow) =>
    r.trading !== "ACTIVE" ? ORDER[r.trading] : r.heartbeat.lost ? 2 : 3;
  const loss = (r: RunRow) => r.today ?? Number.POSITIVE_INFINITY;
  rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (loss(a) === loss(b) ? 0 : loss(a) < loss(b) ? -1 : 1) ||
      a.id.localeCompare(b.id),
  );
  const changes = rows.map((r) => r.today).filter((c): c is number => c !== null);
  const equities = rows.map((r) => r.equity).filter((e): e is string => e !== null);
  return {
    global,
    figures: {
      equity: equities.length === 0 ? null : equities.reduce((s, e) => s + Number(e), 0),
      today: changes.length === 0 ? null : changes.reduce((s, c) => s + c, 0),
      // Running and heard from: a host that never reported, or went silent, does not count.
      running: rows.filter((r) => r.running && r.heartbeat.reported && !r.heartbeat.lost).length,
      total: rows.length,
      contracts: rows.reduce((s, r) => s + r.contracts, 0),
      notActive: rows.filter((r) => r.trading !== "ACTIVE").length,
    },
    rows,
  };
}

/** One thing on the run board that waits for the human, most pressing first. */
export interface Need {
  key: string;
  tone: "bad" | "warn";
  title: string;
  /** Where the human handles it. */
  to:
    | { kind: "approve"; id: string }
    | { kind: "approvals" }
    | { kind: "strategies" }
    | { kind: "run"; id: string }
    | { kind: "keys"; id: string };
  at: string | null;
}

export const TRADING_WORD: Record<Trading, string> = {
  ACTIVE: "正常",
  REDUCING: "只减仓",
  HALTED: "已停止交易",
};

export function needs(
  board: Board,
  waiting: { orders: { id: string; title: string; at: string }[]; versions: number },
): Need[] {
  const out: Need[] = [];
  if (board.global !== null) {
    out.push({
      key: "global",
      tone: board.global.state === "HALTED" ? "bad" : "warn",
      title: `全部策略${TRADING_WORD[board.global.state]} · ${board.global.reason}`,
      to: { kind: "strategies" },
      at: null,
    });
  }
  for (const r of board.rows) {
    if (r.trading !== "ACTIVE" && board.global === null) {
      out.push({
        key: `state:${r.id}`,
        tone: r.trading === "HALTED" ? "bad" : "warn",
        title: `${r.id} ${TRADING_WORD[r.trading]}${r.reason ? ` · ${r.reason}` : ""}`,
        to: { kind: "strategies" },
        at: null,
      });
    } else if (r.heartbeat.lost) {
      out.push({
        key: `beat:${r.id}`,
        tone: "bad",
        title: `${r.id} 心跳中断`,
        to: { kind: "run", id: r.id },
        at: null,
      });
    } else if (r.waitingForKeys) {
      out.push({
        key: `keys:${r.id}`,
        tone: "warn",
        title: `${r.id} 等待录入密钥`,
        to: { kind: "keys", id: r.id },
        at: null,
      });
    }
  }
  for (const o of waiting.orders) {
    out.push({
      key: `order:${o.id}`,
      tone: "warn",
      title: o.title,
      to: { kind: "approve", id: o.id },
      at: o.at,
    });
  }
  if (waiting.versions > 0) {
    out.push({
      key: "versions",
      tone: "warn",
      title: `${waiting.versions} 个策略版本待审核`,
      to: { kind: "approvals" },
      at: null,
    });
  }
  return out;
}

/** `sample_interval_secs` of a risk file's text: how often its host publishes the account. */
export function publishSecsOf(riskText: string | null): number | null {
  if (riskText === null) return null;
  let n: unknown;
  try {
    n = (parse(riskText) as { sample_interval_secs?: unknown } | null)?.sample_interval_secs;
  } catch {
    return null;
  }
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

/** What an item's order does, as the run pages name it. */
export const KIND_WORD: Record<string, string> = {
  open: "开仓",
  close: "平仓",
  reprice: "改价",
  cancel: "撤单",
};

/**
 * The status an order's timeline shows for a signer receipt. A close the signer let through
 * without an approval, under a human's close request (#72), is accepted with the detail
 * `close request <short code>` (the request's id in base58, 8 characters, as the signer's
 * `shortCode` writes it): it shows as let through, not as signed after an approval.
 */
export function receiptStatus(status: string, detail: string | null): string {
  return status === "accepted" &&
    detail !== null &&
    /^close request [1-9A-HJ-NP-Za-km-z]{8}$/.test(detail)
    ? LET_THROUGH
    : status;
}
export const LET_THROUGH = "let_through";

/** A signer receipt's status, as the run pages name it. */
export const RECEIPT_WORD: Record<string, string> = {
  accepted: "已签名",
  [LET_THROUGH]: "平仓请求放行",
  rejected: "被拒",
  sent: "已发送",
  working: "挂单中",
  filled: "已成交",
  canceled: "已撤单",
  expired: "已过期",
  voided: "已撤回",
  held: "暂缓",
  applied: "已生效",
  undone: "已撤销",
  refused: "被拒",
  chain_head: "链头",
  // Steps before the signer's receipts, in an order's timeline.
  requested: "已请求",
  submitted: "已提交",
  rejected_by_human: "你已拒绝",
};

/** A heartbeat in words: how long ago the host last published. */
export function beatText(h: Heartbeat): string {
  if (h.ageSecs === null) return "—";
  if (h.ageSecs < 60) return `${h.ageSecs} 秒前`;
  if (h.ageSecs < 3600) return `${Math.floor(h.ageSecs / 60)} 分钟前`;
  return `${Math.floor(h.ageSecs / 3600)} 小时前`;
}

/** Its read keys in words, and whether one is missing: "—" for a version that reads none. */
export function readKeyText(k: ReadKeys): { text: string; missing: boolean } {
  if (k.slots === 0) return { text: "—", missing: false };
  if (k.inUse === k.slots) return { text: "已绑定", missing: false };
  return { text: `缺 ${k.slots - k.inUse} 个`, missing: true };
}

/** A strategy's state on the board: the engine's first, then whether its host is alive. */
export function runState(r: RunRow): {
  tone: "danger" | "warning" | "neutral" | "success";
  word: string;
} {
  if (r.trading !== "ACTIVE")
    return { tone: r.trading === "HALTED" ? "danger" : "warning", word: TRADING_WORD[r.trading] };
  if (!r.running) return { tone: "neutral", word: r.waiting ?? "未运行" };
  if (!r.heartbeat.reported) return { tone: "warning", word: "未上报" };
  if (r.heartbeat.lost) return { tone: "danger", word: "心跳中断" };
  return { tone: "success", word: "运行中" };
}

/**
 * An instrument as the console shows it: without the venue suffix the positions carry
 * (`BTC-USD-261225-90000-P.OKX`), so a position and its orders read the same.
 */
export const instrumentName = (name: string): string => name.replace(/\.[A-Za-z]+$/, "");

const BTC = new Intl.NumberFormat("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

/** An amount in BTC, to 4 decimals, as the issue's number rules ask; "—" when there is none. */
export function btc(amount: number | string | null): string {
  if (amount === null) return "—";
  const n = typeof amount === "number" ? amount : Number(amount);
  return Number.isFinite(n) ? `${BTC.format(n)} BTC` : "—";
}

/** Equity now less an earlier sample, as numbers; null when either is missing. */
export function change(now: string | null, then: string | undefined): number | null {
  if (now === null || then === undefined) return null;
  const d = Number(now) - Number(then);
  return Number.isFinite(d) ? d : null;
}

/** An amount to 4 decimals without its unit, for a column or figure that names it. */
export function amount(value: number | string | null): string {
  if (value === null) return "—";
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? BTC.format(n) : "—";
}

/** A change to 4 decimals with its sign and without its unit; "—" when there is none. */
export function signedAmount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const text = BTC.format(Math.abs(value));
  return value > 0 ? `+${text}` : value < 0 ? `-${text}` : text;
}

/**
 * An instrument as a narrow place shows it (#72): without the venue suffix and without the
 * underlying, which every strategy here shares (`261225-90000-P`).
 */
export const shortInstrument = (name: string): string =>
  instrumentName(name).replace(/^[A-Z]+-[A-Z]+-/, "");

/** A change in BTC with its sign, to 4 decimals; "—" when there is none. */
export function signedBtc(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return "—";
  const text = btc(Math.abs(amount));
  return amount > 0 ? `+${text}` : amount < 0 ? `-${text}` : text;
}

/** The colour of a change: gain, loss, or none for zero and missing. */
export const changeTone = (amount: number | null): string | undefined =>
  amount === null || amount === 0
    ? "text-muted-foreground"
    : amount > 0
      ? "text-success"
      : "text-destructive";

export const SIDE_WORD: Record<string, string> = { buy: "买入", sell: "卖出" };
