import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Title } from "@/components/rows";
import { enableRow, type EnableRow } from "@/lib/enable-row";
import { MODE } from "@/lib/manifest";
import { pendingRow } from "@/lib/pending-row";
import { listEnableRequests, listPending } from "@/lib/server/console-fns";

export const Route = createFileRoute("/_authed/")({
  loader: async () => {
    const [items, requests] = await Promise.all([listPending(), listEnableRequests()]);
    return { items, requests };
  },
  head: () => ({ meta: [{ title: "审批 · Sunshine" }] }),
  component: Pending,
});

function EnableRequests() {
  const { requests } = Route.useLoaderData();
  // Hashed in the browser; until then no code is shown.
  const [rows, setRows] = useState<EnableRow[] | null>(null);
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then(setRows);
  }, [requests]);
  if (requests.length === 0) return null;
  return (
    <section className="flex flex-col gap-6 border-t border-border pt-12">
      <Title>Agent 申请上线的策略</Title>
      <ul className="flex flex-col gap-6">
        {(rows ?? []).map((row) => (
          <li key={row.hash}>
            <Link to="/manifest/$hash" params={{ hash: row.hash }} className="flex flex-col gap-1">
              <span className="flex items-baseline justify-between gap-4">
                <span className="text-base font-medium">{row.strategy}</span>
                <span className="text-sm text-muted-foreground">{row.state}</span>
              </span>
              <span className="text-sm text-muted-foreground">
                {row.mode === null ? row.agent : `${row.agent} · ${MODE[row.mode]}`}
              </span>
              {row.code !== null && (
                <span className="font-mono text-sm text-muted-foreground">{row.code}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Pending() {
  const { items } = Route.useLoaderData();
  return (
    <>
      <Title as="h1">待审批的订单</Title>
      {items.length === 0 ? (
        <p className="text-muted-foreground">暂无待审批的订单</p>
      ) : (
        <ul className="flex flex-col gap-6">
          {items.map((item) => {
            const { text, line } = pendingRow(item);
            return (
              <li key={item.id}>
                <Link to="/approve/$id" params={{ id: item.id }} className="flex flex-col gap-1">
                  <span className="text-base font-medium">{text}</span>
                  {line !== null && (
                    <span className="font-mono text-sm text-muted-foreground">{line}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <EnableRequests />
    </>
  );
}
