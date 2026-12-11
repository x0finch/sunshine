import { cn } from "@sunshine/ui/lib/utils";

/**
 * One key figure of a run page (#72): what it is, then its value large in Geist Mono, with a
 * change beside it when it has one. `size` "hero" is the page's lead figure.
 */
export function Figure(props: {
  label: string;
  value: string;
  tone?: string;
  change?: { text: string; tone?: string; title?: string };
  size?: "hero" | "large";
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", props.className)}>
      <span className="text-sm text-muted-foreground">{props.label}</span>
      {/* The value never truncates: the change wraps below it when the column is narrow. */}
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          className={cn(
            "shrink-0 font-mono font-semibold tabular-nums",
            props.size === "hero" ? "text-5xl" : "text-4xl",
            props.tone,
          )}
        >
          {props.value}
        </span>
        {props.change !== undefined && (
          <span
            title={props.change.title}
            data-figure-change=""
            className={cn("shrink-0 font-mono text-sm tabular-nums", props.change.tone)}
          >
            {props.change.text}
          </span>
        )}
      </span>
    </div>
  );
}
