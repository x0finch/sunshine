import {
  AnimatedSidebar,
  AnimatedSidebarContent,
  AnimatedSidebarFooter,
  AnimatedSidebarHeader,
  AnimatedSidebarMenu,
  AnimatedSidebarMenuButton,
  AnimatedSidebarMenuItem,
} from "@sunshine/ui/components/motion/animated-sidebar";
import { Dock, DockItem } from "@sunshine/ui/components/motion/dock";
import {
  BarChart3,
  Fingerprint,
  Home,
  Key,
  ListChecks,
  LogOut,
  SquareTerminal,
  type Icon,
} from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { Link, useNavigate } from "@tanstack/react-router";
import type { MouseEvent } from "react";
import type { HealthLine } from "@/lib/health";

// public/sw.js draws the same navigation while the server wakes: keep the two in step.
export const NAV: readonly (readonly [to: Section, label: string, icon: Icon])[] = [
  ["/", "运行", Home],
  ["/approvals", "审批", ListChecks],
  ["/strategies", "策略", BarChart3],
  ["/keys", "密钥", Key],
  ["/agents", "Agents", SquareTerminal],
  ["/passkey", "通行密钥", Fingerprint],
];

export type Section = "/" | "/approvals" | "/strategies" | "/keys" | "/agents" | "/passkey";

/**
 * An order or a strategy version under review is reached from the approvals list; a strategy's
 * run page from the run board.
 */
export const sectionOf = (pathname: string): Section =>
  NAV.find(([to]) => to !== "/" && (pathname === to || pathname.startsWith(`${to}/`)))?.[0] ??
  (/^\/(approve|manifest)\//.test(pathname) ? "/approvals" : "/");

export interface ShellData {
  /** What waits on the approvals page (lib/waiting.ts). */
  waiting: number;
  health: HealthLine[];
}

const DOT: Record<HealthLine["tone"], string> = {
  ok: "bg-pos",
  warn: "bg-warn",
  bad: "bg-destructive",
};

interface NavProps {
  current: Section;
  shell: ShellData | null;
  leaving: boolean;
  onSignOut: () => void;
}

/**
 * The navigation from a tablet up: beUI's sidebar. Its items are plain links; a plain click is
 * handed to the router, so moving between sections keeps the page's state and loads only data.
 */
export function Sidebar(props: NavProps) {
  const navigate = useNavigate();
  const waiting = props.shell?.waiting ?? 0;
  const route = (event: MouseEvent<HTMLElement>) => {
    const a = (event.target as HTMLElement).closest("a");
    if (a === null || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
      return;
    const to = NAV.find(([path]) => path === a.getAttribute("href"))?.[0];
    if (to === undefined) return;
    event.preventDefault();
    void navigate({ to });
  };
  return (
    <AnimatedSidebar ariaLabel="主导航" collapsible="none">
      <AnimatedSidebarHeader className="px-6 pt-8 pb-6">
        <span className="text-lg font-semibold">Sunshine</span>
      </AnimatedSidebarHeader>
      <AnimatedSidebarContent className="px-3">
        <AnimatedSidebarMenu onClickCapture={route}>
          {NAV.map(([to, label, Glyph]) => (
            <AnimatedSidebarMenuItem key={to}>
              <AnimatedSidebarMenuButton
                href={to}
                isActive={to === props.current}
                icon={<Glyph />}
                badge={
                  to === "/approvals" && waiting > 0 ? (
                    <>
                      <span className="sr-only">待审批 </span>
                      {waiting}
                    </>
                  ) : undefined
                }
              >
                {label}
              </AnimatedSidebarMenuButton>
            </AnimatedSidebarMenuItem>
          ))}
        </AnimatedSidebarMenu>
      </AnimatedSidebarContent>
      <AnimatedSidebarFooter className="gap-3 px-6 pb-6 text-sm">
        {props.shell?.health.map((h) => (
          <div
            key={h.name}
            className="flex items-center justify-between gap-3 text-muted-foreground"
          >
            <span>{h.name}</span>
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[h.tone])} />
              <span className="truncate">{h.word}</span>
            </span>
          </div>
        ))}
        <AnimatedSidebarMenu className="-mx-3">
          <AnimatedSidebarMenuItem>
            <AnimatedSidebarMenuButton
              icon={<LogOut />}
              disabled={props.leaving}
              onSelect={props.onSignOut}
            >
              {props.leaving ? "正在登出" : "登出"}
            </AnimatedSidebarMenuButton>
          </AnimatedSidebarMenuItem>
        </AnimatedSidebarMenu>
      </AnimatedSidebarFooter>
    </AnimatedSidebar>
  );
}

/** The navigation on a phone: beUI's dock at the bottom, sign-out last. */
export function BottomBar(props: NavProps) {
  const waiting = props.shell?.waiting ?? 0;
  return (
    <nav
      aria-label="主导航"
      className="fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 flex justify-center md:hidden"
    >
      <Dock>
        {NAV.map(([to, label, Glyph]) => {
          const count = to === "/approvals" && waiting > 0 ? waiting : null;
          return (
            <DockItem key={to} active={to === props.current}>
              <Link
                to={to}
                aria-label={count === null ? label : `${label}，${count} 项待审批`}
                aria-current={to === props.current ? "page" : undefined}
                className={cn(
                  "flex size-full items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  to === props.current ? "text-foreground" : "text-muted-foreground",
                )}
              >
                <Glyph />
              </Link>
              {count !== null && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute top-0.5 right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] leading-4 font-medium text-primary-foreground tabular-nums"
                >
                  {count}
                </span>
              )}
            </DockItem>
          );
        })}
        <DockItem aria-label={props.leaving ? "正在登出" : "登出"} onClick={props.onSignOut}>
          <LogOut className="text-muted-foreground" />
        </DockItem>
      </Dock>
    </nav>
  );
}
