// The dashboard (看板): one card for every enabled strategy and data source, drawn only from
// what each reported of itself and from the history of its reports. The console computes
// nothing of a strategy's: a trend is the reported values in the order they were reported.
import type {
  CardView,
  DashboardCard,
  Report,
  ReportDetail,
  ReportFigure,
  ReportPosition,
} from "@sunshine/signer/contracts";
import { KIND } from "./manifest.ts";
import { ASK_FAILED, knows, reportedBy, unanswered } from "./report.ts";
import { runState, type RunRow } from "./run-board.ts";

/** How far back a default card's trend looks, and how many readings one trend draws at most. */
export const TREND_DAYS = 7;
export const TREND_POINTS = 120;
/** How long a warden keeps the reports it accepted. */
export const HISTORY_DAYS = 90;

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
 * A value on a trend's axis, shortened (108.2K), with the decimals that tell the ticks of this
 * trend apart: a figure that moves little would otherwise repeat one text up the axis.
 */
export function tickText(value: number, values: number[]): string {
  const top = Math.max(...values.map(Math.abs), Math.abs(value));
  const unit = top >= 1e9 ? 1e9 : top >= 1e6 ? 1e6 : top >= 1e3 ? 1e3 : 1;
  const span = values.length === 0 ? 0 : Math.max(...values) - Math.min(...values);
  // About five ticks cross the span.
  const digits = span > 0 ? Math.min(6, Math.max(1, Math.ceil(-Math.log10(span / unit / 5)))) : 2;
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: digits,
  }).format(value);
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

// Cards an agent proposed (contracts/schemas/card.schema.json) ------------------------------

export const MISSING = "没有这个数据";
export const PROPOSED_TITLE = "待确认的卡片";

/** What each view of the catalog is called where a proposed card is listed. */
export const VIEW_WORD: Record<CardView["kind"], string> = {
  figures: "数值",
  line: "折线图",
  sparkline: "趋势线",
  donut: "占比图",
  positions: "持仓",
  details: "说明",
};

/** A metric a card names, with the figure the latest report carries for it; null when it lacks it. */
export interface Named {
  name: string;
  figure: ReportFigure | null;
}

/** What a card draws, from its source's latest report and the readings kept of it. */
export type Drawing =
  | { kind: "figures"; rows: Named[] }
  | { kind: "line" | "sparkline"; metric: Named; days: number; trend: Trend }
  | { kind: "donut"; rows: Named[] }
  | { kind: "positions"; positions: ReportPosition[] | null }
  | { kind: "details"; details: ReportDetail[] | null };

export function drawCard(card: DashboardCard, report: Report | null, history: History[]): Drawing {
  const named = (name: string): Named => ({ name, figure: metricOf(report, name) });
  const known = report !== null && knows(report) ? report : null;
  const { view } = card;
  switch (view.kind) {
    case "figures":
    case "donut":
      return { kind: view.kind, rows: view.metrics.map(named) };
    case "line":
    case "sparkline":
      return {
        kind: view.kind,
        metric: named(view.metric),
        days: view.days,
        trend: trendOf(historyOf(history, card.source, view.days), view.metric),
      };
    case "positions":
      return { kind: "positions", positions: known === null ? null : (known.positions ?? []) };
    case "details":
      return {
        kind: "details",
        details: known?.details === undefined || known.details.length === 0 ? null : known.details,
      };
  }
}

/** The shares a donut draws: the named figures the report carries with a value above zero. */
export const donutShares = (rows: Named[]): ReportFigure[] =>
  rows.flatMap((r) => (r.figure !== null && r.figure.value > 0 ? [r.figure] : []));

/** A card as the dashboard holds it: who proposed it, and what its source is called. */
export interface StoredCard {
  card: DashboardCard;
  sourceName: string;
  submittedBy: string;
  agentName: string | null;
  createdAt: string;
}

/** A proposed card's line under 待确认的卡片: what it would draw, of what, and who proposed it. */
export const proposedLine = (c: StoredCard) => ({
  id: c.card.id,
  title: c.card.title,
  view: VIEW_WORD[c.card.view.kind],
  source: c.sourceName,
  by: c.agentName ?? c.submittedBy,
});
