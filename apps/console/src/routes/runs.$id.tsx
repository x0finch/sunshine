// A strategy's runs, the newest first: each call into it, why it came, how long it took and how it
// ended. One opened shows its steps; the "…" shows its timetable. Whoever may read it sees them.
import type { RunRead, RunRecord, RunRow, RunStep, StrategyRecord } from "@sunshine/shared/records";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { queries } from "@/api";
import { Empty, Facts, Failed, Row, Step, Thing, Warn } from "@/parts/frame";
import { GrayRows } from "@/parts/opening";
import { Sheet, Sheets } from "@/parts/sheet";
import { howOf, nextOf } from "@/timetable";

export const Route = createFileRoute("/runs/$id")({ component: Runs });

const two = (n: number) => String(n).padStart(2, "0");
/** A time in the phone's clock: the day only when it is not today. */
function when(at: number): string {
  const d = new Date(at);
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString()
    ? clock
    : `${d.getMonth() + 1}/${d.getDate()} ${clock}`;
}
const seconds = (ms: number) => (ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`);
const ENDED: Record<RunRecord["end"], string> = { done: "", failed: "失败", cut: "中断" };
/** What a tool did: one that reads was asked, the rest were used, such as one that proposes. */
const verb = (tool: string) => (/\.read|^历史/.test(tool) ? "查了" : "用了");

function Runs() {
  const { id } = Route.useParams();
  const strategy = useQuery(queries.strategy(id));
  const board = useQuery(queries.board).data;
  const runs = useInfiniteQuery(queries.runs(id));
  const [open, setOpen] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = runs;
  useEffect(() => {
    // Older ones come as one scrolls down to them.
    const seen = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting && hasNextPage && !isFetchingNextPage) void fetchNextPage();
    });
    if (end.current) seen.observe(end.current);
    return () => seen.disconnect();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  if (strategy.error || runs.error) return <Failed error={strategy.error ?? runs.error} />;
  const s = strategy.data?.strategy ?? null;
  const name = strategy.data?.strategy?.name ?? "";
  const list = runs.data?.pages.flatMap((p) => p.runs);
  const offline = board?.link.state === "offline";
  return (
    <Thing
      of="strategy"
      no="运行记录"
      title={name}
      back={`/strategies/${id}`}
      onMore={() => setTable(true)}
    >
      <div className="mt-3" />
      {list === undefined ? (
        <GrayRows />
      ) : list.length === 0 ? (
        <Empty>还没有运行过</Empty>
      ) : (
        <ul>
          {list.map((r) => (
            <li key={r.id}>
              <Line r={r} open={() => setOpen(r.id)} />
            </li>
          ))}
        </ul>
      )}
      <div ref={end} className="h-4" />
      {isFetchingNextPage && <GrayRows />}
      <Sheets>{open !== null && <RunSheet id={open} close={() => setOpen(null)} />}</Sheets>
      <Sheets>
        {table && (
          <Sheet open onClose={() => setTable(false)} title="时间表">
            <Timetable s={s} offline={offline} />
          </Sheet>
        )}
      </Sheets>
    </Thing>
  );
}

/** One run in the list: what it was, its last word or why it did not end well, when and how long. */
function Line({ r, open }: { r: RunRow; open: () => void }) {
  const last =
    r.end === "done" ? (
      r.last
    ) : (
      <span className={r.end === "failed" ? "text-loss" : "text-warning"}>
        {ENDED[r.end]}：{r.last}
      </span>
    );
  return (
    <Row
      onClick={open}
      title={r.title}
      aside={<span className="shrink-0 text-dim tabular-nums">{when(Date.parse(r.at))}</span>}
      under={last}
      end={r.end === "cut" ? undefined : seconds(r.took)}
    />
  );
}

/** When each of its timed actions comes next, the soonest first; only to look at. */
function Timetable({ s, offline }: { s: StrategyRecord | null; offline: boolean }) {
  const now = useNow();
  if (!s) return <GrayRows />;
  if (s.state === "off") return <Warn>策略已下线，到点不运行。重新上线后按清单重排。</Warn>;
  if (offline) return <Warn>引擎离线，到点不运行。引擎回来后，错过的各补一次。</Warn>;
  const entries = s.timetable ?? [];
  if (entries.length === 0) return <p className="pb-4 text-sm text-dim">它不定时运行</p>;
  // A moment in the past that is still listed comes at once: it waits for the engine.
  const shown = entries
    .map((e) => ({ e, at: nextOf(e, now) }))
    .filter((x): x is { e: (typeof entries)[number]; at: number } => x.at !== null)
    .sort((a, b) => a.at - b.at);
  return (
    <ul className="-mx-6">
      {shown.map(({ e, at }) => (
        <li key={e.name}>
          <Row
            of={e.own ? "once" : undefined}
            title={e.title}
            aside={
              <span className="shrink-0 text-dim tabular-nums">{when(Math.max(at, now))}</span>
            }
            under={howOf(e)}
          />
        </li>
      ))}
    </ul>
  );
}

const LABEL: Record<RunStep["kind"], string> = {
  ...{ why: "开始", read: "", log: "日志", state: "", order: "提了单", notice: "通知" },
  ...{ cron: "时间表", error: "出错" },
};
/** One step, as 动态 says what happened. */
function StepLine({
  s,
  reads,
}: {
  s: RunStep;
  reads: (step: Extract<RunStep, { kind: "read" }>) => void;
}) {
  if (s.kind === "read") {
    const n = s.reads.length + s.left;
    const ms = s.reads.reduce((a, r) => a + r.ms, 0);
    return (
      <Step who={verb(s.tool)} what={`${s.tool} ${n} 次 ${seconds(ms)}`} onClick={() => reads(s)} />
    );
  }
  if (s.kind === "state")
    return <Step who={s.label} what={`${s.from || "空"} → ${s.to || "空"}`} />;
  if (s.kind === "order")
    return <Step who={LABEL.order} what={`#${s.id}`} to={`/orders/${s.id}`} />;
  if (s.kind === "cron") return <Step who={LABEL.cron} what={`${s.title} ${s.to}`} />;
  return <Step who={LABEL[s.kind]} what={s.text} bad={s.kind === "error"} />;
}

