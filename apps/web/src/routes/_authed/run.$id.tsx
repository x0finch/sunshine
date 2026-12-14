import { LineChart } from "@sunshine/ui/components/charts/line-chart";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CommandMenu, useServerNow } from "@/components/command-menu";
import { RunPending } from "@/components/route-states";
import { useStrategyActions } from "@/components/strategy-actions";
import { Unread } from "@/components/unread";
import { RunHead } from "@/components/run-tabs";
import { Figure } from "@/components/figure";
import { Instrument } from "@/components/instrument";
import { Empty } from "@/components/page";
import { StateWord } from "@/components/state-word";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { statusValue, type StatusLine } from "@/lib/commands";
import {
  amount,
  beatText,
  change,
  changeTone,
  marginPercent,
  runBoard,
  runState,
  signedAmount,
} from "@/lib/run-board";
import { axisLabel, isRange, RANGES, TODAY_NOTE, when, type Range } from "@/lib/run-history";
import {
  getAgentStrategy,
  listSubaccountNames,
  getCommands,
  getRunBoard,
  getRunHistory,
} from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { soft, STALE_SECS } from "@/lib/soft";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id")({
  // The curve's range is in the address, so a reload and a shared link keep it.
  validateSearch: (q: Record<string, unknown>): { range?: Range } =>
    isRange(q.range) && q.range !== "7d" ? { range: q.range } : {},
  loaderDeps: ({ search }) => ({ range: search.range ?? "7d" }),
  loader: async ({ params, deps }) => {
    // The board's facts are the page; the rest are blocks that may fail on their own.
    const [facts, history, commands, agent, names] = await Promise.all([
      getRunBoard(),
      soft(getRunHistory({ data: { id: params.id, range: deps.range } })),
      soft(getCommands({ data: params.id })),
      soft(getAgentStrategy({ data: params.id })),
      listSubaccountNames().catch(() => null),
    ]);
    return { facts, history, commands, agent, names };
  },
  head,
  pendingComponent: RunPending,
  component: Run,
});

/** One block of the page: a title and what it holds, set apart by spacing alone (DESIGN.md §1). */
function Block(props: { title: string; aside?: ReactNode; children: ReactNode }) {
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

/** Label and value on one line, the value at the right (#72 desktop 2, health). */
function Line(props: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-6 text-sm">
      <dt className="shrink-0 text-muted-foreground">{props.label}</dt>
      <dd className={cn("min-w-0 truncate text-right", props.mono && "font-mono tabular-nums")}>
        {props.children}
      </dd>
    </div>
  );
}

/**
 * One status line a strategy reported (#86): a text, or a time it gave in UTC, shown relative to
 * now in the viewer's own zone, the exact local time in its title (a long press on a phone).
 * Rendered in the browser's zone, so the server's markup may differ until it hydrates.
 */
function Status(props: { line: StatusLine; now: number }) {
  const v = statusValue(props.line, props.now);
  return (
    <Line label={props.line.label}>
      <span suppressHydrationWarning title={v.exact ?? undefined}>
        {v.text}
      </span>
    </Line>
  );
}

/**
 * The curve's vertical range: its own lowest and highest values with a little room, so a
 * change of a few ten-thousandths shows its shape instead of a flat line above zero.
 */
function around(values: number[]): [number, number] {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.2, Math.abs(hi) * 0.0005, 0.0001);
  return [lo - pad, hi + pad];
}

