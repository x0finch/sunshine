import { LineChart } from "@sunshine/ui/components/charts/line-chart";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { Badge } from "@/components/badge";
import { OrderList } from "@/components/order-list";
import { RunControls } from "@/components/run-controls";
import { RunTabs } from "@/components/run-tabs";
import { Figure } from "@/components/figure";
import { Instrument } from "@/components/instrument";
import { DetailHead, Empty, Section } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import {
  beatText,
  btc,
  change,
  changeTone,
  readKeyText,
  runBoard,
  runState,
  signedBtc,
  TRADING_WORD,
  type Trading,
} from "@/lib/run-board";
import { REQUEST_WORD } from "@/lib/requests";
import { axisLabel, isRange, RANGES, stamp, TODAY_NOTE, type Range } from "@/lib/run-history";
import {
  getControls,
  getRunBoard,
  getRunHistory,
  listRecentOrders,
} from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id")({
  // The curve's range is in the address, so a reload and a shared link keep it.
  validateSearch: (q: Record<string, unknown>): { range?: Range } =>
    isRange(q.range) && q.range !== "7d" ? { range: q.range } : {},
  loaderDeps: ({ search }) => ({ range: search.range ?? "7d" }),
  loader: async ({ params, deps }) => {
    const [facts, recent, history, controls] = await Promise.all([
      getRunBoard(),
      listRecentOrders({ data: params.id }),
      getRunHistory({ data: { id: params.id, range: deps.range } }),
      getControls({ data: params.id }),
    ]);
    return { facts, recent, history, controls };
  },
  head,
  component: Run,
});

const BACK = { to: "/", label: "运行" } as const;

const STATE_TONE: Record<Trading, "success" | "warning" | "danger"> = {
  ACTIVE: "success",
  REDUCING: "warning",
  HALTED: "danger",
};

