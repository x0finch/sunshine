// A card an agent proposed and a human chose to show: one view of the catalog in
// contracts/schemas/card.schema.json, drawn from what its source reported of itself.
import {
  DonutChart,
  DonutChartCenter,
  DonutChartLegend,
  DonutChartPlot,
} from "@sunshine/ui/components/charts/donut-chart";
import {
  LineChart,
  LineChartPlot,
  LineChartTooltip,
} from "@sunshine/ui/components/charts/line-chart";
import { Sparkline } from "@sunshine/ui/components/charts/sparkline";
import { Button } from "@sunshine/ui/components/motion/button";
import { Skeleton } from "@sunshine/ui/components/skeleton";
import { Link } from "@tanstack/react-router";
import { CardFrame } from "@/components/dashboard-card";
import { Figure } from "@/components/figure";
import { Details, FigureValue, Line, PositionsTable } from "@/components/strategy-report";
import { Muted } from "@/components/table";
import {
  MISSING,
  donutShares,
  trendLabel,
  type Drawing,
  type Named,
  type StoredCard,
  type Trend,
} from "@/lib/dashboard";
import { valueText } from "@/lib/report";
import { useHydrated } from "@/lib/use-hydrated";
import type { ReportFigure } from "@sunshine/signer/contracts";

const Missing = () => <Muted>{MISSING}</Muted>;

/** Named figures one to a line; one the report lacks says so in its place. */
function NamedFigures(props: { rows: Named[]; now: number }) {
  return (
    <dl className="flex flex-col gap-2">
      {props.rows.map((r) => (
        <Line key={r.name} label={r.name} mono={r.figure !== null && r.figure.kind !== "time"}>
          {r.figure === null ? <Missing /> : <FigureValue figure={r.figure} now={props.now} />}
        </Line>
      ))}
    </dl>
  );
}

const CLOCK = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const PLOT = 192;

/** One figure over the card's days. Its times are the viewer's own, so it is drawn in the browser. */
function Trendline(props: { figure: ReportFigure; trend: Trend; days: number; now: number }) {
  const hydrated = useHydrated();
  if (!hydrated) return <Skeleton style={{ height: PLOT }} className="w-full rounded-3xl" />;
  const { figure, trend } = props;
  const read = (value: number) => valueText({ ...figure, value }, props.now).text;
  return (
    <LineChart
      label={trendLabel(figure.name, props.days)}
      variant="area"
      categories={trend.at.map((at) => CLOCK.format(new Date(at)))}
      series={[
        { id: figure.name, name: figure.name, color: "var(--chart-1)", values: trend.values },
      ]}
      formatValue={read}
    >
      <LineChartPlot height={PLOT} />
      <LineChartTooltip />
    </LineChart>
  );
}

function Shares(props: { rows: Named[]; now: number }) {
  const shares = donutShares(props.rows);
  const lacking = props.rows.filter((r) => r.figure === null);
  const [first] = shares;
  return (
    <>
      {first !== undefined && (
        <DonutChart
          segments={shares.map((f, i) => ({
            id: f.name,
            name: f.name,
            color: `var(--chart-${(i % 5) + 1})`,
            value: f.value,
          }))}
          formatValue={(value) => valueText({ ...first, value }, props.now).text}
        >
          <div className="grid items-center gap-6 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
            <DonutChartPlot>
              <DonutChartCenter />
            </DonutChartPlot>
            <DonutChartLegend />
          </div>
        </DonutChart>
      )}
      {lacking.length > 0 && <NamedFigures rows={lacking} now={props.now} />}
    </>
  );
}

function Drawn(props: { drawing: Drawing; now: number }) {
  const { drawing: d, now } = props;
  switch (d.kind) {
    case "figures":
      return <NamedFigures rows={d.rows} now={now} />;
    case "donut":
      return <Shares rows={d.rows} now={now} />;
    case "line":
      return d.metric.figure === null ? (
        <NamedFigures rows={[d.metric]} now={now} />
      ) : (
        <Trendline figure={d.metric.figure} trend={d.trend} days={d.days} now={now} />
      );
    case "sparkline": {
      const { figure } = d.metric;
      if (figure === null) return <NamedFigures rows={[d.metric]} now={now} />;
      return (
        <div className="flex items-end justify-between gap-6">
          <Figure label={figure.name} value={valueText(figure, now).text} />
          {d.trend.values.length >= 2 && (
            <Sparkline
              data={d.trend.values}
              label={trendLabel(figure.name, d.days)}
              variant="area"
              color="var(--chart-1)"
              height={48}
              formatValue={(value) => valueText({ ...figure, value }, now).text}
              className="w-40 shrink-0"
            />
          )}
        </div>
      );
    }
    case "positions":
      if (d.positions === null) return <Missing />;
      return d.positions.length === 0 ? (
        <p className="text-sm text-muted-foreground">无持仓</p>
      ) : (
        <PositionsTable positions={d.positions} now={now} />
      );
    case "details":
      return d.details === null ? <Missing /> : <Details details={d.details} now={now} />;
  }
}

export function AgentCardView(props: {
  stored: StoredCard;
  drawing: Drawing;
  now: number;
  busy: boolean;
  onRemove: () => void;
}) {
  const { card, sourceName } = props.stored;
  return (
    <CardFrame
      title={card.title}
      aside={
        <>
          <Link
            to="/run/$id"
            params={{ id: card.source }}
            className="max-w-40 truncate text-xs text-muted-foreground hover:underline"
          >
            {sourceName}
          </Link>
          {/* Hidden until the card is pointed at or focused; always there under a finger. */}
          <div className="lg:opacity-0 lg:group-focus-within/card:opacity-100 lg:group-hover/card:opacity-100">
            <Button size="sm" variant="ghost" disabled={props.busy} onClick={props.onRemove}>
              移除
            </Button>
          </div>
        </>
      }
    >
      <Drawn drawing={props.drawing} now={props.now} />
    </CardFrame>
  );
}
