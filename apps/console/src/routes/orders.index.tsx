import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { queries } from "@/api";
import { Empty, Group, Loading, OrderRow, Page, Pills, VersionsToReview } from "@/parts/page";

export const Route = createFileRoute("/orders/")({
  validateSearch: z.object({ tab: z.literal("all").optional().catch(undefined) }),
  component: Orders,
});

function Orders() {
  const { tab = "todo" } = Route.useSearch();
  const go = Route.useNavigate();
  const setTab = (to: string) =>
    void go({ search: { tab: to === "all" ? "all" : undefined }, replace: true });
  const board = useQuery(queries.board).data;
  const all = useQuery({ ...queries.orders(), enabled: tab === "all" }).data;
  const crumbs = [{ text: "审批" }];
  if (!board || (tab === "all" && !all)) return <Loading crumbs={crumbs} />;
  const orders = tab === "all" ? all! : board.orders;
  const submitted = board.versions.filter((v) => v.state === "submitted");
  const name = (id: string) => board.strategies.find((s) => s.id === id)?.name ?? id;
  const group = (title: string, mark: string, ...states: string[]) => {
    const list = orders.filter((o) =>
      states.includes(board.signed.includes(o.id) ? "sent" : o.state),
    );
    return (
      <Group title={title} count={list.length} state={mark}>
        {list.map((o) => (
          <OrderRow
            key={o.id}
            order={o}
            strategy={name(o.strategy)}
            signed={board.signed.includes(o.id)}
          />
        ))}
      </Group>
    );
  };
  return (
    <Page
      crumbs={crumbs}
      tabs={
        <Pills
          value={tab}
          set={setTab}
          items={[
            ["todo", "待处理"],
            ["all", "全部订单"],
          ]}
        />
      }
    >
      {group("待签名", "waiting", "waiting")}
      {group("需要重签", "resign", "resign")}
      {group("处理中", "sent", "recorded", "sent", "checking")}
      {tab === "todo" && <VersionsToReview versions={submitted} />}
      {tab === "all" && group("已成交", "filled", "filled")}
      {tab === "all" && group("没有成交", "void", "unfilled", "rejected", "void")}
      {!orders.length && !(tab === "todo" && submitted.length) && (
        <Empty>{tab === "todo" ? "没有等你处理的" : "还没有订单"}</Empty>
      )}
    </Page>
  );
}
