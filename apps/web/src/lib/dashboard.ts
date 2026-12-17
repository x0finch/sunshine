// The dashboard (看板): one card for every enabled strategy and data source, drawn only from
// what each reported of itself and from the history of its reports. The console computes
// nothing of a strategy's: a trend is the reported values in the order they were reported.
import type { Report, ReportFigure } from "@sunshine/signer/contracts";
import { KIND } from "./manifest.ts";
import { ASK_FAILED, knows, reportedBy, unanswered } from "./report.ts";
import { runState, type RunRow } from "./run-board.ts";

/** How far back a default card's trend looks, and how many readings one trend draws at most. */
export const TREND_DAYS = 7;
export const TREND_POINTS = 120;

export const UPDATING = "更新中";
export const NO_CARDS = "还没有启用的策略或数据源";

/** The figures one kept report carried, with when it was made. */
export interface Sample {
  at: string;
  figures: ReportFigure[];
}

/** The readings of one strategy or source over the last `days`, oldest first. */
export interface History {
  strategy: string;
  days: number;
  samples: Sample[];
}

/** A report's named figures: its metrics, then its profit; none of a format this console does not know. */
export function figuresOf(report: Report | null): ReportFigure[] {
  if (report === null || !knows(report)) return [];
  return [...(report.metrics ?? []), ...(report.pnl ?? [])];
}

/** A figure by the name the report gives it: among its metrics, or else its profit. */
export const metricOf = (report: Report | null, name: string): ReportFigure | null =>
  figuresOf(report).find((f) => f.name === name) ?? null;

export interface Trend {
  values: number[];
  /** When each value was reported, ISO. */
  at: string[];
}

/** One figure's reported values over a history; a reading that lacks it is left out. */
export function trendOf(samples: Sample[], name: string): Trend {
  const trend: Trend = { values: [], at: [] };
  for (const s of samples) {
    const f = s.figures.find((x) => x.name === name);
    if (f === undefined || !Number.isFinite(f.value)) continue;
    trend.values.push(f.value);
    trend.at.push(s.at);
  }
  return trend;
}

/**
 * Whether opening the dashboard asks a data source to read again: only a source whose manifest
 * names how old a reading may be (`run.max_age_secs`), and whose reading is older or missing.
 */
export function needsRefresh(
  row: { source: boolean; madeAt: string | null },
  maxAgeSecs: number | undefined,
  now: number,
): boolean {
  if (!row.source || maxAgeSecs === undefined) return false;
  return row.madeAt === null || now - Date.parse(row.madeAt) > maxAgeSecs * 1000;
}

export interface CardMetric {
  figure: ReportFigure;
  /** Its reported values over the last days; null for a time, or with fewer than two readings. */
  trend: Trend | null;
}

export interface DefaultCard {
  id: string;
  name: string;
  /** 数据源 on a data source's card; a strategy's has no label. */
  label: string | null;
  source: boolean;
  state: ReturnType<typeof runState>;
  summary: string | null;
  madeAt: string | null;
  metrics: CardMetric[];
  /** The reading is older than the source allows: the page asks for a new one on opening. */
  stale: boolean;
}

export function historyOf(all: History[], strategy: string, days: number): Sample[] {
  return all.find((h) => h.strategy === strategy && h.days === days)?.samples ?? [];
}

/** The card every enabled strategy and data source gets without anyone proposing one. */
export function defaultCards(input: {
  rows: RunRow[];
  maxAge: Record<string, number>;
  history: History[];
  now: number;
}): DefaultCard[] {
  return input.rows.map((r) => {
    const samples = historyOf(input.history, r.id, TREND_DAYS);
    return {
      id: r.id,
      name: r.name,
      label: r.source ? KIND.source : null,
      source: r.source,
      state: runState(r),
      summary: r.report?.summary ?? null,
      madeAt: r.madeAt,
      metrics: (r.report !== null && knows(r.report) ? (r.report.metrics ?? []) : []).map(
        (figure) => {
          const trend = figure.kind === "time" ? null : trendOf(samples, figure.name);
          return { figure, trend: trend !== null && trend.values.length >= 2 ? trend : null };
        },
      ),
      stale: needsRefresh(r, input.maxAge[r.id], input.now),
    };
  });
}

/** What a trend is called for a screen reader: the figure and the days it covers. */
export const trendLabel = (name: string, days: number): string => `${name}，近 ${days} 天`;

/**
 * What a card says of how fresh its reading is: being read again, not answered, or whose word
 * it is and how long ago. `bad` marks the one line the human has to look at.
 */
export function freshness(
  asking: "idle" | "asking" | "unanswered" | "failed",
  card: { source: boolean; madeAt: string | null },
  now: number,
): { text: string; bad?: true } {
  const noun = card.source ? KIND.source : KIND.strategy;
  if (asking === "asking") return { text: UPDATING };
  if (asking === "failed") return { text: ASK_FAILED, bad: true };
  if (asking === "unanswered") return { text: unanswered(noun) };
  return { text: reportedBy(noun, card.madeAt, now) };
}
