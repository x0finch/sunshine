import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute } from "@tanstack/react-router";
import { Badge } from "@/components/badge";
import { RunTabs } from "@/components/run-tabs";
import { DetailHead, Empty, Section } from "@/components/page";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { KIND_WORD, RECEIPT_WORD, SIDE_WORD } from "@/lib/run-board";
import { listOrderTimeline } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id_/orders")({
  loader: async ({ params }) => ({ orders: await listOrderTimeline({ data: params.id }) }),
  head,
  component: Orders,
});

const REFUSED = new Set(["rejected", "refused", "rejected_by_human", "expired"]);

interface Action {
  kind?: string;
  price?: string;
  order?: { instrument?: string; side?: string; size?: string; price?: string };
}

/** What an order trades, on one line: kind, side, size, instrument and price. */
function trade(action: unknown): string {
  const a = (action ?? {}) as Action;
  const kind = KIND_WORD[a.kind ?? ""] ?? a.kind ?? "—";
  const o = a.order;
  if (o === undefined) return a.price === undefined ? kind : `${kind} @ ${a.price}`;
  return `${kind} ${SIDE_WORD[o.side ?? ""] ?? o.side ?? ""} ${o.size ?? ""} 张 ${o.instrument ?? ""} @ ${
    a.price ?? o.price ?? ""
  }`;
}

/** A time to the second, in the browser's own zone. */
const clock = (iso: string) =>
  new Date(iso).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

/** Every order of one strategy, newest first, and each step it went through, oldest first. */
function Orders() {
  const { orders } = Route.useLoaderData();
  const { id } = Route.useParams();
  useRefresh();
  return (
    <>
      <DetailHead
        back={{ to: "/", label: "运行", here: "订单和回执" }}
        title={<span className="font-mono">{id}</span>}
      />
      <RunTabs id={id} current="orders" />
      <Section title="订单">
        {orders.length === 0 ? (
          <Empty>暂无订单</Empty>
        ) : (
          <Table
            label="订单和回执"
            cols="minmax(0,1.6fr) 7rem minmax(0,1fr) 9rem"
            head={["订单", "状态", "详情", "时间"]}
            phoneCols="minmax(0,1fr) auto"
          >
            {orders.flatMap((o) =>
              o.events.map((e, i) => (
                <Tr key={`${o.order_id ?? o.request_id}-${i}`}>
                  <Td className={PHONE.title}>
                    {i === 0 ? (
                      <span className="min-w-0 font-mono break-all">{trade(o.action)}</span>
                    ) : (
                      <Muted>·</Muted>
                    )}
                  </Td>
                  <Td className={PHONE.side}>
                    <Badge tone={REFUSED.has(e.status) ? "danger" : "neutral"}>
                      {RECEIPT_WORD[e.status] ?? e.status}
                    </Badge>
                  </Td>
                  <Td className={PHONE.hidden}>
                    <Muted className="break-words">{e.detail ?? "—"}</Muted>
                  </Td>
                  <Td className={cn(PHONE.meta, "lg:justify-end")}>
                    <span
                      suppressHydrationWarning
                      className="font-mono text-xs text-muted-foreground"
                    >
                      {clock(e.at)}
                    </span>
                  </Td>
                </Tr>
              )),
            )}
          </Table>
        )}
      </Section>
    </>
  );
}
