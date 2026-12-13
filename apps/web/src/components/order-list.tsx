import { Badge } from "@/components/badge";
import { Instrument } from "@/components/instrument";
import { Empty } from "@/components/page";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { ago } from "@/lib/ago";
import { KIND_WORD, RECEIPT_WORD, SIDE_WORD } from "@/lib/run-board";
import type { RecentOrder } from "@/lib/server/tables";

const REFUSED = new Set(["rejected", "refused"]);

/** What the order trades: side, size and price, as one line. */
export function trade(o: RecentOrder): string {
  if (o.side === null || o.size === null) return KIND_WORD[o.kind] ?? o.kind;
  const what = `${KIND_WORD[o.kind] ?? o.kind} ${SIDE_WORD[o.side] ?? o.side} ${o.size} 张`;
  return o.price === null ? what : `${what} @ ${o.price}`;
}

/**
 * The latest orders, one row each as an exchange's order history shows them: the instrument in
 * full, what was traded, the latest status, the fill; of one strategy, on its run page.
 */
export function OrderList(props: { label: string; orders: RecentOrder[]; now: number }) {
  if (props.orders.length === 0) return <Empty>暂无订单</Empty>;
  return (
    <Table
      label={props.label}
      cols="minmax(13rem,1.6fr) minmax(0,1.4fr) 6rem minmax(0,1fr) 6rem"
      head={["合约", "订单", "状态", "成交", "时间"]}
      phoneCols="minmax(0,1fr) auto"
    >
      {props.orders.map((o) => (
        <Tr key={o.item}>
          <Td className={PHONE.title}>
            {o.instrument === null ? (
              <Muted>—</Muted>
            ) : (
              <Instrument name={o.instrument} className="font-medium" />
            )}
          </Td>
          <Td className={PHONE.meta}>
            <span className="min-w-0 tabular-nums break-words">
              {trade(o)}
              {o.fill !== null && (
                <span className="ml-3 lg:hidden">{`成交 ${o.fill.size} @ ${o.fill.avg_price}`}</span>
              )}
            </span>
          </Td>
          <Td className={PHONE.side}>
            <Badge tone={REFUSED.has(o.status) ? "danger" : "neutral"}>
              {RECEIPT_WORD[o.status] ?? o.status}
            </Badge>
          </Td>
          <Td className={PHONE.hidden}>
            {o.fill === null ? (
              <Muted>{o.detail ?? "—"}</Muted>
            ) : (
              <span className="font-mono tabular-nums">{`${o.fill.size} @ ${o.fill.avg_price}`}</span>
            )}
          </Td>
          <Td className={PHONE.hidden}>
            <span suppressHydrationWarning className="text-xs text-muted-foreground">
              {ago(o.ts, props.now)}
            </span>
          </Td>
        </Tr>
      ))}
    </Table>
  );
}
