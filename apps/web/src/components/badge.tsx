import { AnimatedBadge } from "@sunshine/ui/components/motion/animated-badge";
import type { ReactNode } from "react";
import type { StateId } from "@/lib/strategy-state";

export type Tone = "neutral" | "success" | "warning" | "danger" | "info";

/** A state as a small pill: the one place a functional colour shows in a row. */
export function Badge(props: { tone?: Tone; children: ReactNode }) {
  return (
    <AnimatedBadge
      status={props.tone ?? "neutral"}
      size="sm"
      showIcon={false}
      className="max-w-full shrink-0 whitespace-nowrap"
    >
      {props.children}
    </AnimatedBadge>
  );
}

/** A strategy state's colour: green when it trades, amber when it waits for the human. */
export const STATE_TONE: Record<StateId, Tone> = {
  draft: "neutral",
  enable_requested: "neutral",
  held: "info",
  waiting_for_keys: "warning",
  running: "success",
  new_version: "info",
  taken_off: "neutral",
  refused: "danger",
};
