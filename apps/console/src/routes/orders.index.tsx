import { Mark } from "@sunshine/kit/mark";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { queries } from "@/api";
import { Empty, Group, Loading, Meta, OrderRow, Page, Pills, row } from "@/parts/page";
import { ago } from "@/words";

export const Route = createFileRoute("/orders/")({ component: Orders });

function Orders() {
  const [tab, setTab] = useState("todo");
  const board = useQuery(queries.board).data;
  const all = useQuery({ ...queries.orders(), enabled: tab === "all" }).data;
  const crumbs = [{ text: "审批" }];
  if (!board || (tab === "all" && !all)) return <Loading crumbs={crumbs} />;
  const orders = tab === "all" ? all! : board.orders;
  const submitted = board.versions.filter((v) => v.state === "submitted");
  const name = (id: string) => board.strategies.find((s) => s.id === id)?.name ?? id;
  const group = (title: string, mark: string, ...states: string[]) => {
    const list = orders.filter((o) => states.includes(o.state));
    return (
      <Group title={title} count={list.length} state={mark}>
        {list.map((o) => (
          <OrderRow key={o.id} order={o} strategy={name(o.strategy)} />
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
      {tab === "todo" && (
        <Group title="待审核的版本" count={submitted.length} state="submitted">
          {submitted.map((v) => (
            <Link key={v.id} to="/versions/$id" params={{ id: v.id }} className={row}>
              <Meta>v{v.n}</Meta>
              <Mark state={v.state} />
              <span className="min-w-0 truncate font-medium">{v.note}</span>
              <Meta className="ml-auto hidden md:inline">{name(v.package)}</Meta>
              <Meta className="ml-auto md:ml-0">{ago(v.created_at)}</Meta>
            </Link>
          ))}
        </Group>
      )}
      {tab === "all" && group("已成交", "filled", "filled")}
      {tab === "all" && group("没有成交", "void", "unfilled", "rejected", "void")}
      {!orders.length && !(tab === "todo" && submitted.length) && (
        <Empty>{tab === "todo" ? "没有等你处理的" : "还没有订单"}</Empty>
      )}
    </Page>
  );
}
