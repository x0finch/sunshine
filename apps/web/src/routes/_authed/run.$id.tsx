import { cn } from "@sunshine/ui/lib/utils";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Badge } from "@/components/badge";
import { DetailHead, Empty, Section } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { ago } from "@/lib/ago";
import { KIND_WORD, RECEIPT_WORD, beatText, runBoard, runState } from "@/lib/run-board";
import { getRunBoard, listRecentReceipts } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/run/$id")({
  loader: async ({ params }) => {
    const [facts, recent] = await Promise.all([
      getRunBoard(),
      listRecentReceipts({ data: params.id }),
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
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.parse(facts.now));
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
                  <span className="truncate font-mono font-medium">{p.instrument}</span>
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
          <Row label="下一次决策">—</Row>
        </Rows>
      </Section>

      <Section title="健康">
        <Rows>
          <Row label="心跳">
            <span className={r.heartbeat.lost ? "text-destructive" : undefined}>
              {beatText(r.heartbeat)}
            </span>
          </Row>
          <Row label="权益" mono>
            {r.equity ?? "—"}
          </Row>
          <Row label="保证金率" mono>
            {r.marginRatio ?? "—"}
          </Row>
          {r.reason !== null && <Row label="原因">{r.reason}</Row>}
        </Rows>
        {r.trading !== "ACTIVE" && (
          <Link to="/strategies" className="text-sm underline">
            去策略页恢复交易
          </Link>
        )}
      </Section>

      <Section title="最近订单">
        {recent.length === 0 ? (
          <Empty>暂无订单</Empty>
        ) : (
          <Table
            label="最近订单"
            cols="5rem 6rem minmax(0,1fr) 7rem"
            head={["动作", "状态", "成交", "时间"]}
          >
            {recent.map((x) => (
              <Tr key={`${x.item}:${x.status}:${x.ts}`}>
                <Td className={PHONE.title}>{KIND_WORD[x.kind] ?? x.kind}</Td>
                <Td className={PHONE.side}>
                  <Badge
                    tone={x.status === "rejected" || x.status === "refused" ? "danger" : "neutral"}
                  >
                    {RECEIPT_WORD[x.status] ?? x.status}
                  </Badge>
                </Td>
                <Td className={PHONE.meta}>
                  <Muted mono>
                    {x.fill === null ? (x.detail ?? "—") : `${x.fill.size} @ ${x.fill.avg_price}`}
                  </Muted>
                </Td>
                <Td className={PHONE.hidden}>
                  <span suppressHydrationWarning className="text-xs text-muted-foreground">
                    {ago(x.ts, now)}
                  </span>
                </Td>
              </Tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
