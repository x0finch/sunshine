import { cn } from "@sunshine/ui/lib/utils";
import type { ReactNode } from "react";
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

/**
 * The run board's right rail (#72): items separated by spacing only, each a dot, a title that
 * wraps rather than being cut, and its timestamp, the one small line allowed under an item.
 */
export function RailList(props: { label: string; items: RailItem[]; now: number }) {
  return (
    <ul aria-label={props.label} className="flex flex-col gap-6">
      {props.items.map((item) => (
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
    </ul>
  );
}
