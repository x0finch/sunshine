import { cn } from "@sunshine/ui/lib/utils";

/**
 * A limit's use as a bar and "used/cap" (#72). beUI has no progress bar, so this is drawn from
 * tokens only: the bar stays neutral (`foreground` on `muted`); near the cap only the figure
 * turns to the warning colour (DESIGN.md §2: functional colours on text, never on an area).
 */
export function LimitBar(props: { used: number; cap: number; near: boolean; label?: string }) {
  const share = props.cap > 0 ? Math.min(1, props.used / props.cap) : 0;
  return (
    <span className="flex min-w-0 items-center gap-4" title={props.label}>
      <span
        role="meter"
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={props.cap}
        aria-valuenow={props.used}
        className="h-1 min-w-8 flex-1 overflow-hidden rounded-full bg-muted"
      >
        <span
          className="block h-full rounded-full bg-foreground"
          style={{ width: `${share * 100}%` }}
        />
      </span>
      <span className={cn("shrink-0 font-mono tabular-nums", props.near && "text-warn")}>
        {`${props.used}/${props.cap}`}
      </span>
    </span>
  );
}
