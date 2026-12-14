import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute } from "@tanstack/react-router";
import { Badge } from "@/components/badge";
import { RunHead } from "@/components/run-tabs";
import { Empty, Section } from "@/components/page";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { instrumentName, KIND_WORD, RECEIPT_WORD, SIDE_WORD } from "@/lib/run-board";
import { stamp } from "@/lib/run-history";
import { refusalText } from "@/lib/refusal";
import { listOrderTimeline, listStrategyNames } from "@/lib/server/console-fns";
import { soft } from "@/lib/soft";
import { head } from "@/lib/titles";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id_/orders")({
  loader: async ({ params }) => {
    const [orders, names] = await Promise.all([
      listOrderTimeline({ data: params.id }),
      soft(listStrategyNames()),
    ]);
    return { orders, names };
  },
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
  return `${kind} ${SIDE_WORD[o.side ?? ""] ?? o.side ?? ""} ${o.size ?? ""} 张 ${instrumentName(o.instrument ?? "")} @ ${
    a.price ?? o.price ?? ""
  }`;
}

/** Every order of one strategy, newest first, and each step it went through, oldest first. */
function Orders() {
  const { orders, names } = Route.useLoaderData();
  const { id } = Route.useParams();
  useRefresh();
  return (
    <>
      <RunHead id={id} name={names?.[id]?.name} current="orders" />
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
                    {/* An order's later steps leave its first column empty. */}
                    {i === 0 && (
                      <span className="min-w-0 font-mono break-words">{trade(o.action)}</span>
                    )}
                  </Td>
                  <Td className={PHONE.side}>
                    <Badge tone={REFUSED.has(e.status) ? "danger" : "neutral"}>
                      {RECEIPT_WORD[e.status] ?? e.status}
                    </Badge>
                  </Td>
                  <Td className={PHONE.hidden}>
                    <Muted className="break-words">
                      <span title={refusalText(e.detail).original}>
                        {REFUSED.has(e.status) ? refusalText(e.detail).text : "—"}
                      </span>
                    </Muted>
                  </Td>
                  <Td className={cn(PHONE.meta, "lg:justify-end")}>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {stamp(e.at)}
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
