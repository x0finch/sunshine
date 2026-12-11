import { cn } from "@sunshine/ui/lib/utils";

/** One large figure of a run page: what it is, its value, and a note on what it counts from. */
export function Figure(props: { label: string; value: string; tone?: string; note?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-sm text-muted-foreground">{props.label}</span>
      <span className={cn("truncate font-mono text-2xl font-semibold tabular-nums", props.tone)}>
        {props.value}
      </span>
      {props.note !== undefined && (
        <span className="text-xs text-muted-foreground">{props.note}</span>
      )}
    </div>
  );
}
