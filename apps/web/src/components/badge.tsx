import { AnimatedBadge } from "@sunshine/ui/components/motion/animated-badge";
import type { ReactNode } from "react";
import { ENV_LABEL, type Env } from "@/lib/env";
import type { LifecycleId } from "@/lib/lifecycle";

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

/** A lifecycle state's colour: green while it runs, amber while it restarts. */
export const STATE_TONE: Record<LifecycleId, Tone> = {
  draft: "neutral",
  starting: "info",
  running: "success",
  restarting: "warning",
  stopping: "info",
  off: "neutral",
};

/** Where a strategy or a key trades: real funds in the loss colour, demo trading neutral. */
export function EnvBadge(props: { env: Env }) {
  return <Badge tone={props.env === "live" ? "danger" : "neutral"}>{ENV_LABEL[props.env]}</Badge>;
}
