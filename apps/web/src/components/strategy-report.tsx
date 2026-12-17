import { Button } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Instrument } from "@/components/instrument";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import type {
  Report,
  ReportDetail,
  ReportFigure,
  ReportPosition,
} from "@sunshine/signer/contracts";
import { relativeTime } from "@/lib/commands";
import { changeTone } from "@/lib/run-board";
import { KIND } from "@/lib/manifest";
import { knows, pieces, valueText, type Piece } from "@/lib/report";
import { refreshReport } from "@/lib/server/console-fns";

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

/** Named values of a report, one to a line, each read by its kind. */
export function Figures(props: { figures: ReportFigure[]; now: number; signed?: boolean }) {
  return (
    <dl className="flex flex-col gap-2">
      {props.figures.map((f, i) => {
        const v = valueText(f, props.now, { signed: props.signed });
        return (
          <Line key={`${f.name}${i}`} label={f.name} mono={f.kind !== "time"}>
            <span
              suppressHydrationWarning
              title={v.exact}
              className={props.signed ? changeTone(f.value) : undefined}
            >
              {v.text}
            </span>
          </Line>
        );
      })}
    </dl>
  );
}

/** A report's positions as a table: what it holds, which way, how much and until when. */
export function PositionsTable(props: { positions: ReportPosition[]; now: number }) {
  const { positions, now } = props;
  return (
    <Table
      label="持仓"
      cols="minmax(14rem,1fr) 3.5rem 5rem 9rem"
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
        <Tr key={`${p.instrument}${i}`} className="lg:min-h-16">
          <Td className={cn(PHONE.title, "flex-col items-start gap-1")}>
            <Instrument name={p.instrument} />
            {p.note !== undefined && (
              <span className="text-sm text-muted-foreground">{p.note}</span>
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

/**
 * 刷新 as it goes: asked, then read again while the strategy answers. It has answered when the
 * kept report is newer than the one shown when the human pressed; when none comes in time, or
 * the ask could not be stored, the page says so instead of falling silent.
 */
type RefreshState =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "unanswered" }
  | { kind: "failed" };

function Refresh(props: { strategy: string; madeAt: string | null; noun: string }) {
  const router = useRouter();
  const [state, setState] = useState<RefreshState>({ kind: "idle" });
  const latest = useRef(props.madeAt);
  useEffect(() => {
    latest.current = props.madeAt;
  }, [props.madeAt]);
  const press = async () => {
    const before = latest.current;
    setState({ kind: "asking" });
    try {
      await refreshReport({ data: props.strategy });
    } catch {
      setState({ kind: "failed" });
      return;
    }
    // The strategy's node takes the request within a few seconds.
    for (const ms of [2000, 3000, 5000, 5000]) {
      await new Promise((done) => setTimeout(done, ms));
      await router.invalidate();
      if (latest.current !== before) {
        setState({ kind: "idle" });
        return;
      }
    }
    setState({ kind: "unanswered" });
  };
  return (
    <span className="flex items-center gap-3">
      {state.kind === "unanswered" && <Muted>{`${props.noun}暂未回应`}</Muted>}
      {state.kind === "failed" && (
        <span className="text-sm text-destructive">未能发出刷新请求</span>
      )}
      <Button
        size="sm"
        variant="secondary"
        disabled={state.kind === "asking"}
        onClick={() => void press()}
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
        {props.madeAt === null
          ? `${noun}自报`
          : `${noun}自报 ${relativeTime(props.madeAt, now).text}`}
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
          <Line label="下次决策">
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
