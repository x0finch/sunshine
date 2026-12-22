import { Button } from "@sunshine/kit/button";
import { Badge } from "@sunshine/kit/badge";
import { Mark } from "@sunshine/kit/mark";
import { SidebarTrigger } from "@sunshine/kit/sidebar";
import { Skeleton } from "@sunshine/kit/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/kit/tabs";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { OrderRecord } from "@sunshine/shared/records";
import type { Board } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight, CircleStop, Radio } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { queries, useOwner } from "@/api";
import { LIFT, useAsk } from "./confirm";
import { ago, date, left } from "@/words";

export const row =
  "group/row flex h-11 w-full items-center gap-3 px-4 text-left text-sm outline-none hover:bg-accent/50 focus-visible:bg-accent md:px-6";

/** What one does rarely: out of sight until the pointer or the focus is on its row, always there
 * for a finger. */
export const seldom =
  "opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100";

export interface Crumb {
  text: string;
  to?: string;
}
export function Page(p: {
  crumbs: Crumb[];
  tabs?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3 md:h-10 md:px-4">
        <SidebarTrigger className="size-9 md:size-7" />
        <nav aria-label="位置" className="flex min-w-0 flex-1 items-center gap-1 text-sm">
          {p.crumbs.map((c, i) => (
            <span
              key={c.text}
              className={cn("flex min-w-0 items-center gap-1", c.to && "shrink-0")}
            >
              {i > 0 && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
              {c.to ? (
                <Link
                  to={c.to}
                  className="shrink-0 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {c.text}
                </Link>
              ) : (
                <h1 aria-current="page" className="truncate font-medium">
                  {c.text}
                </h1>
              )}
            </span>
          ))}
        </nav>
        {p.right}
      </header>
      {p.tabs && (
        <div className="flex h-11 shrink-0 items-center border-b px-3 md:h-10 md:px-4">
          {p.tabs}
        </div>
      )}
      <Offline />
      <Stopped />
      <div className="min-h-0 flex-1 overflow-y-auto pb-20 md:pb-0">{p.children}</div>
    </>
  );
}

function Stopped() {
  const { data } = useQuery(queries.board);
  const owner = useOwner();
  const ask = useAsk();
  const stopped = data?.engine?.stop === "stopped";
  if (!stopped && !data?.stopping) return null;
  return (
    <p
      role="status"
      className="flex items-center gap-2 border-b bg-destructive/10 px-4 py-2 text-sm text-destructive md:px-6"
    >
      <CircleStop className="size-4 shrink-0" />
      <span className="flex-1">
        {stopped ? "紧急停止中，不发送任何订单" : "已按下紧急停止，引擎一恢复就会停住"}
      </span>
      {owner && stopped && (
        <Button variant="outline" size="sm" onClick={() => ask(LIFT)}>
          解除
        </Button>
      )}
    </p>
  );
}

function Offline() {
  const { data, error } = useQuery(queries.board);
  if (error === null && data?.link.state !== "offline") return null;
  const seen = data?.link.last_seen;
  return (
    <p
      role="status"
      className="flex items-center gap-2 border-b bg-warning/10 px-4 py-2 text-sm text-warning md:px-6"
    >
      <Radio className="size-4 shrink-0" />
      {error
        ? "连不上服务，下面可能不是最新的"
        : seen
          ? `引擎离线，下面的数据来自${ago(seen)}`
          : "引擎还没有连接过"}
    </p>
  );
}

export function Pills(p: { value: string; set: (v: string) => void; items: [string, string][] }) {
  return (
    <Tabs value={p.value} onValueChange={(v) => p.set(String(v))}>
      <TabsList className="gap-1 bg-transparent! p-0!">
        {p.items.map(([v, t]) => (
          <TabsTrigger
            key={v}
            value={v}
            className="h-7! flex-none! rounded-full! border-transparent! px-3! shadow-none! data-active:bg-secondary!"
          >
            {t}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

export function Group(p: {
  title: string;
  count: number;
  state?: string;
  right?: ReactNode;
  children: ReactNode;
  always?: boolean;
}) {
  if (p.count === 0 && !p.always) return null;
  return (
    <section>
      <h2 className="group/row flex h-10 items-center gap-2 bg-muted/50 px-4 text-sm font-medium md:px-6">
        {p.state && <Mark state={p.state} />}
        <span className="min-w-0 truncate">{p.title}</span>
        <span className="shrink-0 font-normal text-muted-foreground tabular-nums">{p.count}</span>
        {p.right && <span className="ml-auto shrink-0">{p.right}</span>}
      </h2>
      {p.children}
    </section>
  );
}
export const Meta = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn("shrink-0 text-xs text-muted-foreground tabular-nums", className)}>
    {children}
  </span>
);
export const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-2">
    <h2 className="text-xs font-medium text-muted-foreground">{title}</h2>
    {children}
  </section>
);
export const Prop = ({ label: name, children }: { label: string; children: ReactNode }) => (
  <div className="grid min-h-8 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-2 py-1 text-sm">
    <span className="text-muted-foreground">{name}</span>
    <span className="flex min-w-0 flex-wrap items-center gap-2">{children}</span>
  </div>
);
export const Empty = ({ children }: { children: ReactNode }) => (
  <p className="px-6 py-16 text-center text-sm text-muted-foreground">{children}</p>
);
export const Step = (p: {
  who: string;
  what: string;
  state?: string;
  at?: string;
  icon?: ReactNode;
}) => (
  <li className="group/step flex gap-3 text-sm">
    <span className="flex w-5 flex-col items-center pt-1">
      {p.state ? <Mark state={p.state} /> : p.icon}
      <span className="my-1 min-h-3 w-px flex-1 bg-border group-last/step:invisible" />
    </span>
    <p className="min-w-0 pb-3 leading-6">
      <span className="font-medium">{p.who}</span>{" "}
      <span className="text-muted-foreground">{p.what}</span>
      {p.at && <Meta className="ml-2">{ago(p.at)}</Meta>}
    </p>
  </li>
);

/** Text that depends on the clock, read again every second. */
export function Tick({ f }: { f: () => string }) {
  const [, again] = useState(0);
  useEffect(() => {
    const t = setInterval(() => again((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{f()}</>;
}

export function Loading({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <Page crumbs={crumbs}>
      <div role="status" aria-label="正在读取" className="flex flex-col">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className={cn(row, "hover:bg-transparent")}>
            <Skeleton className="size-4 rounded-full" />
            <Skeleton className="h-4 w-48" />
          </div>
        ))}
      </div>
    </Page>
  );
}
export const Failed = ({ error }: { error: unknown }) => (
  <Page crumbs={[{ text: "出错了" }]}>
    <Empty>{error instanceof Error ? error.message : "页面出错了"}</Empty>
  </Page>
);

/** A row that on a phone says in a second line what a desktop says at the right. */
export const tall = cn(row, "h-auto min-h-14 py-2 md:h-11 md:min-h-0 md:py-0");
export const Lines = ({ title, under }: { title: string; under?: string }) => (
  <span className="flex min-w-0 flex-col">
    <span className="line-clamp-2 font-medium md:truncate">{title}</span>
    {under && <span className="truncate text-xs text-muted-foreground md:hidden">{under}</span>}
  </span>
);

export const SIGNABLE = ["waiting", "resign"];
export function OrderRow(p: { order: OrderRecord; strategy?: string; signed?: boolean }) {
  const { order: o, strategy } = p;
  const open = SIGNABLE.includes(o.state) && !p.signed;
  const when = date(o.created_at);
  return (
    <Link to="/orders/$id" params={{ id: o.id }} className={tall}>
      <Meta>#{o.id}</Meta>
      <Mark state={p.signed ? "sent" : o.state} />
      <Lines title={o.shown.title} under={strategy ? `${strategy}，${when}` : when} />
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {strategy && <Meta className="hidden md:inline">{strategy}</Meta>}
        {o.state === "resign" && open && <Badge variant="outline">要重签</Badge>}
        <span className="flex flex-col items-end gap-0.5 md:flex-row-reverse md:items-center md:gap-3">
          <Meta className={cn("text-right", open && "text-warning")}>
            {open ? (
              <Tick f={() => left(o.shown.expires_at)} />
            ) : p.signed ? (
              "已签名"
            ) : (
              label("order", o.state)
            )}
          </Meta>
          {o.kind === "open" && <Meta>最多亏 ${o.shown.loss}</Meta>}
        </span>
        <Meta className="hidden w-12 text-right md:inline">{when}</Meta>
      </span>
    </Link>
  );
}

export function VersionsToReview({ versions }: { versions: Board["versions"] }) {
  return (
    <Group title="待审核的版本" count={versions.length} state="submitted">
      {versions.map((v) => (
        <Link key={v.id} to="/versions/$id" params={{ id: v.id }} className={tall}>
          <Meta>v{v.n}</Meta>
          <Mark state={v.state} />
          <Lines title={v.note} under={v.name} />
          <Meta className="ml-auto hidden md:inline">{v.name}</Meta>
          <Meta className="ml-auto md:ml-0">{ago(v.created_at)}</Meta>
        </Link>
      ))}
    </Group>
  );
}
