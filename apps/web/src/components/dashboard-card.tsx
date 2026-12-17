import { Sparkline } from "@sunshine/ui/components/charts/sparkline";
import { cn } from "@sunshine/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, type ReactNode } from "react";
import { Badge } from "@/components/badge";
import { CARD_HANDLE, useMovable } from "@/components/dashboard-grid";
import { StateWord } from "@/components/state-word";
import { Muted } from "@/components/table";
import {
  TREND_DAYS,
  freshness,
  trendLabel,
  type CardMetric,
  type DefaultCard,
} from "@/lib/dashboard";
import { MOVE_CARD } from "@/lib/dashboard-layout";
import { valueText } from "@/lib/report";
import { useReportRefresh } from "@/lib/use-report-refresh";

/** One card of the dashboard: a title and what it holds, set apart by spacing alone. */
export function CardFrame(props: {
  title: ReactNode;
  label?: string | null;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const movable = useMovable();
  return (
    <section className="group/card flex min-w-0 flex-col gap-6">
      <div
        role={movable ? "group" : undefined}
        aria-label={movable ? MOVE_CARD : undefined}
        className={cn(CARD_HANDLE, "flex min-h-8 items-center justify-between gap-4")}
      >
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-lg font-semibold">{props.title}</h2>
          {props.label != null && <Badge>{props.label}</Badge>}
        </div>
        {props.aside !== undefined && (
          <div className="flex shrink-0 items-center gap-4 text-sm">{props.aside}</div>
        )}
      </div>
      {props.children}
    </section>
  );
}

/** A figure's reported values as a small line, read in the figure's own kind. */
export function Trend(props: {
  metric: CardMetric;
  days: number;
  now: number;
  className?: string;
}) {
  const { figure, trend } = props.metric;
  if (trend === null) return <span aria-hidden className={props.className} />;
  return (
    <Sparkline
      data={trend.values}
      label={trendLabel(figure.name, props.days)}
      color="var(--chart-1)"
      height={32}
      formatValue={(value) => valueText({ ...figure, value }, props.now).text}
      className={props.className}
    />
  );
}

/** A report's figures, one to a line: its name, its trend when it has one, its value. */
export function TrendFigures(props: { metrics: CardMetric[]; days: number; now: number }) {
  return (
    <dl className="grid grid-cols-[minmax(0,1fr)_6rem_auto] gap-x-4 gap-y-2">
      {props.metrics.map((m, i) => {
        const v = valueText(m.figure, props.now);
        return (
          <div
            key={`${m.figure.name}${i}`}
            className="col-span-3 grid min-h-8 grid-cols-subgrid items-center text-sm"
          >
            <dt className="truncate text-muted-foreground">{m.figure.name}</dt>
            <Trend metric={m} days={props.days} now={props.now} className="w-24" />
            <dd
              suppressHydrationWarning
              title={v.exact}
              className={cn(
                "truncate text-right",
                m.figure.kind !== "time" && "font-mono tabular-nums",
              )}
            >
              {v.text}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/**
 * How fresh a card's reading is. A source whose reading is older than it allows is asked to read
 * again as the page opens, once for each reading, and the previous one stays on show meanwhile.
 */
function Fresh(props: { card: DefaultCard; now: number; open: boolean }) {
  const { card, open } = props;
  const { state, ask } = useReportRefresh(card.id, card.madeAt);
  const asked = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!open || !card.stale || asked.current === card.madeAt) return;
    asked.current = card.madeAt;
    void ask();
  }, [open, card.stale, card.madeAt, ask]);
  const f = freshness(state.kind, card, props.now);
  return (
    <span
      suppressHydrationWarning
      aria-live="polite"
      className={cn("text-xs", f.bad ? "text-destructive" : "text-muted-foreground")}
    >
      {f.text}
    </span>
  );
}

/** The card every enabled strategy and data source has: what it last said of itself. */
export function DefaultCardView(props: {
  card: DefaultCard;
  now: number;
  /**
   * False in the markup drawn before the grid has its width, which the grid then replaces: a
   * card asks its source only once it is in the grid, or it would ask twice.
   */
  open: boolean;
}) {
  const { card, now } = props;
  return (
    <CardFrame
      title={
        <Link to="/run/$id" params={{ id: card.id }} className="hover:underline">
          {card.name}
        </Link>
      }
      label={card.label}
      aside={
        <>
          <Fresh card={card} now={now} open={props.open} />
          <StateWord tone={card.state.tone}>{card.state.word}</StateWord>
        </>
      }
    >
      {card.summary === null ? <Muted>—</Muted> : <p className="text-base">{card.summary}</p>}
      {card.metrics.length > 0 && (
        <TrendFigures metrics={card.metrics} days={TREND_DAYS} now={now} />
      )}
    </CardFrame>
  );
}
