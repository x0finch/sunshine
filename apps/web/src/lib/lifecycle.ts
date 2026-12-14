// What runs of a strategy, as the supervisor stored it (contracts/strategy_lifecycle.json): the
// supervisor is that state machine and writes `strategy_lifecycle`; the console reads the row
// and derives nothing. Whether a human approved a version is the approval machine's
// (approval-state.ts).
import definition from "../../../../contracts/strategy_lifecycle.json";
import type { Tone } from "../components/badge.tsx";
import { stamp } from "./run-history.ts";

export type LifecycleId = "draft" | "starting" | "running" | "restarting" | "stopping" | "off";

export interface Lifecycle {
  state: LifecycleId;
  /** When it entered the state; absent while the supervisor has stored nothing for it. */
  since?: string;
  /** When restarting ends; only in restarting. */
  restartAt?: string;
}

/** Each state's one Chinese label, from the contract. */
export const LABEL = Object.fromEntries(definition.states.map((s) => [s.id, s.label])) as Record<
  LifecycleId,
  string
>;

/**
 * The state of a strategy the supervisor has stored nothing for (the contract's first_state). One
 * that runs is stored at once, so an approved one read here is off.
 */
export const unstored = (approved: string | null): Lifecycle => ({
  state: approved === null ? "draft" : "off",
});

/** Whether the supervisor runs its processes, or is about to start them again. */
export const live = (l: Lifecycle): boolean =>
  l.state === "starting" || l.state === "running" || l.state === "restarting";

/** What the console shows: the label, and for restarting when it restarts (wall clock). */
export function lifecycleText(l: Lifecycle): string {
  if (l.state === "restarting" && l.restartAt !== undefined) {
    return `${LABEL.restarting}：${stamp(l.restartAt).slice(6)} 重启`;
  }
  return LABEL[l.state];
}

/**
 * Each state's colour, the same on every page: green while it runs, amber while it restarts,
 * in motion while it starts or stops.
 */
export const TONE: Record<LifecycleId, Tone> = {
  draft: "neutral",
  starting: "info",
  running: "success",
  restarting: "warning",
  stopping: "info",
  off: "neutral",
};
