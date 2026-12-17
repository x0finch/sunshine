import { Button } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import type { ReactNode } from "react";
import { Instrument } from "@/components/instrument";
import { Muted, PHONE, TIGHT, Table, Td, Tr } from "@/components/table";
import type {
  Report,
  ReportDetail,
  ReportFigure,
  ReportPosition,
} from "@sunshine/signer/contracts";
import { relativeTime } from "@/lib/commands";
import { changeTone } from "@/lib/run-board";
import { KIND } from "@/lib/manifest";
import {
  ASK_FAILED,
  knows,
  nextWord,
  pieces,
  reportedBy,
  unanswered,
  valueText,
  type Piece,
} from "@/lib/report";
import { useReportRefresh } from "@/lib/use-report-refresh";

/** One block of the run page: a title and what it holds, set apart by spacing alone. */
export function Block(props: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-6">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-lg font-semibold">{props.title}</h2>
        {props.aside}
      </div>
      {props.children}
    </section>
  );
}

export function Line(props: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-6 text-sm">
      <dt className="shrink-0 text-muted-foreground">{props.label}</dt>
      <dd className={cn("min-w-0 truncate text-right", props.mono && "font-mono tabular-nums")}>
        {props.children}
      </dd>
    </div>
  );
}

/** A time a strategy gave (UTC), relative to now in the viewer's zone; exact on hover. */
function At(props: { at: string; now: number }) {
  const r = relativeTime(props.at, props.now);
  return (
    <span suppressHydrationWarning title={r.exact}>
      {r.text}
    </span>
  );
}

function Detail(props: { parts: Piece[]; now: number }) {
  return (
    <p className="text-sm leading-6 break-words">
      {props.parts.map((p, i) =>
        p.kind === "text" ? (
          p.text
        ) : p.kind === "bold" ? (
          <strong key={i} className="font-semibold">
            {p.text}
          </strong>
        ) : p.kind === "code" ? (
          <code key={i} className="font-mono">
            {p.text}
          </code>
        ) : p.kind === "link" ? (
          <a key={i} href={p.href} target="_blank" rel="noreferrer noopener" className="underline">
            {p.text}
          </a>
        ) : p.kind === "time" ? (
          <At key={i} at={p.at} now={props.now} />
        ) : (
          <br key={i} />
        ),
      )}
    </p>
  );
}

/** One named value of a report, read by its kind. */
export function FigureValue(props: { figure: ReportFigure; now: number; signed?: boolean }) {
  const v = valueText(props.figure, props.now, { signed: props.signed });
  return (
    <span
      suppressHydrationWarning
      title={v.exact}
      className={props.signed ? changeTone(props.figure.value) : undefined}
    >
      {v.text}
    </span>
  );
}

/** Named values of a report, one to a line, each read by its kind. */
export function Figures(props: { figures: ReportFigure[]; now: number; signed?: boolean }) {
  return (
    <dl className="flex flex-col gap-2">
      {props.figures.map((f, i) => (
        <Line key={`${f.name}${i}`} label={f.name} mono={f.kind !== "time"}>
          <FigureValue figure={f} now={props.now} signed={props.signed} />
        </Line>
      ))}
    </dl>
  );
}

/** A report's positions as a table: what it holds, which way, how much and until when. */
export function PositionsTable(props: {
  positions: ReportPosition[];
  now: number;
  /** In a dashboard card, half a page wide: narrower columns and gaps, so nothing runs past it. */
  narrow?: boolean;
}) {
  const { positions, now } = props;
  return (
    <Table
      label="持仓"
      cols={
        props.narrow ? "minmax(0,1fr) 2rem 4.5rem 6.5rem" : "minmax(14rem,1fr) 3.5rem 5rem 9rem"
      }
      tight={props.narrow}
      head={[
        "合约",
        "方向",
        <span key="n" className="block text-right">
          数量
        </span>,
        <span key="e" className="block text-right">
          到期
        </span>,
      ]}
    >
      {positions.map((p, i) => (
        <Tr key={`${p.instrument}${i}`} className={cn("lg:min-h-16", props.narrow && TIGHT)}>
          <Td className={cn(PHONE.title, "flex-col items-start gap-1")}>
            <Instrument name={p.instrument} className="max-w-full truncate" />
            {p.note !== undefined && (
              <span className="max-w-full text-sm text-muted-foreground">{p.note}</span>
            )}
          </Td>
          <Td className={PHONE.hidden}>{p.side === "short" ? "空" : "多"}</Td>
          <Td className={cn(PHONE.side, "justify-end gap-1")}>
            <span className="lg:hidden">{p.side === "short" ? "空" : "多"}</span>
            <span className="font-mono tabular-nums">{valueText(p.size, now).text}</span>
          </Td>
          <Td className={cn(PHONE.hidden, "justify-end")}>
            {p.expires_at === undefined ? (
              <Muted>—</Muted>
            ) : (
              <Muted>
                <At at={p.expires_at} now={now} />
              </Muted>
            )}
          </Td>
        </Tr>
      ))}
    </Table>
  );
}

