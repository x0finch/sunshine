import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute } from "@tanstack/react-router";
import { Badge } from "@/components/badge";
import { OrderList } from "@/components/order-list";
import { DetailHead, Empty, Section } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { beatText, btc, runBoard, runState } from "@/lib/run-board";
import { getRunBoard, listRecentOrders } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id")({
  loader: async ({ params }) => {
    const [facts, recent] = await Promise.all([
      getRunBoard(),
      listRecentOrders({ data: params.id }),
    ]);
    return { facts, recent };
  },
  head,
  component: Run,
});

const BACK = { to: "/", label: "运行" } as const;

/** One live strategy: what it holds, how near its limits it is, whether its host is alive. */
function Run() {
  const { facts, recent } = Route.useLoaderData();
  const { id } = Route.useParams();
  useRefresh();
  // The server's clock at the read, so the server's markup and the browser's agree.
  const now = Date.parse(facts.now);
  const r = runBoard({ ...facts, now }).rows.find((row) => row.id === id);
  if (r === undefined)
    return (
      <>
        <DetailHead back={BACK} title={id} />
        <Empty>没有这个名称的上线策略</Empty>
      </>
    );
  const state = runState(r);

  return (
    <>
      <DetailHead
        back={BACK}
        title={<span className="font-mono">{id}</span>}
        badge={<Badge tone={state.tone}>{state.word}</Badge>}
      />

      <Section title="持仓">
        {r.positions.length === 0 ? (
          <Empty>无持仓</Empty>
        ) : (
          <Table
            label="持仓"
            cols="minmax(0,1fr) 6rem 6rem 6rem"
            head={["合约", "张数", "均价", "浮动盈亏"]}
          >
            {r.positions.map((p) => (
              <Tr key={p.instrument}>
                <Td className={PHONE.title}>
                  <span className="min-w-0 font-mono font-medium break-all">{p.instrument}</span>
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
          <Row label="权益" mono>
            {btc(r.equity)}
          </Row>
          <Row label="保证金率" mono>
            {r.marginRatio ?? "—"}
          </Row>
          <Row label="下一次决策">—</Row>
          {r.reason !== null && <Row label="原因">{r.reason}</Row>}
        </Rows>
        {r.trading !== "ACTIVE" && (
          <Link to="/strategies" className="text-sm underline">
            去策略页恢复交易
          </Link>
        )}
      </Section>

      <Section title="最近订单">
        <OrderList label="最近订单" orders={recent} now={now} />
      </Section>
    </>
  );
}