/** One live strategy: what it holds, how near its limits it is, whether its host is alive. */
function Run() {
  const { facts, recent, history, controls } = Route.useLoaderData();
  const { id } = Route.useParams();
  const navigate = useNavigate();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const r = board.rows.find((row) => row.id === id);
  if (r === undefined)
    return (
      <>
        <DetailHead back={BACK} title={id} />
        <Empty>没有这个名称的上线策略</Empty>
      </>
    );
  const state = runState(r);
  const today = change(r.equity, history.opening ?? undefined);
  const range = history.range;

  return (
    <>
      <DetailHead
        back={BACK}
        title={<span className="font-mono">{id}</span>}
        badge={<Badge tone={state.tone}>{state.word}</Badge>}
        action={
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
          />
        }
      />
      <RunTabs id={id} current="run" />

      {/* Wide (2xl): equity and positions on the left; limits, health and history on the right.
          The latest orders span the page under both. */}
      <div className="grid gap-10 2xl:grid-cols-2 2xl:gap-x-12">
        <div className="flex min-w-0 flex-col gap-10">
          <Section title="权益">
            <div className="grid grid-cols-2 gap-x-6 gap-y-8">
              <Figure label="权益" value={btc(r.equity)} />
              <Figure
                label="今日权益变化"
                value={signedBtc(today)}
                tone={changeTone(today)}
                note={TODAY_NOTE}
              />
            </div>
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
            {history.curve.length < 2 ? (
              <Empty>还没有足够的权益记录</Empty>
            ) : (
              <LineChart
                label="权益曲线"
                variant="area"
                categories={history.curve.map((p) => axisLabel(p.ts, range))}
                series={[
                  {
                    id: "equity",
                    name: "权益",
                    color: "var(--chart-1)",
                    values: history.curve.map((p) => p.equity),
                  },
                ]}
                formatValue={(v) => btc(v)}
                formatTick={(v) => v.toFixed(4)}
              />
            )}
          </Section>

          <Section
            title="持仓"
            aside={r.heartbeat.ageSecs === null ? undefined : `${beatText(r.heartbeat)}上报`}
          >
            {r.positions.length === 0 ? (
              <Empty>无持仓</Empty>
            ) : (
              <Table
                label="持仓"
                cols="minmax(13rem,1fr) 6rem 6rem 6rem"
                head={["合约", "张数", "均价", "浮动盈亏"]}
              >
                {r.positions.map((p) => (
                  <Tr key={p.instrument}>
                    <Td className={PHONE.title}>
                      <Instrument name={p.instrument} className="font-medium" />
                    </Td>
                    <Td className={PHONE.side}>
                      <span className="font-mono tabular-nums">{p.contracts}</span>
                    </Td>
                    <Td className={PHONE.hidden}>
                      <Muted>—</Muted>
                    </Td>
                    <Td className={PHONE.hidden}>
                      <Muted>—</Muted>
                    </Td>
                  </Tr>
                ))}
              </Table>
            )}
          </Section>
        </div>
        <div className="flex min-w-0 flex-col gap-10">
          <Section title="限额">
            <Rows>
              {r.usage.length === 0 ? (
                <Row label="版本限额">—</Row>
              ) : (
                r.usage.map((u) => (
                  <Row key={u.label} label={u.label}>
                    <span className={cn("font-mono tabular-nums", u.near && "text-warn")}>
                      {`${u.used} / ${u.cap}`}
                    </span>
                  </Row>
                ))
              )}
            </Rows>
          </Section>

          <Section title="健康">
            <Rows>
              <Row label="心跳">
                <span className={r.heartbeat.lost ? "text-destructive" : undefined}>
                  {r.running && !r.heartbeat.reported ? "未上报" : beatText(r.heartbeat)}
                </span>
              </Row>
              <Row label="保证金率" mono>
                {r.marginRatio ?? "—"}
              </Row>
              <Row label="读取密钥">
                {readKeyText(r.readKeys).missing ? (
                  <Link
                    to="/keys/$strategy"
                    params={{ strategy: r.id }}
                    className="text-warn underline-offset-4 hover:underline"
                  >
                    {readKeyText(r.readKeys).text}
                  </Link>
                ) : (
                  readKeyText(r.readKeys).text
                )}
              </Row>
              <Row label="下一次决策">—</Row>
              {r.reason !== null && <Row label="原因">{r.reason}</Row>}
            </Rows>
          </Section>

          <Section title="状态变化">
            {history.states.length === 0 ? (
              <Empty>没有状态记录</Empty>
            ) : (
              <Table label="状态变化" cols="7rem minmax(0,1fr) 9rem" phoneCols="minmax(0,1fr) auto">
                {history.states.map((c) => (
                  <Tr key={`${c.ts}-${c.state}-${c.all}-${c.act}`}>
                    <Td className={PHONE.side}>
                      {c.act !== null ? (
                        <Badge tone="neutral">{REQUEST_WORD[c.act]}</Badge>
                      ) : (
                        <Badge tone={STATE_TONE[c.state as Trading] ?? "neutral"}>
                          {TRADING_WORD[c.state as Trading] ?? c.state}
                        </Badge>
                      )}
                    </Td>
                    <Td className={PHONE.title}>
                      <span className="min-w-0 break-words">
                        {c.all && "全部策略："}
                        {c.reason === "" ? "—" : c.reason}
                      </span>
                    </Td>
                    <Td className={cn(PHONE.meta, "lg:justify-end")}>
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {stamp(c.ts)}
                      </span>
                    </Td>
                  </Tr>
                ))}
              </Table>
            )}
          </Section>
        </div>
      </div>

      <Section title="最近订单">
        <OrderList label="最近订单" orders={recent} now={now} />
        <Link to="/run/$id/orders" params={{ id }} className="text-sm underline">
          全部订单和回执
        </Link>
      </Section>
      {/* Room for the two pills a phone keeps above its navigation. */}
      <div aria-hidden className="h-16 md:hidden" />
    </>
  );
}