/** A report's details, each a paragraph in the strategy's own words. */
export function Details(props: { details: ReportDetail[]; now: number }) {
  return props.details.map((d, i) => (
    <Detail key={i} parts={pieces(d.text, d.format)} now={props.now} />
  ));
}

function Refresh(props: { strategy: string; madeAt: string | null; noun: string }) {
  const { state, ask } = useReportRefresh(props.strategy, props.madeAt);
  return (
    <span className="flex items-center gap-3">
      {state.kind === "unanswered" && <Muted>{unanswered(props.noun)}</Muted>}
      {state.kind === "failed" && <span className="text-sm text-destructive">{ASK_FAILED}</span>}
      <Button
        size="sm"
        variant="secondary"
        disabled={state.kind === "asking"}
        onClick={() => void ask()}
      >
        {state.kind === "asking" ? "刷新中" : "刷新"}
      </Button>
    </span>
  );
}

/**
 * What the strategy says of itself: its report, kept with when it was made, marked as its
 * own word. Its state and next decision, then its positions, profit, figures and details apart.
 */
export function StrategyReport(props: {
  strategy: string;
  report: Report | null;
  madeAt: string | null;
  now: number;
  /** A data source's report: named as its own, and without a positions block while it has none. */
  source?: boolean;
}) {
  const { report, now } = props;
  const noun = props.source === true ? KIND.source : KIND.strategy;
  const title = `${noun}报告`;
  const aside = (
    <div className="flex items-center gap-4">
      <span suppressHydrationWarning className="text-xs text-muted-foreground">
        {reportedBy(noun, props.madeAt, now)}
      </span>
      <Refresh strategy={props.strategy} madeAt={props.madeAt} noun={noun} />
    </div>
  );
  if (report === null)
    return (
      <Block title={title} aside={aside}>
        <Muted>—</Muted>
      </Block>
    );
  if (!knows(report))
    return (
      <Block title={title} aside={aside}>
        <p className="text-base">{report.summary}</p>
      </Block>
    );
  const positions = report.positions ?? [];
  const pnl = report.pnl ?? [];
  const metrics = report.metrics ?? [];
  const details = report.details ?? [];
  return (
    <>
      <Block title={title} aside={aside}>
        <p className="text-base">{report.summary}</p>
        <dl className="flex flex-col gap-2">
          {report.state !== undefined && <Line label="状态">{report.state}</Line>}
          <Line label={nextWord(props.source === true)}>
            {report.next_at == null ? <Muted>—</Muted> : <At at={report.next_at} now={now} />}
          </Line>
        </dl>
        <Details details={details} now={now} />
      </Block>

      {(positions.length > 0 || props.source !== true) && (
        <Block title="持仓">
          {positions.length === 0 ? (
            <p className="text-sm text-muted-foreground">无持仓</p>
          ) : (
            <PositionsTable positions={positions} now={now} />
          )}
        </Block>
      )}

      {pnl.length > 0 && (
        <Block title="收益">
          <Figures figures={pnl} now={now} signed />
        </Block>
      )}
      {metrics.length > 0 && (
        <Block title="数据">
          <Figures figures={metrics} now={now} />
        </Block>
      )}
    </>
  );
}
