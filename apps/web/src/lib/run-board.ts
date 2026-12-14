// The run board: how each live strategy is doing, from facts already in the databases. The
// account is what the strategy's host last published (`strategy_accounts`). Nothing here decides
// anything an order depends on: every order waits for a human's passkey at the signer.
import type { Env } from "./env";

/**
 * How often a strategy's host publishes its account (`PUBLISH_EVERY` in the engine's
 * `arb/hosted/beside.py`): two intervals without a word and the board says its heartbeat is lost.
 */
export const PUBLISH_SECS = 60;

export interface AccountRow {
  strategy: string;
  /** When the host last published, ISO. */
  ts: string;
  equity: string | null;
  marginRatio: string | null;
  positions: { instrument: string; contracts: string }[];
}

/** A strategy put live, with what its approved version allows. */
export interface LiveStrategy {
  id: string;
  /** What a person calls it: its newest version's title; the id when it has none. */
  name?: string;
  /** Where it trades, as its last enable chose; demo when the facts do not say. */
  env?: Env;
  /** Whether the supervisor runs it now (contracts/strategy_states.json `runs`). */
  running: boolean;
  /** The strategy's state word, for one that does not run yet. */
  waiting: string | null;
  /** How often its host publishes the account. */
  publishSecs: number | null;
  /** The approved version's hash, for its review page; null without one. */
  version?: string | null;
  /** Not live yet: a human approved it and the signer holds it for the hold period. */
  held?: boolean;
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
  name: string;
  env: Env;
  running: boolean;
  waiting: string | null;
  version: string | null;
  positions: { instrument: string; contracts: string }[];
  /** Contracts held, counted without sign, across instruments. */
  contracts: number;
  equity: string | null;
  marginRatio: string | null;
  heartbeat: Heartbeat;
  /** Equity now less the first sample since local midnight; null without both. */
  today: number | null;
  /** Hourly equity over the last 7 days, oldest first. */
  trend: number[];
}

export interface Board {
  figures: {
    /** Sum of the equity published; null when no strategy has published any. */
    equity: number | null;
    /** Sum of each strategy's change today; null when none has one. */
    today: number | null;
    running: number;
    total: number;
    contracts: number;
  };
  rows: RunRow[];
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

export function runBoard(input: {
  strategies: LiveStrategy[];
  accounts: AccountRow[];
  /** Each strategy's first equity sample since local midnight. */
  opening?: Record<string, string>;
  /** Equity samples of the last 7 days, one an hour, oldest first. */
  trend?: { strategy: string; equity: string }[];
  now: number;
}): Board {
  const accounts = new Map(input.accounts.map((a) => [a.strategy, a]));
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
    return {
      id: s.id,
      name: s.name ?? s.id,
      env: s.env ?? "demo",
      running: s.running,
      waiting: s.waiting,
      version: s.version ?? null,
      positions,
      contracts,
      equity: account?.equity ?? null,
      marginRatio: account?.marginRatio ?? null,
      heartbeat: s.running
        ? heartbeat(account, s.publishSecs, input.now)
        : heartbeat(undefined, null, 0),
      today: change(account?.equity ?? null, input.opening?.[s.id]),
      trend: trends.get(s.id) ?? [],
    };
  });
  // What needs the human first: a host that stopped; then the biggest loss today, then by name.
  const rank = (r: RunRow) => (r.heartbeat.lost ? 0 : 1);
  const loss = (r: RunRow) => r.today ?? Number.POSITIVE_INFINITY;
  rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (loss(a) === loss(b) ? 0 : loss(a) < loss(b) ? -1 : 1) ||
      a.name.localeCompare(b.name),
  );
  const changes = rows.map((r) => r.today).filter((c): c is number => c !== null);
  const equities = rows.map((r) => r.equity).filter((e): e is string => e !== null);
  return {
    figures: {
      equity: equities.length === 0 ? null : equities.reduce((s, e) => s + Number(e), 0),
      today: changes.length === 0 ? null : changes.reduce((s, c) => s + c, 0),
      // Running and heard from: a host that never reported, or went silent, does not count.
      running: rows.filter((r) => r.running && r.heartbeat.reported && !r.heartbeat.lost).length,
      total: rows.length,
      contracts: rows.reduce((s, r) => s + r.contracts, 0),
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
    | { kind: "run"; id: string };
  at: string | null;
}

export function needs(
  board: Board,
  waiting: { orders: { id: string; title: string; at: string }[]; versions: number },
): Need[] {
  const out: Need[] = [];
  for (const r of board.rows) {
    if (r.heartbeat.lost) {
      out.push({
        key: `beat:${r.id}`,
        tone: "bad",
        title: `${r.name} 心跳中断`,
        to: { kind: "run", id: r.id },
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

/** What an item's order does, as the run pages name it. */
export const KIND_WORD: Record<string, string> = {
  open: "开仓",
  close: "平仓",
  reprice: "改价",
  cancel: "撤单",
};

/** A signer receipt's status, as the run pages name it. */
export const RECEIPT_WORD: Record<string, string> = {
  accepted: "已签名",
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

/** A strategy's state on the board: whether it runs and its host is alive. */
export function runState(r: RunRow): {
  tone: "danger" | "warning" | "neutral" | "success";
  word: string;
} {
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

/**
 * A margin ratio as a percentage to two decimals ("12.5" is "1250.00%"), as the venue's own
 * screens show it; "—" when there is none.
 */
export function marginPercent(ratio: string | null): string {
  if (ratio === null) return "—";
  const n = Number(ratio);
  return Number.isFinite(n) ? `${(n * 100).toFixed(2)}%` : "—";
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
