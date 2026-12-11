// Which list of the strategies page a strategy belongs on, by its state
// (contracts/strategy_states.json). A version waiting for a human's approval is shown on the
// approvals page only, so a strategy whose only standing is such a request is on neither list.
import type { StateId } from "./strategy-state";

export type StrategyList = "running" | "saved";

// Approved and switched on: the supervisor runs it (`runs`), or will once the signer or the
// supervisor catches up with an approval a human already signed (`held` before the supervisor
// applies it, `running` before the signer decides). new_version keeps running its approved
// version.
const RUNNING: ReadonlySet<StateId> = new Set([
  "held",
  "waiting_for_keys",
  "running",
  "new_version",
]);

export function strategyList(s: {
  state: { state: StateId };
  approvedManifest: string | null;
}): StrategyList | null {
  if (RUNNING.has(s.state.state)) return "running";
  if (s.state.state === "enable_requested" && s.approvedManifest === null) return null;
  return "saved";
}
