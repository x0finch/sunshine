import { cn } from "@sunshine/ui/lib/utils";
import type { Tone } from "@/components/badge";

const TONE: Record<Tone, string> = {
  success: "text-foreground",
  info: "text-foreground",
  neutral: "text-muted-foreground",
  warning: "text-warn",
  danger: "text-destructive",
};

/**
 * A run state as words (#72 design): plain text, in the warning or loss colour only when the
 * human has something to look at; a strategy that runs normally is plain foreground.
 */
export function StateWord(props: { tone: Tone; children: string; className?: string }) {
  return (
    <span className={cn("truncate whitespace-nowrap", TONE[props.tone], props.className)}>
      {props.children}
    </span>
  );
}
