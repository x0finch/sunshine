// The run board: how each live strategy is doing, from facts already in the databases. What a
// strategy holds and decides is its own report (`strategy_reports`, report.schema.json); the
// heartbeat is its warden's. Nothing here decides anything an order depends on: every order
// waits for a human's passkey at the signer.
import type { Report } from "@sunshine/signer/contracts";
import type { Env } from "./env";
import type { Tone } from "../components/badge.tsx";
import { live, lifecycleText, TONE, type Lifecycle } from "./lifecycle.ts";

/**
 * How often a strategy's warden beats (`BEAT_EVERY` in the engine's `arb/hosted/beside.py`):
 * two intervals without a beat and the board says its heartbeat is lost.
 */
export const BEAT_SECS = 60;

/** A strategy's latest report and its warden's heartbeat, as `strategy_reports` keeps them. */
export interface ReportRow {
  strategy: string;
  /** The last good report; null before the strategy made one. */
  report: Report | null;
  /** When it was made, ISO. */
  madeAt: string | null;
  /** When the warden last beat, ISO. */
  beatAt: string | null;
}

/** A strategy put live, with what its approved version allows. */
export interface LiveStrategy {
  id: string;
  /** What a person calls it: its newest version's title; the id when it has none. */
  name?: string;
  /** Where it trades, as its last enable chose; demo when the facts do not say. */
  env?: Env;
  /** What runs of it, as the supervisor stored it (contracts/strategy_lifecycle.json). */
  lifecycle: Lifecycle;
  /** How often its warden beats. */
  beatSecs: number | null;
  /** The approved version's hash, for its review page; null without one. */
  version?: string | null;
}

export interface Heartbeat {
  /** Seconds since the warden last beat; null when it never has. */
  ageSecs: number | null;
  /** Two intervals without a beat: the warden has stopped. */
  lost: boolean;
  /** Whether the warden has beaten at all. */
  reported: boolean;
}

export interface RunRow {
  id: string;
  name: string;
  env: Env;
  /** The supervisor runs its processes, or is about to start them again. */
  running: boolean;
  lifecycle: Lifecycle;
  version: string | null;
  /** The strategy's own report, and when it was made; null before its first. */
  report: Report | null;
  madeAt: string | null;
  heartbeat: Heartbeat;
}

export interface Board {
  figures: {
    running: number;
    total: number;
    /** Strategies whose warden stopped beating. */
    lost: number;
  };
  rows: RunRow[];
}

export function heartbeat(beatAt: string | null, beatSecs: number | null, now: number): Heartbeat {
  if (beatAt === null) return { ageSecs: null, lost: false, reported: false };
  const ageSecs = Math.max(0, Math.floor((now - Date.parse(beatAt)) / 1000));
  return { ageSecs, lost: beatSecs !== null && ageSecs > 2 * beatSecs, reported: true };
}

/**
 * The heartbeat of the run the lifecycle is in. `strategy_reports` keeps the last beat across
 * runs, so a beat from before the strategy last started is no beat of this run. Lost only while
 * running: starting and restarting say themselves, and the supervisor moves a running strategy
 * whose beat stopped to restarting (contracts/strategy_lifecycle.json `beat_lost`).
 */
function runBeat(
  l: Lifecycle,
  beatAt: string | null,
  beatSecs: number | null,
  now: number,
): Heartbeat {
  if (!live(l) || l.state === "restarting") return heartbeat(null, null, 0);
  // Running is entered on the run's first beat, so any beat is this run's.
  const current =
    beatAt !== null &&
    (l.state === "running" || l.since === undefined || Date.parse(beatAt) > Date.parse(l.since));
  return heartbeat(current ? beatAt : null, l.state === "running" ? beatSecs : null, now);
}

/** Contracts a report says the strategy holds, counted without sign, across instruments. */
export const heldContracts = (report: Report | null): number =>
  (report?.positions ?? []).reduce((sum, p) => sum + Math.abs(p.size.value), 0);

/** A report's positions as signed contracts: a short is negative. */
export const reportedPositions = (report: Report | null) =>
  (report?.positions ?? []).map((p) => ({
    instrument: p.instrument,
    contracts: String(p.side === "short" ? -p.size.value : p.size.value),
  }));

export function runBoard(input: {
  strategies: LiveStrategy[];
  reports: ReportRow[];
  now: number;
}): Board {
  const reports = new Map(input.reports.map((r) => [r.strategy, r]));
  const rows = input.strategies.map((s): RunRow => {
    const kept = reports.get(s.id);
    return {
      id: s.id,
      name: s.name ?? s.id,
      env: s.env ?? "demo",
      running: live(s.lifecycle),
      lifecycle: s.lifecycle,
      version: s.version ?? null,
      report: kept?.report ?? null,
      madeAt: kept?.madeAt ?? null,
      heartbeat: runBeat(s.lifecycle, kept?.beatAt ?? null, s.beatSecs, input.now),
    };
  });
  // What needs the human first: a warden that stopped; then by name.
  const rank = (r: RunRow) => (r.heartbeat.lost ? 0 : 1);
  rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return {
    figures: {
      // In the supervisor's running state: started and heard from since.
      running: rows.filter((r) => r.lifecycle.state === "running").length,
      total: rows.length,
      lost: rows.filter((r) => r.heartbeat.lost).length,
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

/** A heartbeat in words: how long ago the warden last beat. */
export function beatText(h: Heartbeat): string {
  if (h.ageSecs === null) return "—";
  if (h.ageSecs < 60) return `${h.ageSecs} 秒前`;
  if (h.ageSecs < 3600) return `${Math.floor(h.ageSecs / 60)} 分钟前`;
  return `${Math.floor(h.ageSecs / 3600)} 小时前`;
}

/** A strategy's state on the board: the label the supervisor stored, restarting with when. */
export function runState(r: RunRow): { tone: Tone; word: string } {
  return { tone: TONE[r.lifecycle.state], word: lifecycleText(r.lifecycle) };
}

/**
 * An instrument as the console shows it: without the venue suffix the positions carry
 * (`BTC-USD-261225-90000-P.OKX`), so a position and its orders read the same.
 */
export const instrumentName = (name: string): string => name.replace(/\.[A-Za-z]+$/, "");

/**
 * An instrument as a narrow place shows it (#72): without the venue suffix and without the
 * underlying, which every strategy here shares (`261225-90000-P`).
 */
export const shortInstrument = (name: string): string =>
  instrumentName(name).replace(/^[A-Z]+-[A-Z]+-/, "");

/** The colour of a change: gain, loss, or none for zero and missing. */
export const changeTone = (amount: number | null): string | undefined =>
  amount === null || amount === 0
    ? "text-muted-foreground"
    : amount > 0
      ? "text-success"
      : "text-destructive";

export const SIDE_WORD: Record<string, string> = { buy: "买入", sell: "卖出" };
