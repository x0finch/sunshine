import { cn } from "@sunshine/ui/lib/utils";
import { instrumentName } from "@/lib/run-board";

/**
 * An instrument's name, always on one line: a strike cut across two lines can be misread, so
 * the column that holds it is made wide enough instead (#72 review).
 */
export function Instrument(props: { name: string; className?: string }) {
  return (
    <span className={cn("font-mono whitespace-nowrap", props.className)}>
      {instrumentName(props.name)}
    </span>
  );
}
