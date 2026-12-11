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
  Ellipsis,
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
import { createContext, useContext, type MouseEvent } from "react";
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

/**
 * The phone's bar (#72): 运行, 审批 and 我. Seven unlabelled icons were too many for a phone, so
 * the other sections and sign-out are on 我's page.
 */
export type Tab = "/" | "/approvals" | "/me";

export const TABS: readonly (readonly [to: Tab, label: string, icon: Icon])[] = [
  ["/", "运行", Home],
  ["/approvals", "审批", ListChecks],
  ["/me", "我", Ellipsis],
];

/** The sections reached from 我's page rather than from the phone's bar. */
export const UNDER_ME = NAV.filter(([to]) => to !== "/" && to !== "/approvals");

/** Which of the phone's three tabs a page belongs to. */
export const tabOf = (pathname: string): Tab => {
  if (pathname === "/me") return "/me";
  const section = sectionOf(pathname);
  return section === "/" || section === "/approvals" ? section : "/me";
};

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

export interface NavProps {
  current: Section;
  tab: Tab;
  shell: ShellData | null;
  leaving: boolean;
  onSignOut: () => void;
}

/** What the navigation shows and does, for 我's page, which lists the rest of it. */
export const NavContext = createContext<NavProps | null>(null);
export const useNav = () => useContext(NavContext);

/**
 * beUI's sidebar menu items are plain links; a plain click on one is handed to the router, so
 * moving between sections keeps the page's state and loads only data.
 */
function useRouteClick() {
  const navigate = useNavigate();
  return (event: MouseEvent<HTMLElement>) => {
    const a = (event.target as HTMLElement).closest("a");
    if (a === null || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
      return;
    const to = NAV.find(([path]) => path === a.getAttribute("href"))?.[0];
    if (to === undefined) return;
    event.preventDefault();
    void navigate({ to });
  };
}

/** The signer's and the engine's state, as the sidebar's footer and 我's page show it. */
export function HealthLines(props: { lines: HealthLine[] }) {
  return props.lines.map((h) => (
    <div key={h.name} className="flex items-center justify-between gap-3 text-muted-foreground">
      <span>{h.name}</span>
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", DOT[h.tone])} />
        <span className="truncate">{h.word}</span>
      </span>
    </div>
  ));
}

/** Sign-out, as a sidebar menu item. */
export function SignOutItem(props: { leaving: boolean; onSignOut: () => void }) {
  return (
    <AnimatedSidebarMenuItem>
      <AnimatedSidebarMenuButton
        icon={<LogOut />}
        disabled={props.leaving}
        onSelect={props.onSignOut}
      >
        {props.leaving ? "正在登出" : "登出"}
      </AnimatedSidebarMenuButton>
    </AnimatedSidebarMenuItem>
  );
}

/** 我's page on a phone (#72): the sections the bar leaves out, and sign-out. beUI's sidebar
 * buttons only work inside its sidebar, which a phone shows as a drawer, so these are plain rows
 * in the sidebar's look. */
const ROW =
  "flex min-h-12 w-full items-center gap-2.5 rounded-full px-3 text-left text-sm font-medium " +
  "text-muted-foreground transition-colors hover:text-foreground focus-visible:bg-muted/70 " +
  "focus-visible:ring-2 focus-visible:ring-ring outline-none disabled:opacity-40";

export function MeMenu() {
  return (
    <nav aria-label="更多页面">
      <ul className="flex flex-col gap-1">
        {UNDER_ME.map(([to, label, Glyph]) => (
          <li key={to}>
            <Link to={to} className={ROW}>
              <Glyph aria-hidden className="size-5 shrink-0" />
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Sign-out on 我's page. */
export function SignOutRow(props: { leaving: boolean; onSignOut: () => void }) {
  return (
    <button type="button" className={ROW} disabled={props.leaving} onClick={props.onSignOut}>
      <LogOut aria-hidden className="size-5 shrink-0" />
      {props.leaving ? "正在登出" : "登出"}
    </button>
  );
}

/** The navigation from a tablet up: beUI's sidebar. */
export function Sidebar(props: NavProps) {
  const route = useRouteClick();
  const waiting = props.shell?.waiting ?? 0;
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
        <HealthLines lines={props.shell?.health ?? []} />
        <AnimatedSidebarMenu className="-mx-3">
          <SignOutItem leaving={props.leaving} onSignOut={props.onSignOut} />
        </AnimatedSidebarMenu>
      </AnimatedSidebarFooter>
    </AnimatedSidebar>
  );
}

/**
 * The navigation on a phone: beUI's dock at the bottom with three labelled tabs (#72). The
 * count of what waits stays on 审批.
 */
export function BottomBar(props: NavProps) {
  const waiting = props.shell?.waiting ?? 0;
  return (
    <nav
      aria-label="主导航"
      className="fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 flex justify-center md:hidden"
    >
      <Dock size={64} className="gap-3 px-3">
        {TABS.map(([to, label, Glyph]) => {
          const count = to === "/approvals" && waiting > 0 ? waiting : null;
          const here = to === props.tab;
          return (
            <DockItem key={to} active={here}>
              <Link
                to={to}
                aria-label={count === null ? undefined : `${label}，${count} 项待审批`}
                aria-current={here ? "page" : undefined}
                className={cn(
                  "flex size-full flex-col items-center justify-center gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  here ? "text-foreground" : "text-muted-foreground",
                )}
              >
                <Glyph />
                <span className="text-[11px] leading-none font-medium">{label}</span>
              </Link>
              {count !== null && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute top-1 right-1.5 min-w-4 rounded-full bg-primary px-1 text-center text-[10px] leading-4 font-medium text-primary-foreground tabular-nums"
                >
                  {count}
                </span>
              )}
            </DockItem>
          );
        })}
      </Dock>
    </nav>
  );
}
