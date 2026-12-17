import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { EnvBadge } from "@/components/badge";
import type { Env } from "@/lib/env";

type Tab = "run" | "orders";

/**
 * A strategy's pages as tabs under its name: how it runs, its orders, its approved version and
 * review. A phone keeps run and orders; the version stays on its own page there.
 */
export function RunTabs(props: {
  id: string;
  current: Tab;
  version?: string | null;
  /** False for a data source, which places no order and so has no order list. */
  orders?: boolean;
}) {
  const navigate = useNavigate();
  const go = (tab: string) => {
    const params = { id: props.id };
    if (tab === "run") void navigate({ to: "/run/$id", params });
    else if (tab === "orders") void navigate({ to: "/run/$id/orders", params });
    else if (tab === "version" && props.version)
      void navigate({ to: "/manifest/$hash", params: { hash: props.version } });
  };
  return (
    <Tabs value={props.current} onValueChange={go}>
      <TabsList>
        <TabsTrigger value="run">运行</TabsTrigger>
        {props.orders !== false && <TabsTrigger value="orders">订单</TabsTrigger>}
        {props.version && (
          <TabsTrigger value="version" className="max-md:hidden">
            版本与审核
          </TabsTrigger>
        )}
      </TabsList>
    </Tabs>
  );
}

/**
 * A strategy's head on its run pages: its name and state on the left, the operator actions on
 * the right, its tabs below. No breadcrumb: the tabs and the navigation's 运行 are the way
 * around.
 */
export function RunHead(props: {
  id: string;
  /** What a person calls it; the id when it has no name. */
  name?: string;
  current: Tab;
  /** Where it trades; shown beside its name. */
  env?: Env;
  state?: ReactNode;
  actions?: ReactNode;
  version?: string | null;
  /** False for a data source: no order list. */
  orders?: boolean;
}) {
  return (
    <div className="flex flex-col gap-8">
      <div className="flex min-h-10 flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-h-10 min-w-0 items-center gap-4">
          <h1 className="min-w-0 truncate text-lg font-semibold">{props.name ?? props.id}</h1>
          {props.env !== undefined && <EnvBadge env={props.env} />}
          {props.state}
        </div>
        {props.actions !== undefined && <div className="shrink-0">{props.actions}</div>}
      </div>
      <RunTabs
        id={props.id}
        current={props.current}
        version={props.version}
        orders={props.orders}
      />
    </div>
  );
}
