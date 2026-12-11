import { Sparkline } from "@sunshine/ui/components/charts/sparkline";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Badge } from "@/components/badge";
import { Figure } from "@/components/figure";
import { Instrument } from "@/components/instrument";
import { trade } from "@/components/order-list";
import { RailList } from "@/components/rail-list";
import { Empty, PageHead, Section } from "@/components/page";
import { Muted, PHONE, RowOpen, Table, Td, Tr } from "@/components/table";
import { pendingRow } from "@/lib/pending-row";
import {
  beatText,
  btc,
  changeTone,
  fullest,
  needs,
  RECEIPT_WORD,
  runBoard,
  runState,
  signedBtc,
  type Need,
} from "@/lib/run-board";
import {
  getRunBoard,
  listEnableRequests,
  listPending,
  listRecentOrders,
} from "@/lib/server/console-fns";
import { TODAY_NOTE } from "@/lib/run-history";
import { head } from "@/lib/titles";
import { useRefresh } from "@/lib/use-refresh";
import { overtaken } from "@/lib/waiting";

export const Route = createFileRoute("/_authed/")({
  loader: async () => {
    const [facts, items, requests, recent] = await Promise.all([
      getRunBoard(),
      listPending(),
      listEnableRequests(),
      listRecentOrders({ data: undefined }),
    ]);
    return { facts, items, requests, recent };
  },
  head,
  component: RunBoard,
});

const NUMBER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

const REFUSED = new Set(["rejected", "refused"]);

function RunBoard() {
  const { facts, items, requests, recent } = Route.useLoaderData();
  const navigate = useNavigate();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const board = runBoard({ ...facts, now });
  const waiting = needs(board, {
    orders: items.map((item) => ({
      id: item.id,
      title: pendingRow(item).text,
      at: item.submittedAt,
    })),
    versions: requests.filter((r) => !overtaken(r)).length,
  });
  const open = (to: Need["to"]) => {
    if (to.kind === "approve") void navigate({ to: "/approve/$id", params: { id: to.id } });
    else if (to.kind === "run") void navigate({ to: "/run/$id", params: { id: to.id } });
    else if (to.kind === "keys")
      void navigate({ to: "/keys/$strategy", params: { strategy: to.id } });
    else void navigate({ to: to.kind === "approvals" ? "/approvals" : "/strategies" });
  };
  const f = board.figures;

  return (
    <>
      <PageHead title="运行" />
      {/* Wide (2xl): the board on the left, what needs you and what happened in a right rail.
          Below 2xl the rail would leave the table's two flexible columns no width beside the
          sidebar, so what needs you comes first, then the board, then what happened. */}
      <div className="grid gap-10 2xl:grid-cols-[minmax(0,1fr)_17.5rem] 2xl:gap-x-12">
        {waiting.length > 0 && (
          <div className="flex min-w-0 flex-col gap-10 2xl:col-start-2 2xl:row-start-1">
            <Section title="需要你处理">
              <RailList
                label="需要你处理"
                now={now}
                items={waiting.map((n) => ({
                  key: n.key,
                  dot: n.tone,
                  title: n.title,
                  at: n.at,
                  onOpen: () => open(n.to),
                }))}
              />
            </Section>
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-10 2xl:col-start-1 2xl:row-span-2 2xl:row-start-1">
          <div className="grid grid-cols-2 gap-x-6 gap-y-8 md:grid-cols-3 xl:grid-cols-5">
            <Figure label="权益" value={btc(f.equity)} />
            <Figure
              label="今日权益变化"
              value={signedBtc(f.today)}
              tone={changeTone(f.today)}
              note={TODAY_NOTE}
            />
            <Figure label="运行中" value={`${f.running}/${f.total}`} />
            <Figure label="持仓张数" value={NUMBER.format(f.contracts)} />
            <Figure
              label="非正常"
              value={String(f.notActive)}
              tone={f.notActive > 0 ? "text-warn" : undefined}
            />
          </div>

          <Section title="策略">
            {board.rows.length === 0 ? (
              <Empty>暂无上线的策略</Empty>
            ) : (
              <Table
                label="策略"
                cols="minmax(0,1fr) 5rem minmax(13rem,1.4fr) 6rem 4.5rem 7rem 4.5rem"
                midCols="minmax(0,1fr) 5rem minmax(13rem,1.4fr) 6rem 4.5rem"
                wideOnly={[4, 5]}
                head={["策略", "状态", "持仓", "今日", "7 天", "用量", "心跳"]}
              >
                {board.rows.map((r) => {
                  const state = runState(r);
                  const use = fullest(r.usage);
                  return (
                    <Tr key={r.id}>
                      <Td className={PHONE.title}>
                        <RowOpen mono onOpen={() => open({ kind: "run", id: r.id })}>
                          {r.id}
                        </RowOpen>
                      </Td>
                      <Td className={PHONE.side}>
                        <Badge tone={state.tone}>{state.word}</Badge>
                      </Td>
                      <Td className={PHONE.meta}>
                        {r.positions.length === 0 ? (
                          <Muted>无持仓</Muted>
                        ) : (
                          <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
                            {r.positions.map((p) => (
                              <span key={p.instrument} className="whitespace-nowrap">
                                <Instrument name={p.instrument} />
                                <span className="font-mono tabular-nums">{` ${p.contracts}`}</span>
                              </span>
                            ))}
                          </span>
                        )}
                      </Td>
                      <Td className={PHONE.hidden}>
                        <span
                          className={cn("truncate font-mono tabular-nums", changeTone(r.today))}
                        >
                          {signedBtc(r.today)}
                        </span>
                      </Td>
                      <Td className={PHONE.wide}>
                        {r.trend.length < 2 ? (
                          <Muted>—</Muted>
                        ) : (
                          <Sparkline
                            className="w-full"
                            data={r.trend}
                            label={`${r.id} 7 天权益`}
                            height={24}
                          />
                        )}
                      </Td>
                      <Td className={PHONE.wide}>
                        {use === null ? (
                          <Muted>—</Muted>
                        ) : (
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span
                              className={cn(
                                "shrink-0 font-mono tabular-nums",
                                use.near && "text-warn",
                              )}
                            >
                              {`${use.used}/${use.cap}`}
                            </span>
                            <Muted className="text-xs">{use.label}</Muted>
                          </span>
                        )}
                      </Td>
                      <Td className={PHONE.hidden}>
                        <Muted className={r.heartbeat.lost ? "text-destructive" : undefined}>
                          {beatText(r.heartbeat)}
                        </Muted>
                      </Td>
                    </Tr>
                  );
                })}
              </Table>
            )}
          </Section>
        </div>

        <div className="flex min-w-0 flex-col gap-10 2xl:col-start-2 2xl:row-start-2">
          <Section title="最近">
            {recent.length === 0 ? (
              <Empty>暂无订单</Empty>
            ) : (
              <RailList
                label="最近"
                now={now}
                items={recent.map((o) => ({
                  key: o.item,
                  dot: REFUSED.has(o.status) ? "bad" : "none",
                  title: (
                    <>
                      {o.instrument !== null && (
                        <Instrument name={o.instrument} className="block" />
                      )}
                      <span className="font-mono">{o.strategy}</span>
                      {` · ${trade(o)} · ${RECEIPT_WORD[o.status] ?? o.status}`}
                      {o.fill !== null && ` · 成交 ${o.fill.size} @ ${o.fill.avg_price}`}
                    </>
                  ),
                  at: o.ts,
                  onOpen: () => open({ kind: "run", id: o.strategy }),
                }))}
              />
            )}
          </Section>
        </div>
      </div>
    </>
  );
}
