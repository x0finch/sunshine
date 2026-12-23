import type { OrderRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { queries } from "@/api";
import { Empty, Loading, Page, SIGNABLE, Tabs } from "@/parts/frame";
import { OrderRow, OVER, VersionRow } from "@/parts/rows";

export const Route = createFileRoute("/orders/")({
  validateSearch: z.object({ tab: z.literal("done").optional().catch(undefined) }),
  component: Orders,
});

function Orders() {
  const { tab = "todo" } = Route.useSearch();
  const go = Route.useNavigate();
  const board = useQuery(queries.board).data;
  const over = tab === "done";
  const all = useQuery({ ...queries.orders(), enabled: over }).data;
  const reviewed = useQuery({ ...queries.reviewed, enabled: over }).data;
  if (!board || (over && !(all && reviewed))) return <Loading title="审批" />;
  const signed = (id: string) => board.signed.includes(id);
  const mine = (o: OrderRecord) => SIGNABLE.includes(o.state) && !signed(o.id);
  const order = (o: OrderRecord) => ({
    at: o.created_at,
    row: (
      <OrderRow
        key={o.id}
        order={o}
        name={board.strategies.find((s) => s.id === o.strategy)?.name ?? o.strategy}
        signed={signed(o.id)}
      />
    ),
  });
  const version = (v: Board["versions"][number]) => ({
    at: v.created_at,
    row: <VersionRow key={v.id} v={v} />,
  });
  const rows = over
    ? [...all!.filter((o) => OVER.includes(o.state)).map(order), ...reviewed!.map(version)].sort(
        (a, b) => b.at.localeCompare(a.at),
      )
    : // What waits for a signature first, then what is on its way.
      [
        ...board.orders.toSorted((a, b) => Number(mine(b)) - Number(mine(a))).map(order),
        ...board.versions.map(version),
      ];
  return (
    <Page
      title="审批"
      tabs={
        <Tabs
          value={tab}
          set={(to) =>
            void go({ search: { tab: to === "done" ? "done" : undefined }, replace: true })
          }
          items={[
            ["todo", "待处理"],
            ["done", "已处理"],
          ]}
        />
      }
    >
      {rows.map((r) => r.row)}
      {!rows.length && <Empty>{over ? "还没有处理过的" : "没有等你处理的"}</Empty>}
    </Page>
  );
}
