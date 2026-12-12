import { LineChart } from "@sunshine/ui/components/charts/line-chart";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { trade } from "@/components/order-list";
import { RunPending } from "@/components/route-states";
import { RunControls } from "@/components/run-controls";
import { useStrategyActions } from "@/components/strategy-actions";
import { Unread } from "@/components/unread";
import { RunHead } from "@/components/run-tabs";
import { Figure } from "@/components/figure";
import { Instrument } from "@/components/instrument";
import { LimitBar } from "@/components/limit-bar";
import { Empty } from "@/components/page";
import { StateWord } from "@/components/state-word";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { refusalText } from "@/lib/refusal";
import {
  amount,
  beatText,
  change,
  changeTone,
  readKeyText,
  RECEIPT_WORD,
  runBoard,
  runState,
  signedAmount,
  TRADING_WORD,
  type Trading,
} from "@/lib/run-board";
import { REQUEST_WORD } from "@/lib/requests";
import { axisLabel, isRange, RANGES, TODAY_NOTE, when, type Range } from "@/lib/run-history";
import {
  getAgentStrategy,
  getControls,
  getLibrary,
  getRunBoard,
  getRunHistory,
  listRecentOrders,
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
    const [facts, recent, history, controls, agent, library] = await Promise.all([
      getRunBoard(),
      soft(listRecentOrders({ data: params.id })),
      soft(getRunHistory({ data: { id: params.id, range: deps.range } })),
      soft(getControls({ data: params.id })),
      soft(getAgentStrategy({ data: params.id })),
      soft(getLibrary()),
    ]);
    return { facts, recent, history, controls, agent, library: library?.keys ?? null };
  },
  head,
  pendingComponent: RunPending,
  component: Run,
});

const STATE_TONE: Record<Trading, "success" | "warning" | "danger"> = {
  ACTIVE: "success",
  REDUCING: "warning",
  HALTED: "danger",
};

const REFUSED = new Set(["rejected", "refused"]);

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
 * The curve's vertical range: its own lowest and highest values with a little room, so a
 * change of a few ten-thousandths shows its shape instead of a flat line above zero.
 */
function around(values: number[]): [number, number] {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.2, Math.abs(hi) * 0.0005, 0.0001);
  return [lo - pad, hi + pad];
}

