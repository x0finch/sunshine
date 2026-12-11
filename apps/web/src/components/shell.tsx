import {
  BarChart3,
  Fingerprint,
  Key,
  ListChecks,
  LogOut,
  SquareTerminal,
  type Icon,
} from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import type { HealthLine } from "@/lib/health";

// public/sw.js draws the same navigation while the server wakes: keep the two in step.
export const NAV: readonly (readonly [to: Section, label: string, icon: Icon])[] = [
  ["/", "审批", ListChecks],
  ["/strategies", "策略", BarChart3],
  ["/keys", "密钥", Key],
  ["/agents", "Agents", SquareTerminal],
  ["/passkey", "通行密钥", Fingerprint],
];

export type Section = "/" | "/strategies" | "/keys" | "/agents" | "/passkey";

/** An order or a strategy version under review is reached from the approvals list. */
export const sectionOf = (pathname: string): Section =>
  NAV.find(([to]) => to !== "/" && (pathname === to || pathname.startsWith(`${to}/`)))?.[0] ?? "/";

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

/** The navigation on a wide screen: a sidebar, fixed on the left. */
export function Sidebar(props: NavProps) {
  const waiting = props.shell?.waiting ?? 0;
  return (
    <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col gap-8 overflow-y-auto bg-card px-4 py-8 lg:flex">
      <div className="px-3 text-lg font-semibold">Sunshine</div>
      <nav aria-label="主导航" className="flex flex-col gap-1">
        {NAV.map(([to, label, Glyph]) => {
          const on = to === props.current;
          return (
            <Link
              key={to}
              to={to}
              aria-current={on ? "page" : undefined}
              className={cn(
                "flex h-10 items-center gap-3 rounded-full px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                on
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <Glyph />
              <span className="flex-1">{label}</span>
              {to === "/" && waiting > 0 && (
                <span
                  className={cn(
                    "min-w-6 rounded-full px-2 text-center text-xs leading-6 tabular-nums",
                    on ? "bg-primary-foreground/20" : "bg-muted text-foreground",
                  )}
                >
                  <span className="sr-only">待审批 </span>
                  {waiting}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto flex flex-col gap-3 px-3 text-sm">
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
        <button
          type="button"
          disabled={props.leaving}
          onClick={props.onSignOut}
          className={cn(
            "-mx-3 flex h-10 items-center gap-3 rounded-full px-3 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60",
            props.shell?.health.length && "mt-3",
          )}
        >
          <LogOut />
          {props.leaving ? "正在登出" : "登出"}
        </button>
      </div>
    </aside>
  );
}

/** The navigation on a phone: a bar of icons at the bottom, sign-out last. */
export function BottomBar(props: NavProps) {
  const waiting = props.shell?.waiting ?? 0;
  return (
    <nav
      aria-label="主导航"
      className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 flex rounded-full bg-card p-1 shadow-sm lg:hidden"
    >
      {NAV.map(([to, label, Glyph]) => {
        const on = to === props.current;
        const count = to === "/" && waiting > 0 ? waiting : null;
        return (
          <Link
            key={to}
            to={to}
            aria-label={count === null ? label : `${label}，${count} 项待审批`}
            aria-current={on ? "page" : undefined}
            className={cn(
              "relative flex h-11 min-w-0 flex-1 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-ring",
              on ? "bg-primary text-primary-foreground" : "text-muted-foreground",
            )}
          >
            <Glyph />
            {count !== null && (
              <span
                aria-hidden
                className={cn(
                  "absolute top-1 left-1/2 ml-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium tabular-nums",
                  on ? "bg-primary-foreground text-primary" : "bg-primary text-primary-foreground",
                )}
              >
                {count}
              </span>
            )}
          </Link>
        );
      })}
      <button
        type="button"
        aria-label={props.leaving ? "正在登出" : "登出"}
        disabled={props.leaving}
        onClick={props.onSignOut}
        className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-full text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
      >
        <LogOut />
      </button>
    </nav>
  );
}
