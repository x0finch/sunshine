import { cn } from "@sunshine/ui/lib/utils";
import { useState, type ReactNode } from "react";
import { ago } from "@/lib/ago";

/** One item of a right-rail list: a state dot, a title, when it happened. */
export interface RailItem {
  key: string;
  dot: "bad" | "warn" | "none";
  title: ReactNode;
  at: string | null;
  onOpen: () => void;
}

const DOT: Record<RailItem["dot"], string> = {
  bad: "bg-destructive",
  warn: "bg-warn",
  none: "bg-muted-foreground/40",
};

/** A rail shows this many items; the rest open with "还有 N 项" (#72). */
export const RAIL_CAP = 5;

/** The items a rail shows, and how many wait behind "还有 N 项". */
export function capped<T>(
  items: readonly T[],
  all: boolean,
): { shown: readonly T[]; more: number } {
  if (all || items.length <= RAIL_CAP) return { shown: items, more: 0 };
  return { shown: items.slice(0, RAIL_CAP), more: items.length - RAIL_CAP };
}

/**
 * The run board's right rail (#72): items separated by spacing only, each a dot, a title that
 * wraps rather than being cut, and its timestamp, the one small line allowed under an item.
 */
export function RailList(props: { label: string; items: RailItem[]; now: number }) {
  const [all, setAll] = useState(false);
  const { shown, more } = capped(props.items, all);
  return (
    <ul aria-label={props.label} className="flex flex-col gap-6">
      {shown.map((item) => (
        <li key={item.key} className="relative flex items-start gap-3">
          <span aria-hidden className={cn("mt-2 size-2 shrink-0 rounded-full", DOT[item.dot])} />
          <div className="flex min-w-0 flex-col gap-1">
            <button
              type="button"
              data-row-open=""
              onClick={item.onOpen}
              className="text-left text-sm font-medium break-words outline-none after:absolute after:-inset-x-3 after:-inset-y-3 after:rounded-2xl focus-visible:after:outline-2 focus-visible:after:outline-ring"
            >
              {item.title}
            </button>
            {item.at !== null && (
              <span suppressHydrationWarning className="text-xs text-muted-foreground">
                {ago(item.at, props.now)}
              </span>
            )}
          </div>
        </li>
      ))}
      {more > 0 && (
        <li className="pl-5">
          <button
            type="button"
            onClick={() => setAll(true)}
            className="rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {`还有 ${more} 项`}
          </button>
        </li>
      )}
    </ul>
  );
}
