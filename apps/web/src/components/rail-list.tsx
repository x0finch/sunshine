import { cn } from "@sunshine/ui/lib/utils";
import type { ReactNode } from "react";

export interface RailItem {
  key: string;
  dot: "bad" | "warn" | "none";
  title: ReactNode;
  at: string | null;
  onOpen: () => void;
  /** The one action that resolves the item, shown under it (approve a pending order). */
  action?: ReactNode;
}

const DOT: Record<RailItem["dot"], string> = {
  bad: "bg-destructive",
  warn: "bg-warn",
  none: "bg-muted-foreground/40",
};

export function RailDot(props: { dot: RailItem["dot"] }) {
  return <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[props.dot])} />;
}

/** A rail shows this many items; the rest open with "还有 N 项". */
export const RAIL_CAP = 5;

export function capped<T>(
  items: readonly T[],
  all: boolean,
): { shown: readonly T[]; more: number } {
  if (all || items.length <= RAIL_CAP) return { shown: items, more: 0 };
  return { shown: items.slice(0, RAIL_CAP), more: items.length - RAIL_CAP };
}