/** One live strategy: what it holds, whether its host is alive, what it says of itself. */
function Run() {
  const { facts, history, commands, agent, names } = Route.useLoaderData();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const r = board.rows.find((row) => row.id === id);
  const own = useStrategyActions({ a: agent, names });
  const ticking = useServerNow(commands?.now ?? facts.now);
  if (r === undefined)
    return (
      <>
        <RunHead id={id} current="run" />
        <Empty>没有这个名称的上线策略</Empty>
      </>
    );
  const state = runState(r);
  const today = history === null ? null : change(r.equity, history.opening ?? undefined);
  const range: Range = history?.range ?? search.range ?? "7d";
  const age = r.heartbeat.ageSecs;
  const stale = age !== null && age > STALE_SECS;

  return (
    <>
      <RunHead
        id={id}
        name={r.name}
        current="run"
        env={r.env}
        version={r.version}
        state={<StateWord tone={state.tone}>{state.word}</StateWord>}
        actions={
          commands === null ? (
            <Unread />
          ) : (
            <>
              {/* A phone keeps the strip above its navigation to the menu: these go here. */}
              <div className="flex gap-3 md:hidden">{own.pills}</div>
              <CommandMenu strategy={id} name={r.name} commands={commands} more={own.pills} />
            </>
          )
        }
      />

      {/* ≥1280 px two columns (#72 desktop 2): equity, its curve and the positions on the
          left; health and what the strategy reports of itself on the right. */}
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] xl:gap-x-16">
        <div className="flex min-w-0 flex-col gap-12">
          <div className="flex flex-col gap-6">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <Figure
                label="权益（BTC）"
                value={amount(r.equity)}
                tone={stale ? "text-muted-foreground" : undefined}
                change={{
                  text: `${today === null ? "—" : signedAmount(today)}${
                    stale ? `  ${when(new Date(now - age * 1000).toISOString(), now)}` : ""
                  }`,
                  tone: today === null || stale ? "text-muted-foreground" : changeTone(today),
                  title: TODAY_NOTE,
                }}
              />
              <Tabs
                value={range}
                onValueChange={(v) =>
                  void navigate({
                    to: "/run/$id",
                    params: { id },
                    search: v === "7d" ? {} : { range: v as Range },
                    replace: true,
                  })
                }
              >
                <TabsList>
                  {(Object.keys(RANGES) as Range[]).map((k) => (
                    <TabsTrigger key={k} value={k}>
                      {RANGES[k].label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
            {history === null ? (
              <div className="flex h-72 items-center justify-center">
                <Unread />
              </div>
            ) : history.curve.length < 2 ? (
              <div className="flex h-72 items-center justify-center text-sm text-muted-foreground">
                —
              </div>
            ) : (
              <LineChart
                label="权益曲线"
                variant="area"
                domain={around(history.curve.map((p) => p.equity))}
                categories={history.curve.map((p) => axisLabel(p.ts, range))}
                series={[
                  {
                    id: "equity",
                    name: "权益",
                    color: "var(--chart-1)",
                    values: history.curve.map((p) => p.equity),
                  },
                ]}
                formatValue={(v) => amount(v)}
                formatTick={(v) => v.toFixed(4)}
              />
            )}
          </div>

          <Block title="持仓">
            {r.positions.length === 0 ? (
              <p className="text-sm text-muted-foreground">无持仓</p>
            ) : (
              <Table
                label="持仓"
                cols="minmax(14rem,1fr) 5rem 6rem 6rem"
                head={[
                  "合约",
                  <span key="n" className="block text-right">
                    张数
                  </span>,
                  <span key="p" className="block text-right">
                    均价
                  </span>,
                  <span key="f" className="block text-right">
                    浮动
                  </span>,
                ]}
              >
                {r.positions.map((p) => (
                  <Tr key={p.instrument} className="lg:min-h-16">
                    <Td className={PHONE.title}>
                      <Instrument name={p.instrument} />
                    </Td>
                    <Td className={cn(PHONE.side, "justify-end")}>
                      <span className="font-mono tabular-nums">
                        {Number(p.contracts) > 0 ? `+${p.contracts}` : p.contracts}
                      </span>
                    </Td>
                    <Td className={cn(PHONE.hidden, "justify-end")}>
                      <Muted>—</Muted>
                    </Td>
                    <Td className={cn(PHONE.hidden, "justify-end")}>
                      <Muted>—</Muted>
                    </Td>
                  </Tr>
                ))}
              </Table>
            )}
          </Block>
        </div>

        <div className="flex min-w-0 flex-col gap-12">
          <Block title="健康">
            <dl className="flex flex-col gap-2">
              <Line label="心跳">
                <span className={r.heartbeat.lost ? "text-destructive" : undefined}>
                  {r.running && !r.heartbeat.reported ? "未上报" : beatText(r.heartbeat)}
                </span>
              </Line>
              <Line label="保证金率" mono>
                {marginPercent(r.marginRatio)}
              </Line>
              {(commands?.panel?.status ?? []).map((line) => (
                <Status key={line.label} line={line} now={ticking} />
              ))}
            </dl>
          </Block>
        </div>
      </div>
      {/* Room for the strip a phone keeps above its navigation. */}
      <div aria-hidden className="h-16 md:hidden" />
      {own.dialog}
    </>
  );
}