/** One run, step by step, the newest first; a read opens the reads of it, and one of them what it
 * asked and was answered. */
function RunSheet({ id, close }: { id: number; close: () => void }) {
  const { data } = useQuery(queries.run(id));
  const [at, go] = useState<{ step?: Extract<RunStep, { kind: "read" }>; one?: RunRead }>({});
  if (at.step && at.one) {
    const { one } = at;
    return (
      <Sheet
        open
        onClose={close}
        title={at.step.tool}
        page={{ name: "one", depth: 2 }}
        back={() => go({ step: at.step })}
      >
        <div className="-mx-5 -mt-5 pb-4">
          <Facts
            list={[
              ["查什么", <Code key="asked">{one.asked}</Code>],
              ["用时", seconds(one.ms)],
              [
                one.ok ? "回了什么" : "出了什么错",
                <Code key="answer">
                  {one.answer}
                  {one.cut > 0 && (
                    <span className="block text-dim">只留了开头，省了 {one.cut} 个字</span>
                  )}
                </Code>,
              ],
            ]}
          />
        </div>
      </Sheet>
    );
  }
  if (at.step) {
    const { step } = at;
    return (
      <Sheet
        open
        onClose={close}
        title={`${verb(step.tool)} ${step.reads.length + step.left} 次`}
        page={{ name: "reads", depth: 1 }}
        back={() => go({})}
      >
        <ul className="-mx-6">
          {step.reads.map((r, i) => (
            <li key={i}>
              <Row
                onClick={() => go({ step, one: r })}
                title={step.tool}
                under={<span className={r.ok ? undefined : "text-loss"}>{r.asked}</span>}
                end={seconds(r.ms)}
                right={<ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />}
              />
            </li>
          ))}
        </ul>
        {step.left > 0 && <p className="pb-4 text-sm text-dim">还有 {step.left} 次没有留下</p>}
      </Sheet>
    );
  }
  const title = data ? `${data.title} ${when(Date.parse(data.at))}` : "运行经过";
  const steps = data ? [...data.steps].reverse() : [];
  return (
    <Sheet open onClose={close} title={title} page={{ name: "steps", depth: 0 }}>
      {!data ? (
        <GrayRows />
      ) : (
        <>
          <p className="-mt-2 pb-4 text-[0.8125rem] text-dim tabular-nums">
            {data.end === "cut"
              ? "中断：引擎在运行中停了"
              : `用了 ${seconds(data.took)} ${ENDED[data.end]}`}
          </p>
          {data.left > 0 && (
            <p className="pb-3 text-sm text-dim">后面还有 {data.left} 步没有留下</p>
          )}
          <ol>
            {steps.map((s, i) => (
              <StepLine key={i} s={s} reads={(step) => go({ step })} />
            ))}
          </ol>
        </>
      )}
    </Sheet>
  );
}

/** The clock, read again every second: times that passed move on. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const Code = ({ children }: { children: ReactNode }) => (
  <code className="text-[0.8125rem] wrap-anywhere">{children}</code>
);
