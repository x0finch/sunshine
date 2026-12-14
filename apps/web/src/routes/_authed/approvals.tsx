import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Inbox } from "@/components/inbox";
import { PageHead } from "@/components/page";
import { enableRow, type EnableRow } from "@/lib/enable-row";
import { orderItems, versionItems, type InboxTab } from "@/lib/inbox";
import {
  listEnableRequests,
  listHeld,
  listPending,
  listRecentOrders,
  listStrategyNames,
} from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useClock } from "@/lib/use-clock";
import { waits } from "@/lib/waiting";

export const Route = createFileRoute("/_authed/approvals")({
  // A link that knows what it leads to names the tab; the plain nav link names none.
  validateSearch: (q: Record<string, unknown>): { tab?: InboxTab } =>
    q.tab === "orders" || q.tab === "strategies" ? { tab: q.tab } : {},
  loader: async () => {
    const [items, requests, held, recent, names] = await Promise.all([
      listPending(),
      listEnableRequests(),
      listHeld(),
      // The history below what waits: without it the list still shows what waits.
      listRecentOrders({ data: undefined }).catch(() => []),
      listStrategyNames().catch(() => ({})),
    ]);
    return { items, requests, held, recent, names };
  },
  head,
  component: Pending,
});

function Pending() {
  const { items, requests, held, recent, names } = Route.useLoaderData();
  const { tab: asked } = Route.useSearch();
  const navigate = useNavigate();
  const router = useRouter();
  // Hashed in the browser; until then a request's row shows no title check.
  const [rows, setRows] = useState<Map<string, EnableRow>>(new Map());
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then((r) =>
      setRows(new Map(r.map((one) => [one.hash, one]))),
    );
  }, [requests]);
  // The hold is counted on the server's clock, as the signer counts it.
  const [offset] = useState(() => Date.parse(held.now) - Date.now());
  const now = useClock() + offset;

  const orders = orderItems(items, held.items, held.holdSecs, recent, names, now);
  const versions = versionItems(requests, rows, now);

  // While something moves (a hold counting down, a version starting), read again every few
  // seconds until it settles.
  const moving = [...orders.waiting, ...versions.waiting].some((i) => i.tone === "moving");
  const was = useRef(moving);
  useEffect(() => {
    if (!moving) {
      if (was.current) void router.invalidate();
      was.current = false;
      return;
    }
    was.current = true;
    const timer = setInterval(() => void router.invalidate(), 3000);
    return () => clearInterval(timer);
  }, [moving, router]);

  const counts = { orders: items.length, strategies: requests.filter(waits).length };
  // With no tab named, it opens on what waits: orders first, then versions.
  const tab: InboxTab =
    asked ?? (counts.orders === 0 && counts.strategies > 0 ? "strategies" : "orders");
  const list = tab === "orders" ? orders : versions;
  return (
    <>
      <PageHead title="审批" />
      <Inbox
        tab={tab}
        counts={counts}
        onTab={(t) => void navigate({ to: "/approvals", search: { tab: t }, replace: true })}
        waiting={list.waiting}
        history={list.history}
      />
    </>
  );
}
