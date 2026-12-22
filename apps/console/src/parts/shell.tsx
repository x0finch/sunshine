import { Button } from "@sunshine/kit/button";
import { applyLook, LOOKS, savedLook, type Look } from "@sunshine/kit/look";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@sunshine/kit/dropdown-menu";
import { Mark } from "@sunshine/kit/mark";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  useSidebar,
} from "@sunshine/kit/sidebar";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { Board } from "@sunshine/shared/views";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  Bell,
  CircleStop,
  House,
  KeyRound,
  ListChecks,
  LogOut,
  Palette,
  Radio,
  Users,
} from "lucide-react";
import { useState, type CSSProperties, type ReactNode } from "react";
import { post, queries } from "@/api";
import { LIFT, useAsk } from "./confirm";
import { useNewVersion } from "./fresh";
import { SIGNABLE } from "./page";

const NAV = [
  ["/", "总览", House],
  ["/orders", "审批", ListChecks],
  ["/notices", "通知", Bell],
  ["/keys", "密钥", KeyRound],
  ["/people", "用户", Users],
] as const;

export function Shell({ children }: { children: ReactNode }) {
  const me = useQuery(queries.me);
  useNewVersion();
  // The page now drawn, not the address, which is ahead of it while one page gives way to another.
  const path = useRouterState({ select: (s) => s.matches.at(-1)?.pathname ?? "/" });
  const { data: board } = useQuery({ ...queries.board, enabled: false });
  // Once it is known who this is, an outage is said on the page and does not replace it.
  if (me.error && !me.data)
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-6 text-sm">
        <p role="alert" className="text-muted-foreground">
          {me.error.message}
        </p>
        <Button variant="outline" disabled={me.isFetching} onClick={() => void me.refetch()}>
          重试
        </Button>
      </div>
    );
  if (!me.data) return null;
  if (me.data.role === "anyone")
    return me.data.setup ? (
      <Navigate to="/setup" replace />
    ) : (
      <Navigate to="/login" search={{ then: path }} replace />
    );
  const owner = me.data.role === "owner";
  if (!owner && ["/people", "/keys"].includes(path)) return <Navigate to="/" replace />;
  const nav = NAV.filter(([to]) => owner || (to !== "/people" && to !== "/keys"));
  const review = board?.versions.some((v) => decodeURIComponent(path) === `/versions/${v.id}`);
  const at =
    path.startsWith("/orders") || review
      ? "/orders"
      : /^\/(strategies|versions)/.test(path)
        ? "/"
        : path;
  return (
    <SidebarProvider style={{ "--sidebar-width": "15.25rem" } as CSSProperties} className="h-svh">
      <Side path={path} at={at} owner={owner} nav={nav} />
      <SidebarInset className="h-svh min-w-0 overflow-hidden md:h-[calc(100svh-1rem)] md:border">
        {children}
      </SidebarInset>
      <nav
        aria-label="主导航"
        className={cn(
          "fixed inset-x-0 bottom-0 z-20 grid border-t bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden",
          owner ? "grid-cols-5" : "grid-cols-3",
        )}
      >
        {nav.map(([to, text, Icon]) => (
          <Link
            key={to}
            to={to}
            aria-current={at === to ? "page" : undefined}
            className={cn(
              "flex h-14 flex-col items-center justify-center gap-1 text-xs outline-none focus-visible:bg-accent",
              at === to ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <span className="relative">
              <Icon className="size-5" />
              {to === "/orders" && toDo(board) > 0 && (
                <span className="absolute -top-1.5 left-3 min-w-4 rounded-full bg-primary px-1 text-center text-[0.625rem] leading-4 text-primary-foreground tabular-nums">
                  {toDo(board)}
                </span>
              )}
            </span>
            {text}
          </Link>
        ))}
      </nav>
    </SidebarProvider>
  );
}

/** What waits for the owner: orders to sign and versions to review. */
const toDo = (b?: Board): number =>
  b
    ? b.orders.filter((o) => SIGNABLE.includes(o.state) && !b.signed.includes(o.id)).length +
      b.versions.length
    : 0;

function Side(p: {
  path: string;
  at: string;
  owner: boolean;
  nav: readonly (typeof NAV)[number][];
}) {
  const { data } = useQuery(queries.board);
  const { setOpenMobile } = useSidebar();
  const client = useQueryClient();
  const go = useNavigate();
  const ask = useAsk();
  const [look, setLook] = useState<Look>(savedLook);
  const waiting = toDo(data);
  const stopped = data?.engine?.stop === "stopped";
  const shut = () => setOpenMobile(false);
  const stop = () => {
    shut();
    ask(
      stopped
        ? LIFT
        : {
            title: "紧急停止？",
            text: "引擎不再发送任何订单。已经发出的单可能仍会成交。",
            button: "停止",
            danger: true,
            wish: { kind: "stop", target: "engine" },
            done: "已紧急停止",
          },
    );
  };
  const leave = async () => {
    await post("/api/session/end");
    client.clear();
    await go({ to: "/login" });
  };
  return (
    <Sidebar variant="inset">
      <SidebarHeader className="h-12 flex-row items-center gap-2 px-3">
        <span className="flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Activity className="size-3.5" />
        </span>
        <span className="text-sm font-medium text-sidebar-accent-foreground">Sunshine</span>
        {data?.engine?.demo && <span className="ml-auto text-xs text-warning">模拟盘</span>}
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {p.nav.map(([to, text, Icon]) => (
                <SidebarMenuItem key={to}>
                  <SidebarMenuButton
                    isActive={p.at === to && (to !== "/" || p.path === "/")}
                    render={<Link to={to} onClick={shut} />}
                  >
                    <Icon />
                    {text}
                  </SidebarMenuButton>
                  {to === "/orders" && waiting > 0 && (
                    <SidebarMenuBadge>{waiting}</SidebarMenuBadge>
                  )}
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {!!data?.strategies.length && (
          <SidebarGroup>
            <SidebarGroupLabel>策略</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {data.strategies.map((s) => (
                  <SidebarMenuItem key={s.id}>
                    <SidebarMenuButton
                      isActive={p.path === `/strategies/${s.id}`}
                      render={<Link to="/strategies/$id" params={{ id: s.id }} onClick={shut} />}
                    >
                      <Mark state={s.state} />
                      <span className="truncate">{s.name}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger render={<SidebarMenuButton />}>
                <Palette />
                外观：{LOOKS.find(([k]) => k === look)?.[1]}
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start">
                <DropdownMenuGroup>
                  {LOOKS.map(([k, t]) => (
                    <DropdownMenuCheckboxItem
                      key={k}
                      checked={k === look}
                      onCheckedChange={() => {
                        setLook(k);
                        applyLook(k);
                      }}
                    >
                      {t}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
          {p.owner && (
            <SidebarMenuItem>
              <SidebarMenuButton onClick={stop} className={stopped ? "text-destructive" : ""}>
                <CircleStop />
                {stopped ? "解除紧急停止" : "紧急停止"}
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          <SidebarMenuItem>
            <SidebarMenuButton onClick={() => void leave()}>
              <LogOut />
              退出登录
            </SidebarMenuButton>
          </SidebarMenuItem>
          <li className="flex items-center gap-2 px-2 pt-1 text-xs text-muted-foreground">
            <Radio
              className={cn(
                "size-3.5",
                data?.link.state === "online" ? "text-success" : "text-warning",
              )}
            />
            引擎{label("engine_link", data?.link.state ?? "offline")}
            {!p.owner && "，只读"}
          </li>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
