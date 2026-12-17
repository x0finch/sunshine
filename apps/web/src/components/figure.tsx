import { cn } from "@sunshine/ui/lib/utils";

/** One key figure of a page: what it is, then its value large in Geist Mono. */
export function Figure(props: { label: string; value: string; tone?: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", props.className)}>
      <span className="text-sm text-muted-foreground">{props.label}</span>
      <span className={cn("font-mono text-4xl font-semibold tabular-nums", props.tone)}>
        {props.value}
      </span>
    </div>
  );
}