/** One live strategy: what it holds, how near its limits it is, whether its host is alive. */
function Run() {
  const { facts, recent, history, controls, agent, library } = Route.useLoaderData();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const r = board.rows.find((row) => row.id === id);
  const own = useStrategyActions({ a: agent, env: r?.env ?? "demo", library });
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
  const readKey = readKeyText(r.readKeys);

  return (
    <>
      <RunHead
        id={id}
        current="run"
        env={r.env}
        version={r.version}
        state={<StateWord tone={state.tone}>{state.word}</StateWord>}
        actions={
          controls === null ? (
            <Unread />
          ) : (
            <>
              {/* A phone keeps the strip above its navigation to two pills: these go here. */}
              <div className="flex gap-3 md:hidden">{own.pills}</div>
              <RunControls
                strategy={id}
                trading={r.trading}
                reason={r.reason}
                resumeOf={
                  board.global !== null &&
                  board.global.state === r.trading &&
                  board.global.reason === r.reason
                    ? "*"
                    : id
                }
                positions={r.positions}
                reportedAt={
                  r.heartbeat.ageSecs === null
                    ? null
                    : new Date(Date.parse(controls.now) - r.heartbeat.ageSecs * 1000).toISOString()
                }
                controls={controls}
                more={own.pills}
              />
            </>
          )
        }
      />

      {/* ≥1280 px two columns (#72 desktop 2): equity, its curve and the positions on the
          left; limits, health, state history and the latest orders on the right. */}
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] xl:gap-x-16">
        <div className="flex min-w-0 flex-col gap-12">
          <div className="flex flex-col gap-6">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <Figure
                label="权益 · BTC"
                value={amount(r.equity)}
                tone={stale ? "text-muted-foreground" : undefined}
                change={{
                  text: `${today === null ? "—" : signedAmount(today)}${
                    stale ? ` · ${when(new Date(now - age * 1000).toISOString(), now)}` : ""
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
          <Block title="限额">
            {r.usage.length === 0 ? (
              <p className="text-sm text-muted-foreground">—</p>
            ) : (
              <dl className="flex flex-col gap-4">
                {r.usage.map((u) => (
                  <div key={u.label} className="flex items-center gap-6 text-sm">
                    <dt className="w-20 shrink-0 text-muted-foreground">{u.label}</dt>
                    <dd className="min-w-0 flex-1">
                      <LimitBar used={u.used} cap={u.cap} near={u.near} label={u.label} />
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </Block>

          <Block title="健康">
            <dl className="flex flex-col gap-2">
              <Line label="心跳">
                <span className={r.heartbeat.lost ? "text-destructive" : undefined}>
                  {r.running && !r.heartbeat.reported ? "未上报" : beatText(r.heartbeat)}
                </span>
              </Line>
              <Line label="保证金率" mono>
                {r.marginRatio ?? "—"}
              </Line>
              <Line label="读取密钥">
                {readKey.missing ? (
                  <Link
                    to="/keys/$strategy"
                    params={{ strategy: r.id }}
                    className="text-warn underline-offset-4 hover:underline"
                  >
                    {readKey.text}
                  </Link>
                ) : (
                  readKey.text
                )}
              </Line>
              <Line label="下次决策">—</Line>
              {r.reason !== null && (
                <Line label="原因">
                  <span className="text-warn">{r.reason}</span>
                </Line>
              )}
            </dl>
          </Block>

          <Block title="状态变化">
            {history === null ? (
              <Unread />
            ) : history.states.length === 0 ? (
              <p className="text-sm text-muted-foreground">—</p>
            ) : (
              <ul className="flex flex-col gap-4">
                {history.states.map((c) => (
                  <li
                    key={`${c.ts}-${c.state}-${c.all}-${c.act}`}
                    className="flex items-baseline justify-between gap-4 text-sm"
                  >
                    <span className="min-w-0 break-words">
                      {c.act !== null ? (
                        REQUEST_WORD[c.act]
                      ) : (
                        <StateWord tone={STATE_TONE[c.state as Trading] ?? "neutral"}>
                          {TRADING_WORD[c.state as Trading] ?? c.state}
                        </StateWord>
                      )}
                      {(c.all || c.reason !== "") && (
                        <span className="text-muted-foreground">
                          {` · ${c.all ? "全部策略" : ""}${c.all && c.reason !== "" ? " " : ""}${c.reason}`}
                        </span>
                      )}
                    </span>
                    <span
                      suppressHydrationWarning
                      className="shrink-0 text-xs text-muted-foreground tabular-nums"
                    >
                      {when(c.ts, now)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Block>

          <Block
            title="最近订单"
            aside={
              <Link
                to="/run/$id/orders"
                params={{ id }}
                className="rounded-full text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                全部
              </Link>
            }
          >
            {recent === null ? (
              <Unread />
            ) : recent.length === 0 ? (
              <p className="text-sm text-muted-foreground">暂无订单</p>
            ) : (
              <ul className="flex flex-col gap-4">
                {recent.slice(0, 8).map((o) => {
                  const refused = REFUSED.has(o.status);
                  const why = refused ? refusalText(o.detail) : null;
                  return (
                    <li key={o.item} className="flex items-baseline gap-4 text-sm">
                      <span
                        suppressHydrationWarning
                        className="w-16 shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
                      >
                        {when(o.ts, now)}
                      </span>
                      <span className="min-w-0 break-words">
                        {trade(o)}
                        <span className={refused ? "text-destructive" : undefined}>
                          {` ${RECEIPT_WORD[o.status] ?? o.status}`}
                        </span>
                        {o.fill !== null && (
                          <span className="font-mono tabular-nums">{` ${o.fill.avg_price}`}</span>
                        )}
                        {why !== null && (
                          <span className="text-muted-foreground" title={why.original}>
                            {` · ${why.text}`}
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </Block>
        </div>
      </div>
      {/* Room for the two pills a phone keeps above its navigation. */}
      <div aria-hidden className="h-16 md:hidden" />
      {own.dialog}
    </>
  );
}
